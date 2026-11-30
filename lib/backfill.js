'use strict';

/**
 * Fills an index's table from the site's document source rather than from Elasticsearch (which would copy its
 * gaps): the first fill, and the admin route's backfills. Writes only to Postgres.
 *
 * A source is what the site passes as an index's `source`:
 *   documents({ client, after, since, until })  one page of documents after a cursor, as `{ items, next, read }`:
 *     items  `{ id, doc }` to write, `{ id, error }` for one that could not be built, `{ id, skipped: true }` for one
 *            left out on purpose
 *     next   the cursor for the following page; null after the last
 *     read   how many source records the page covered, for `limit` (default: the number of items)
 *   gone({ client, rows })  for repairs: the ids among these stored `{ id, doc }` rows whose source is gone
 *   sweepFields             the top-level fields `gone` reads from each stored document (default: all of it)
 *
 * `client` is a dedicated connection to the engine's database; `after` is null for the first page; `since` and
 * `until` are ISO times bounding when the source records last changed.
 */

const { readTime } = require('./writer');

const PAUSE_MS = 50;
// Documents per Elasticsearch page when copying from there.
const ES_PAGE = 1000;
const MAX_ERRORS = 20;

/**
 * The cursor after a source's page; null at the end, or when the source hands back the cursor it was given.
 *
 * @param {string} index - logical index, for the log
 * @param {*} after - the cursor the page was asked for
 * @param {Object} page - the source's answer
 * @param {Function} log - `(level, message, data)`
 * @returns {*} the next cursor, or null to stop
 */
function nextCursor(index, after, page, log) {
  const next = page.next === undefined ? null : page.next;

  if (next !== null && next === after) {
    log('warn', `[SEARCH][READ_MODEL][BACKFILL] index=${index} source returned the cursor it was given; stopping`);

    return null;
  }

  return next;
}

/**
 * Counts a document that was not written, keeping the first few reasons.
 *
 * @param {Object} job - progress, updated in place
 * @param {string} id - the document
 * @param {string} reason - why
 */
function fail(job, id, reason) {
  job.failed++;
  if (job.errors.length < MAX_ERRORS) {
    job.errors.push(`${id}: ${reason}`);
  }
}

/**
 * Whether Elasticsearch answered a search in full: it didn't time out and no shard failed. A partial page looks like
 * the end of the index, after which a copy would remove the documents it never saw.
 *
 * @param {Object} response - an Elasticsearch search response
 * @returns {boolean} true when every shard answered in time
 */
function complete(response) {
  const shards = response._shards || {};

  return !response.timed_out && !(Number(shards.failed) > 0) && !(Number(shards.successful) + Number(shards.skipped || 0) < Number(shards.total));
}

/**
 * Why a refresh can't be trusted to have made every acknowledged write searchable, or null when it can: a shard copy
 * that failed to refresh can still answer a page without them. A copy that isn't assigned counts in `total` but not
 * in `successful` and answers no search, so only failures count.
 *
 * @param {Object} response - Elasticsearch's refresh response
 * @returns {string|null} the reason, or null
 */
function refreshFailure(response) {
  const shards = response && response._shards;

  if (!shards) {
    return 'its answer gives no shard counts';
  }

  return Number(shards.failed) > 0 ? `${shards.failed} of ${shards.total} shard copies failed` : null;
}

/**
 * Counts what a backfill's write of one document did: written, left to a newer copy, or failed.
 *
 * @param {Object} job - progress, updated in place
 * @param {string} id - the document
 * @param {string} outcome - from writer.putFromSource
 */
function count(job, id, outcome) {
  if (outcome === 'failed') {
    fail(job, id, 'Postgres did not store it; the log has the error');
  } else {
    job[outcome]++;
  }
}

/**
 * Builds the backfill runner for one engine.
 *
 * @param {Object} deps - what backfills need
 * @param {Object} deps.catalog - the site's indices and their sources
 * @param {Object} deps.writer - from writer.create
 * @param {Function} deps.log - `(level, message, data)`
 * @returns {Object} `{ run, fromElasticsearch }`
 */
