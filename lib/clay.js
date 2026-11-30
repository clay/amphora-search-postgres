'use strict';

/**
 * Helpers for building a site's document sources from Clay's own tables, as amphora-storage-postgres keeps them:
 * `public.pages` (id, data, meta) and one `components."<name>"` table (id, data) per component.
 *
 * A page is published when its draft row's `meta.published` is 'true' (an `@published` row can outlive an
 * unpublish), and `meta.publishTime` is the time of its last publish.
 */

const BATCH = 200;

/**
 * Lists every component ref in a page's data, in area order.
 *
 * @param {Object} data - the page's data
 * @returns {string[]} refs
 */
function pageRefs(data) {
  const refs = [];

  Object.keys(data || {}).forEach(area => {
    const value = data[area];

    (Array.isArray(value) ? value : [value]).forEach(ref => {
      if (typeof ref === 'string' && ref.includes('/_components/')) {
        refs.push(ref);
      }
    });
  });

  return refs;
}

/**
 * Published drafts last published in a window.
 *
 * @param {Object} client - pg client or pool
 * @param {Object} options - `{ after, since, until, limit }`
 * @returns {Promise<Object[]>} `{ id, publish_time }` rows in id order
 */
async function draftsInWindow(client, { after, since, until, limit }) {
  const conditions = ['p.id > $1', 'p.meta->>\'published\' = \'true\'', 'p.id NOT LIKE \'%@%\''];
  const params = [after];

  if (since) {
    params.push(since);
    conditions.push(`p.meta->>'publishTime' >= $${params.length}`);
  }
  if (until) {
    params.push(until);
    conditions.push(`p.meta->>'publishTime' < $${params.length}`);
  }
  params.push(limit);

  return (await client.query(`SELECT p.id, p.meta->>'publishTime' AS publish_time FROM public.pages AS p
    WHERE ${conditions.join(' AND ')} ORDER BY p.id LIMIT $${params.length}`, params)).rows;
}

/**
 * The next published drafts in id order, walking the primary key and checking `published` here. Postgres
 * underestimates how many pages are published, so with that check in SQL it rereads every published page per batch.
 *
 * @param {Object} client - pg client or pool
 * @param {Object} options - `{ after, limit }`
 * @returns {Promise<Object[]>} up to `limit` `{ id, publish_time }` rows in id order
 */
async function publishedDrafts(client, { after, limit }) {
  const found = [];
  let cursor = after;

  while (found.length < limit) {
    const { rows } = await client.query(`SELECT p.id, p.meta->>'published' = 'true' AS published,
      p.meta->>'publishTime' AS publish_time FROM public.pages AS p WHERE p.id > $1 AND p.id NOT LIKE '%@%'
      ORDER BY p.id LIMIT $2`, [cursor, limit]);

    found.push(...rows.filter(row => row.published).slice(0, limit - found.length));

    if (rows.length < limit) {
      break;
    }

    cursor = rows[rows.length - 1].id;
  }

  return found;
}

/**
 * One batch of published pages, keyset-paginated by draft id, each with its `@published` data.
 *
 * @param {Object} client - pg client or pool
 * @param {Object} [options] - `{ after, since, until, limit }`: the last draft id seen (null or none for the first
 *   batch, as backfills and repairs pass it), an ISO window on the last publish, and the batch size
 * @returns {Promise<Object[]>} `{ draftId, id, data, publishTime }`, `id` being the `@published` ref; `data` is
 *   undefined when the `@published` row is missing
 */
async function publishedPages(client, { after, since, until, limit = BATCH } = {}) {
  // `id > NULL` matches nothing, so the first batch starts after the empty string.
  const cursor = after === null || after === undefined ? '' : after;
  const drafts = since || until
    ? await draftsInWindow(client, { after: cursor, since, until, limit })
    : await publishedDrafts(client, { after: cursor, limit });

  if (!drafts.length) {
    return [];
  }

  const published = await client.query('SELECT id, data FROM public.pages WHERE id = ANY($1::text[])',
    [drafts.map(row => `${row.id}@published`)]);
  const data = new Map(published.rows.map(row => [row.id, row.data]));

  return drafts.map(row => ({
    draftId: row.id,
    id: `${row.id}@published`,
    data: data.get(`${row.id}@published`),
    publishTime: row.publish_time
  }));
}

/**
 * Reads component rows by ref.
 *
 * @param {Object} client - pg client or pool
 * @param {string} name - component name
 * @param {string[]} ids - refs
 * @returns {Promise<Object[]>} `{ id, data }`
 */
async function componentRows(client, name, ids) {
  if (!/^[a-z0-9-]+$/.test(name)) {
    return [];
  }

  return (await client.query(`SELECT id, data FROM components."${name}" WHERE id = ANY($1::text[])`, [ids])).rows;
}

/**
 * Which of some draft page ids are published.
 *
 * @param {Object} client - pg client or pool
 * @param {string[]} drafts - draft page ids, without `@published`
 * @returns {Promise<Set>} the published ones
 */
async function publishedIds(client, drafts) {
  const { rows } = await client.query('SELECT id FROM public.pages WHERE id = ANY($1::text[]) AND meta->>\'published\' = \'true\'',
    [drafts]);

  return new Set(rows.map(row => row.id));
}

/**
 * The sweep half of a source whose documents each name their page: a stored document is gone once its page is no
 * longer published.
 *
 * @param {string} [field] - the top-level field holding the page's uri, e.g. `pageUri`
 * @returns {Object} `{ gone, sweepFields }`, to spread into an index's source
 */
function unpublishedSweep(field = 'pageUri') {
  return {
    sweepFields: [field],
    /**
     * The ids of stored documents whose page is no longer published.
     *
     * @param {Object} params - `{ client, rows }`: a pg client and stored `{ id, doc }` rows
     * @returns {Promise<string[]>} ids to delete
     */
    async gone({ client, rows }) {
      const drafts = rows.map(row => String(row.doc && row.doc[field] || '').replace(/@published$/, ''));
      const published = await publishedIds(client, drafts.filter(Boolean));

      return rows.filter((row, at) => drafts[at] && !published.has(drafts[at])).map(row => row.id);
    }
  };
}

module.exports.pageRefs = pageRefs;
module.exports.publishedPages = publishedPages;
module.exports.componentRows = componentRows;
module.exports.publishedIds = publishedIds;
module.exports.unpublishedSweep = unpublishedSweep;
module.exports.BATCH = BATCH;
