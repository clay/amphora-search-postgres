'use strict';

/**
 * Where a site's query helper hands each query to the engine. With every switch off, `route` returns null and the
 * helper calls Elasticsearch exactly as it would without the engine. Otherwise each query goes one of three ways,
 * picked per caller, then per index, then by default:
 *
 * - `es`: Elasticsearch only (the census may still log its shape)
 * - `shadow`: Elasticsearch answers; for a sampled share, Postgres answers too, after Elasticsearch, off the request
 *   path, and the two are compared and logged
 * - `pg`: Postgres answers; a refused shape or an error falls back to Elasticsearch
 */

const compare = require('./compare');
const settingsModule = require('./settings');

const MAX_SHADOWS_IN_FLIGHT = 20;
const TIMING_SAMPLES = 200;
const EXAMPLES = 5;

/**
 * Keeps the last TIMING_SAMPLES timings.
 *
 * @param {number[]} list - timings
 * @param {number} ms - a new timing
 */
function addTiming(list, ms) {
  list.push(ms);
  if (list.length > TIMING_SAMPLES) {
    list.shift();
  }
}

/**
 * A percentile of a list.
 *
 * @param {number[]} list - timings
 * @param {number} at - 0 to 1
 * @returns {number|null} the percentile, or null when empty
 */
function percentile(list, at) {
  if (!list.length) {
    return null;
  }

  const sorted = list.slice().sort((a, b) => a - b);

  return sorted[Math.min(sorted.length - 1, Math.floor(at * sorted.length))];
}

/**
 * Builds the routing for one engine.
 *
 * @param {Object} deps - what routing needs
 * @param {Object} deps.settings - the switches
 * @param {Object} deps.reader - from reader.create
 * @param {Object} deps.census - from census.create
 * @param {Object} deps.caller - from caller.create
 * @param {Object} deps.catalog - the site's indices
 * @param {Object} [deps.slack] - time field -> milliseconds comparisons allow
 * @param {Function} deps.log - `(level, message, data)`
 * @returns {Object} `{ route, search, count, mget, summary, reset }`
 */