function create({ catalog, writer, log }) {
  /**
   * Writes one page's documents, counting into the job. A document a live write or delete reached after the page was
   * read stays as that left it, and counts as newer.
   *
   * @param {string} index - logical index
   * @param {Object[]} items - from the source
   * @param {Object} job - progress, updated in place
   * @param {string} readAt - the database time before the page was read
   * @returns {Promise} resolves once written
   */
  async function write(index, items, job, readAt) {
    for (const item of items) {
      if (item.skipped) {
        job.skipped++;
      } else if (item.error) {
        fail(job, item.id, item.error);
      } else {
        count(job, item.id, await writer.putFromSource(index, item.id, item.doc, readAt));
      }
    }
  }

  /**
   * Backfills one index from its source, page by page.
   *
   * @param {Object} options - what to fill
   * @param {string} options.index - logical index
   * @param {Object} options.client - pg client the source reads with
   * @param {string} [options.since] - only source records changed at or after this ISO time
   * @param {string} [options.until] - only source records changed before this ISO time
   * @param {number} [options.limit] - stop after about this many source records
   * @param {Object} [options.job] - progress object, updated in place
   * @returns {Promise<Object>} the job: read, written, newer, failed, skipped, cursor, errors
   */
  async function run({ index, client, since, until, limit = Infinity, job = {} }) {
    const source = catalog.source(index);

    if (!source || typeof source.documents !== 'function') {
      throw Object.assign(new Error(`Index ${index} has no document source to fill it from`), { status: 400 });
    }

    Object.assign(job, { index, read: 0, written: 0, newer: 0, failed: 0, skipped: 0, cursor: null, errors: [] });

    while (job.read < limit) {
      const readAt = await readTime(client);
      const page = await source.documents({ client, after: job.cursor, since, until }) || {};
      const items = page.items || [];

      job.read += Number.isFinite(page.read) ? page.read : items.length;
      await write(index, items, job, readAt);
      job.cursor = nextCursor(index, job.cursor, page, log);

      if (job.cursor === null) {
        break;
      }

      await new Promise(resolve => setTimeout(resolve, PAUSE_MS));
    }

    log('info', `[SEARCH][READ_MODEL][BACKFILL] index=${index} read=${job.read} written=${job.written} newer=${job.newer} `
      + `failed=${job.failed}`);

    return job;
  }

  /**
   * Copies an index's pages from Elasticsearch in id order, each over the rows written before `readAt`, until the last
   * page or one Elasticsearch answered only partly. A page Postgres failed to store is counted, and the next follows.
   *
   * @param {Object} options - `{ es, index, esIndex, job, readAt }`, as fromElasticsearch has them
   * @returns {Promise} resolves once done; the job says how it went
   */
  async function copyPages({ es, index, esIndex, job, readAt }) {
    let after = null;

    for (;;) {
      const body = Object.assign({ size: ES_PAGE, sort: [{ _id: 'asc' }] }, after ? { search_after: after } : {});
      const response = await es.search({ index: esIndex, body });

      if (!complete(response)) {
        fail(job, job.lastId || 'start', 'Elasticsearch answered this page only partly (timed out or a shard failed); stopped '
          + 'without removing anything');

        return;
      }

      const hits = response.hits.hits;

      if (!hits.length) {
        return;
      }

      const done = await writer.putAllFromSource(index, hits.map(hit => ({ id: hit._id, doc: hit._source || {} })), readAt);

      Object.assign(job, { pages: job.pages + 1, read: job.read + hits.length, written: job.written + done.written,
        newer: job.newer + done.newer, lastId: hits[hits.length - 1]._id });
      if (done.failed) {
        fail(job, job.lastId, `a page of ${done.failed} ending here was not stored; the log has the error`);
        job.failed += done.failed - 1;
      }
      after = hits[hits.length - 1].sort;

      if (hits.length < ES_PAGE) {
        return;
      }

      await new Promise(resolve => setTimeout(resolve, PAUSE_MS));
    }
  }

  /**
   * Copies every document of an index from Elasticsearch, with its id and document as they are there, then removes
   * the rows the copy didn't write, which Elasticsearch doesn't have. It notes the database's time, then refreshes the
   * index, so every page shows each write Elasticsearch acknowledged before that time: all a row written before it
   * can hold, since a live copy runs after Elasticsearch answers. Pages overwrite only rows written before that time,
   * and only those can be removed; a row a live write or delete reached since stays as it left it, whatever a page
   * shows. Nothing is copied unless every shard copy refreshed, and nothing is removed when a page failed.
   *
   * @param {Object} options - what to copy
   * @param {Object} options.client - pg client, for the database's time
   * @param {Object} options.es - an Elasticsearch client (`indices.refresh`, `search`)
   * @param {string} options.index - logical index
   * @param {string} options.esIndex - the index's name in Elasticsearch
   * @param {Object} [options.job] - progress object, updated in place
   * @returns {Promise<Object>} the job: pages, read, written, newer, failed, removed, lastId, errors
   */
  async function fromElasticsearch({ client, es, index, esIndex, job = {} }) {
    Object.assign(job, { index, source: 'elasticsearch', pages: 0, read: 0, written: 0, newer: 0, failed: 0, removed: 0, lastId: '',
      errors: [] });

    const readAt = await readTime(client);

    try {
      const failure = refreshFailure(await es.indices.refresh({ index: esIndex }));

      if (failure) {
        fail(job, 'start', `Elasticsearch refreshed the index only partly (${failure}); stopped without copying anything`);
      }
    } catch (err) {
      fail(job, 'start', `Elasticsearch did not refresh the index (${err.message}); stopped without copying anything`);
    }

    if (!job.failed) {
      await copyPages({ es, index, esIndex, job, readAt });
    }

    if (!job.failed) {
      job.removed = await writer.removeUnwrittenSince(index, readAt);
    }

    log('info', `[SEARCH][READ_MODEL][BACKFILL] index=${index} source=elasticsearch read=${job.read} written=${job.written} `
      + `newer=${job.newer} failed=${job.failed} removed=${job.removed}`);

    return job;
  }

  return { run, fromElasticsearch };
}

module.exports.create = create;
module.exports.nextCursor = nextCursor;
module.exports.refreshFailure = refreshFailure;
