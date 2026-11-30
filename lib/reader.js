'use strict';

/**
 * Runs translated queries on Postgres and answers in Elasticsearch 6's shapes, so callers cannot tell the backends
 * apart: `hits.total` a number, `_score` and `max_score` null under a field sort, `sort` on each hit when the
 * request sorted, missing values sorted last with Elasticsearch's stand-ins (Long.MAX/MIN, a double's infinity).
 */

const translatorModule = require('./translator');
const lookupsModule = require('./lookups');
const { filterSource } = require('./source-filter');

/**
 * Turns a stored sort value into what Elasticsearch puts in `hit.sort`.
 *
 * @param {*} value - the row's value
 * @param {Object} sort - from the translation
 * @returns {*} the Elasticsearch sort value
 */
function sortValue(value, sort) {
  if (value === null || value === undefined) {
    if (sort.kind === 'keyword') {
      return null;
    }

    // Elasticsearch's stand-in sorts where the missing value goes: the largest last ascending or first descending, the
    // smallest otherwise (a long's, or a double's infinity).
    const [lastAscending, lastDescending] = translatorModule.missingSortValues(sort);

    return (sort.order === 'desc') === (sort.nulls === 'FIRST') ? lastAscending : lastDescending;
  }

  return sort.kind === 'keyword' ? value : Number(value);
}

/**
 * Formats rows as an Elasticsearch search response.
 *
 * @param {Object} query - the request
 * @param {Object} translation - from translator.translate
 * @param {Object} result - `{ rows, total, took }`: result rows, the count when computed, milliseconds
 * @returns {Object} the response
 */
function format(query, translation, { rows, total, took }) {
  const scores = rows.map(row => row._score === null || row._score === undefined ? 1 : Number(row._score));
  const hits = rows.map((row, at) => {
    const hit = {
      _index: query.index,
      _type: '_doc',
      _id: row.id,
      _score: translation.scored ? scores[at] : null
    };

    if (translation.source.enabled) {
      hit._source = filterSource(row.doc, translation.source);
    }

    if (translation.explicitSort) {
      hit.sort = translation.sorts.map((sort, index) => sortValue(row[`_s${index}`], sort));
    }

    return hit;
  });

  return {
    took,
    timed_out: false,
    _shards: { total: 1, successful: 1, skipped: 0, failed: 0 },
    hits: {
      total,
      max_score: translation.scored && hits.length ? Math.max(...scores) : null,
      hits
    }
  };
}

/**
 * Builds the reader for one engine.
 *
 * @param {Object} deps - what the reader needs
 * @param {Object} deps.catalog - the site's indices
 * @param {Object} deps.translator - from translator.create
 * @param {Object} deps.pool - from pool.create
 * @param {Object} deps.migrations - from migrate.create
 * @param {Object} deps.settings - the switches, for the read timeout
 * @returns {Object} `{ search, count, mget, explain }`
 */