function create({ settings, reader, census, caller, catalog, slack = compare.DEFAULT_SLACK, log }) {
  const stats = new Map();
  let shadowsInFlight = 0;

  /**
   * The stats bucket for a caller and index.
   *
   * @param {Object} route - from route()
   * @returns {Object} counters and recent timings
   */
  function bucket(route) {
    const key = `${route.caller} ${route.index}`;

    if (!stats.has(key)) {
      stats.set(key, {
        caller: route.caller,
        index: route.index,
        pg: 0,
        fallbacks: 0,
        refused: {},
        compared: 0,
        matched: 0,
        mismatched: { ids: 0, order: 0, total: 0, source: 0 },
        approximate: 0,
        errors: 0,
        examples: [],
        esMs: [],
        pgMs: []
      });
    }

    return stats.get(key);
  }

  /**
   * Decides how one query runs. Synchronous and cheap; null when nothing is switched on.
   *
   * @param {string} op - `search`, `count` or `mget`
   * @param {Object} query - the request; for mget `{ index, ids, fields }`
   * @param {Object} [options] - who is asking, and what they read
   * @param {string} [options.caller] - overrides the stack-based caller
   * @param {boolean} [options.total] - false when the caller never sees `hits.total`, so Postgres can skip counting
   * @returns {Object|null} `{ op, mode, caller, index, settings, total }`, or null to call Elasticsearch directly
   */
  function route(op, query, options = {}) {
    const current = settings.current();

    if (!settingsModule.needsRouting(current)) {
      return null;
    }

    const name = options.caller || caller.fromStack();
    const index = catalog.logicalIndex(String(query && query.index || ''));
    const mode = current.read.callers[name] || current.read.indices[index] || current.read.default;

    census.record({ op, query, caller: name }, current.census);

    if (mode === 'es') {
      return null;
    }

    return { op, mode, caller: name, index, settings: current, total: options.total !== false };
  }

  /**
   * Whether this query falls in the shadow sample, with room to run it.
   *
   * @param {Object} route - from route()
   * @returns {boolean} true to run Postgres's side too
   */
  function shadowed(route) {
    return route.mode === 'shadow' && Math.random() < route.settings.shadowSample && shadowsInFlight < MAX_SHADOWS_IN_FLIGHT;
  }

  /**
   * Runs Postgres's side of a shadowed query after Elasticsearch answered, and logs the comparison, then frees the
   * shadow slot run() took. Never rejects.
   *
   * @param {Object} route - from route()
   * @param {Object} work - `{ readModel, comparer }`: `() => Promise` of Postgres's answer and
   *   `(esResult, pgResult) => comparison`
   * @param {Object} es - `{ result, ms }`: Elasticsearch's answer and time
   * @returns {Promise} settles when logged
   */
  async function shadow(route, { readModel, comparer }, { result: esResult, ms: esMs }) {
    const counters = bucket(route);
    const started = Date.now();

    try {
      const pgResult = await readModel();
      const pgMs = Date.now() - started;
      const result = comparer(esResult, pgResult);

      counters.compared++;
      addTiming(counters.esMs, esMs);
      addTiming(counters.pgMs, pgMs);
      if (result.match) {
        counters.matched++;
      } else {
        counters.examples.unshift(Object.assign({ at: new Date().toISOString() }, result));
        counters.examples.length = Math.min(counters.examples.length, EXAMPLES);
      }
      ['ids', 'order', 'total', 'source'].forEach(part => {
        if (result[part] === false) {
          counters.mismatched[part]++;
        }
      });
      if (pgResult && pgResult._readModel && pgResult._readModel.approximate) {
        counters.approximate++;
      }

      log(result.match ? 'info' : 'warn', `[SEARCH][SHADOW] op=${route.op} caller=${route.caller} index=${route.index} `
        + `match=${result.match} esMs=${esMs} pgMs=${pgMs}`, Object.assign({ approximate: Boolean(pgResult && pgResult._readModel
        && pgResult._readModel.approximate) }, result));
    } catch (err) {
      if (err.refused) {
        counters.refused[err.reason] = (counters.refused[err.reason] || 0) + 1;
      } else {
        counters.errors++;
        counters.examples.unshift({ at: new Date().toISOString(), error: err.message });
        counters.examples.length = Math.min(counters.examples.length, EXAMPLES);
        log('warn', `[SEARCH][SHADOW][ERROR] op=${route.op} caller=${route.caller} index=${route.index}`, { error: err.message });
      }
    } finally {
      shadowsInFlight--;
    }
  }

  /**
   * Answers from Postgres, falling back to Elasticsearch on a refusal or an error.
   *
   * @param {Object} route - from route()
   * @param {Function} readModel - `() => Promise` of Postgres's answer
   * @param {Function} es - `() => Promise` of Elasticsearch's answer
   * @returns {Promise} the answer
   */
  async function primary(route, readModel, es) {
    const counters = bucket(route);
    const started = Date.now();

    try {
      const result = await readModel();

      counters.pg++;
      addTiming(counters.pgMs, Date.now() - started);

      return result;
    } catch (err) {
      counters.fallbacks++;
      if (err.refused) {
        counters.refused[err.reason] = (counters.refused[err.reason] || 0) + 1;
      } else {
        counters.errors++;
        log('warn', `[SEARCH][READ_MODEL][FALLBACK] op=${route.op} caller=${route.caller} index=${route.index}`, { error: err.message });
      }

      return es();
    }
  }

  /**
   * Runs one query the way its route says.
   *
   * @param {Object} route - from route()
   * @param {Function} es - `() => Promise` of Elasticsearch's answer
   * @param {Function} readModel - `() => Promise` of Postgres's answer
   * @param {Function} comparer - `(esResult, pgResult) => comparison`
   * @returns {Promise} the answer callers get
   */
  function run(route, es, readModel, comparer) {
    if (route.mode === 'pg') {
      return primary(route, readModel, es);
    }

    if (!shadowed(route)) {
      return es();
    }

    const started = Date.now();

    // The slot is taken now, so requests arriving while Elasticsearch answers see the cap; shadow() frees it.
    shadowsInFlight++;

    return es().then(result => {
      shadowLater(route, { readModel, comparer }, result, Date.now() - started);

      return result;
    }, err => {
      shadowsInFlight--;
      throw err;
    });
  }

  /**
   * Starts the comparison off the request path, on a copy of Elasticsearch's answer: callers add fields to the hits
   * they get (feeds do) while Postgres is still answering.
   *
   * @param {Object} route - from route()
   * @param {Object} work - `{ readModel, comparer }`, as for shadow()
   * @param {Object} result - Elasticsearch's answer, plain JSON
   * @param {number} ms - Elasticsearch's time
   */
  function shadowLater(route, work, result, ms) {
    let copy;

    try {
      copy = JSON.parse(JSON.stringify(result));
    } catch {
      shadowsInFlight--;

      return;
    }

    shadow(route, work, { result: copy, ms }).catch(() => {});
  }

  /**
   * A search.
   *
   * @param {Object} route - from route()
   * @param {Object} query - the request
   * @param {Function} es - `() => Promise` of Elasticsearch's raw response
   * @returns {Promise<Object>} the raw response
   */
  function search(route, query, es) {
    const total = route.total !== false;

    return run(route, es, () => reader.search(query, { total }), (esResult, pgResult) => compare.compareSearch(esResult, pgResult, {
      unordered: Boolean(pgResult && pgResult._readModel && pgResult._readModel.unordered),
      size: query.body && query.body.size !== undefined ? query.body.size : 10,
      ignoreFields: route.settings.compareIgnoreFields,
      checkTotal: total,
      slack
    }));
  }

  /**
   * A count.
   *
   * @param {Object} route - from route()
   * @param {Object} query - the request
   * @param {Function} es - `() => Promise` of Elasticsearch's count response (`{ count }`)
   * @returns {Promise<Object>} `{ count }`
   */
  function count(route, query, es) {
    return run(route, es, () => reader.count(query).then(total => ({ count: total })), (esResult, pgResult) => {
      const same = esResult && pgResult && esResult.count === pgResult.count;

      return { match: same, total: same, esTotal: esResult && esResult.count, pgTotal: pgResult && pgResult.count };
    });
  }

  /**
   * Documents by id.
   *
   * @param {Object} route - from route()
   * @param {Object} request - `{ index, ids, fields }`
   * @param {Function} es - `() => Promise` of Elasticsearch's mget response
   * @returns {Promise<Object>} `{ docs }`
   */
  function mget(route, request, es) {
    return run(route, es, () => reader.mget(request.index, request.ids, request.fields), (esResult, pgResult) => compare.compareMget(
      esResult, pgResult, { ignoreFields: route.settings.compareIgnoreFields, slack }
    ));
  }

  /**
   * The per caller and index counters, with p50 and p95 timings.
   *
   * @returns {Object[]} one summary per bucket
   */
  function summary() {
    return Array.from(stats.values()).map(entry => Object.assign({}, entry, {
      esMs: { p50: percentile(entry.esMs, 0.5), p95: percentile(entry.esMs, 0.95), n: entry.esMs.length },
      pgMs: { p50: percentile(entry.pgMs, 0.5), p95: percentile(entry.pgMs, 0.95), n: entry.pgMs.length }
    }));
  }

  return {
    route,
    search,
    count,
    mget,
    summary,
    reset: () => {
      stats.clear();
      shadowsInFlight = 0;
    }
  };
}

module.exports.create = create;