function create({ catalog, translator, pool, migrations, settings }) {
  /**
   * Runs a statement on the read pool, re-creating the schema once if it has gone missing.
   *
   * @param {string} sql - the statement
   * @param {Array} params - its parameters
   * @returns {Promise<Object>} the pg result
   */
  async function run(sql, params) {
    await migrations.ensureSchema();

    const reads = pool.readPool(settings.current().readTimeoutMs);

    try {
      return await reads.query(sql, params);
    } catch (err) {
      if (migrations.isMissingSchema(err)) {
        await migrations.ensureSchema();

        return reads.query(sql, params);
      }
      throw err;
    }
  }

  /**
   * Runs work on one read connection in one transaction, so a setting it makes with SET LOCAL holds for it alone.
   *
   * @param {Function} work - `(client) => Promise`
   * @returns {Promise<*>} what the work returns
   */
  async function inTransaction(work) {
    await migrations.ensureSchema();

    const client = await pool.readPool(settings.current().readTimeoutMs).connect();

    try {
      await client.query('BEGIN');

      const result = await work(client);

      await client.query('COMMIT');

      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  const lookups = lookupsModule.create({ catalog, translator, run, inTransaction });

  /**
   * A search, answered from Postgres.
   *
   * @param {Object} query - `{ index, type, body }`
   * @param {Object} [options] - how to answer
   * @param {number} [options.now] - epoch ms for date math
   * @param {boolean} [options.total] - false skips the count query, for callers that never see `hits.total`
   * @returns {Promise<Object>} an Elasticsearch-shaped response, with `_readModel` describing the translation;
   *   `hits.total` is null when not counted
   */
  async function search(query, { now = Date.now(), total = true } = {}) {
    const full = await lookups.translateWithLookups(translator.translate, query, { now, total });
    const started = Date.now();
    const firstPass = await lookups.searchSimilarFirst(query, full, { now, total });
    const kept = firstPass && firstPass.exact ? firstPass : null;
    const translation = kept ? kept.translation : full;
    const [rows, count] = kept ? [{ rows: kept.rows }, null] : await Promise.all([
      run(translation.sql, translation.params),
      translation.countSql ? run(translation.countSql, translation.countParams) : null
    ]);
    const response = format(query, translation, {
      rows: rows.rows,
      total: count ? Number(count.rows[0].total) : null,
      took: Date.now() - started
    });

    Object.defineProperty(response, '_readModel', {
      value: { approximate: translation.approximate, unordered: translation.unordered, sorts: translation.sorts, sql: translation.sql,
        params: translation.params },
      enumerable: false
    });

    return response;
  }

  /**
   * A count, answered from Postgres.
   *
   * @param {Object} query - `{ index, type, body: { query } }`
   * @param {Object} [options] - how to answer
   * @param {number} [options.now] - epoch ms for date math
   * @returns {Promise<number>} the count
   */
  async function count(query, { now = Date.now() } = {}) {
    const translation = await lookups.translateWithLookups(translator.translateCount, query, { now });
    const result = await run(translation.sql, translation.params);

    return Number(result.rows[0].total);
  }

  /**
   * Fetches documents by id, the way `mget` answers: one entry per id, in order, `found` false for missing ones.
   *
   * @param {string} index - index or alias
   * @param {string[]} ids - document ids
   * @param {string[]} [include] - `_source` fields
   * @returns {Promise<Object>} `{ docs }`
   */
  async function mget(index, ids = [], include) {
    const unreadable = catalog.unreadable(index);

    if (unreadable) {
      throw new translatorModule.Refusal(unreadable);
    }

    const table = catalog.tableOf(index);

    const result = ids.length ? await run(`SELECT id, doc FROM ${table} WHERE id = ANY($1::text[])`, [ids.map(String)]) : { rows: [] };
    const byId = new Map(result.rows.map(row => [row.id, row.doc]));
    const filter = { includes: Array.isArray(include) ? include : [], excludes: [] };

    return {
      docs: ids.map(id => byId.has(String(id))
        ? { _index: index, _type: '_doc', _id: String(id), _version: 1, found: true, _source: filterSource(byId.get(String(id)), filter) }
        : { _index: index, _type: '_doc', _id: String(id), found: false })
    };
  }

  /**
   * Runs a search's SQL under EXPLAIN ANALYZE, for the admin compare route: the plan Postgres used and where the time
   * went. The SELECTs run for real, read-only. When more_like_this tries its first pass, each query a search would run
   * gets a heading line.
   *
   * @param {Object} query - `{ index, type, body }`
   * @param {Object} [options] - how to answer
   * @param {number} [options.now] - epoch ms for date math
   * @returns {Promise<string[]>} the plan, one line per entry
   */
  async function explain(query, { now = Date.now() } = {}) {
    const full = await lookups.translateWithLookups(translator.translate, query, { now, total: false });
    const firstPass = await lookups.searchSimilarFirst(query, full, { now, total: false });
    const runs = firstPass
      ? [[`First pass, documents sharing a rarer term (${firstPass.exact ? 'kept' : 'not exact'}):`, firstPass.translation]]
        .concat(firstPass.exact ? [] : [['Full query:', full]])
      : [[null, full]];
    const lines = [];

    for (const [heading, translation] of runs) {
      const result = await run(`EXPLAIN (ANALYZE, BUFFERS) ${translation.sql}`, translation.params);

      lines.push(...heading ? [heading] : [], ...result.rows.map(row => row['QUERY PLAN']));
    }

    return lines;
  }

  return { search, count, mget, explain };
}

module.exports.create = create;
module.exports.format = format;
module.exports.sortValue = sortValue;
