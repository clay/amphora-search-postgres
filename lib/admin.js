'use strict';

/**
 * Admin routes for testing the engine in an environment, as one middleware the site mounts where it wants:
 *
 *   POST <base>/status          switches, migrations, table sizes, copy and shadow counters
 *   POST <base>/census          query shapes this process has logged, busiest first
 *   POST <base>/migrate         applies pending migrations (only while a switch needs the tables)
 *   POST <base>/backfill        starts a backfill job from the index's source, or from Elasticsearch for an index
 *                               without one or with source=elasticsearch: ?index=&source=&since=&until=&limit=
 *   POST <base>/parity          starts a parity report job: ?index=&sample=
 *   POST <base>/reconcile       starts one repair run: ?lookbackHours=
 *   POST <base>/job             the current or last job
 *   POST <base>/compare         runs one request on both backends: { op: search|count|mget, query, total, explain }
 *   POST <base>/compare-batch   the same for a list: { requests: [{ op, query, total }] }
 *   POST <base>/override        when the site passes `override`: switches for every process, { settings, hours };
 *                               {} clears them
 *
 * Every route asks the site's `allow(req, action)` first. POST only, so a site's auth that guards writes guards these
 * too. Every write goes to the engine's own tables, never to pages or Elasticsearch.
 */

const settingsModule = require('./settings');

const BASE_PATH = '/_search-read';
const MAX_BATCH = 200;
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_SAMPLE = 2000;

/**
 * Answers with JSON.
 *
 * @param {Object} res - the response
 * @param {number} status - HTTP status
 * @param {Object} body - the answer
 */
function send(res, status, body) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(body));
}

/**
 * The request's JSON body: as a body parser left it, else read from the request.
 *
 * @param {Object} req - the request
 * @returns {Promise<Object>} the body, `{}` when empty
 */
async function readBody(req) {
  if (req.body !== undefined) {
    return req.body || {};
  }

  const chunks = [];
  let size = 0;

  for await (const chunk of req) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      throw Object.assign(new Error('Request body too large'), { status: 413 });
    }
    chunks.push(chunk);
  }

  const text = Buffer.concat(chunks).toString('utf8').trim();

  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error('Request body is not JSON'), { status: 400 });
  }
}

/**
 * An error with an HTTP status.
 *
 * @param {number} status - HTTP status
 * @param {string} message - what went wrong
 * @returns {Error} the error
 */
function failure(status, message) {
  return Object.assign(new Error(message), { status });
}

/**
 * Builds the admin routes for an engine.
 *
 * @param {Object} engine - from engine.create
 * @param {Object} options - who may call them, and where
 * @param {Function} options.allow - `(req, action) => true` to serve the request, a number to answer with that
 *   status (404 hides the routes), anything else 403; may return a Promise
 * @param {Function} [options.override] - `(value, ttlMs) => Promise`: stores switches every process reads, until
 *   `ttlMs` passes; a null value clears them. Without it there is no override route
 * @param {string} [options.basePath] - where the routes live
 * @returns {Function} middleware `(req, res, next)`
 */
function create(engine, { allow, override, basePath = BASE_PATH } = {}) {
  if (typeof allow !== 'function') {
    throw new Error('The admin routes need allow(req, action), which decides who may call them');
  }

  const log = engine.log;
  const routes = {
    status: () => engine.status(),
    census: async () => ({ shapes: engine.census.shapes() }),
    job: async () => ({ job: engine.jobs.current() }),
    migrate: async () => {
      await requireTables();

      return engine.migrate();
    },
    backfill,
    parity,
    reconcile,
    compare: async ({ body }) => {
      await requireTables();

      return engine.compare(body);
    },
    'compare-batch': compareBatch
  };

  if (override) {
    routes.override = setOverride;
  }

  /**
   * Refuses table work while no switch needs the tables, so these routes cannot create them on their own.
   *
   * @returns {Promise<Object>} the settings
   */
  async function requireTables() {
    const current = await engine.settings.get();

    if (!settingsModule.needsTables(current)) {
      throw failure(409, 'No switch needs the search tables (write, reconcile or a non-es read route); turn one on first');
    }

    return current;
  }

  /**
   * A copied index named by the request.
   *
   * @param {URLSearchParams} params - the query string
   * @returns {string} the logical index
   */
  function indexParam(params) {
    const index = engine.catalog.logicalIndex(params.get('index') || '');

    if (!engine.catalog.tableOf(index)) {
      throw failure(400, `Name a copied index: ?index=${engine.catalog.names().join('|')}`);
    }

    return index;
  }

  /**
   * Starts a backfill job from an index's source.
   *
   * @param {Object} request - `{ params }`
   * @returns {Promise<Object>} the job
   */
  async function backfill({ params }) {
    const index = indexParam(params);
    const asked = params.get('source');
    const options = { index, source: asked === 'elasticsearch' || !engine.catalog.source(index) ? 'elasticsearch' : 'source',
      since: params.get('since') || undefined, until: params.get('until') || undefined, limit: Number(params.get('limit')) || Infinity };

    if (asked && !['elasticsearch', 'source'].includes(asked)) {
      throw failure(400, 'source is elasticsearch or source');
    }

    await requireTables();
    await engine.ensureSchema();

    return engine.jobs.start('backfill', options, progress => engine.backfill(index, Object.assign({}, options, { job: progress })));
  }

  /**
   * Starts a parity report job.
   *
   * @param {Object} request - `{ params }`
   * @returns {Promise<Object>} the job
   */
  async function parity({ params }) {
    const index = indexParam(params);
    const sample = Math.min(Number(params.get('sample')) || 200, MAX_SAMPLE);

    await requireTables();

    return engine.jobs.start('parity', { index, sample }, () => engine.parity(index, { sample }));
  }

  /**
   * Starts one repair run.
   *
   * @param {Object} request - `{ params }`
   * @returns {Promise<Object>} the job
   */
  async function reconcile({ params }) {
    const lookbackHours = Number(params.get('lookbackHours')) || 3;

    await requireTables();

    return engine.jobs.start('reconcile', { lookbackHours }, () => engine.repair.runOnce({ lookbackHours }));
  }

  /**
   * Compares a list of requests on both backends, one after another.
   *
   * @param {Object} request - `{ body }`: `{ requests }`
   * @returns {Promise<Object>} counts and each comparison
   */
  async function compareBatch({ body }) {
    await requireTables();

    const results = [];

    for (const request of (body.requests || []).slice(0, MAX_BATCH)) {
      results.push(await engine.compare(request));
    }

    return {
      total: results.length,
      matched: results.filter(result => result.comparison && result.comparison.match).length,
      refused: results.filter(result => result.refused).length,
      errors: results.filter(result => result.error && !result.refused).length,
      results
    };
  }

  /**
   * Sets or clears the switches every process reads, through the site's override.
   *
   * @param {Object} request - `{ body }`: `{ settings, hours }`
   * @returns {Promise<Object>} the override and the settings now in force here
   */
  async function setOverride({ body }) {
    const set = await override(body.settings || null, (Number(body.hours) || 4) * 36e5);

    log('info', '[SEARCH][READ_MODEL][OVERRIDE] switches overridden for this environment', {
      settings: JSON.stringify(body.settings || null)
    });

    return { override: set === undefined ? null : set, settings: await engine.settings.refresh() };
  }

  /**
   * Serves one request, or passes it on when it is not one of these routes.
   *
   * @param {Object} req - the request
   * @param {Object} res - the response
   * @param {Function} [next] - the next middleware
   * @returns {Promise} resolves once answered
   */
  async function handle(req, res, next) {
    const url = new URL(req.url || '/', 'http://localhost');
    const action = url.pathname.startsWith(`${basePath}/`) ? url.pathname.slice(basePath.length + 1) : null;

    if (req.method !== 'POST' || !Object.hasOwn(routes, action)) {
      return next ? next() : send(res, 404, { error: 'Not found' });
    }

    try {
      const verdict = await allow(req, action);

      if (verdict !== true) {
        return send(res, typeof verdict === 'number' ? verdict : 403, { error: verdict === 404 ? 'Not found' : 'Not allowed' });
      }

      send(res, 200, await routes[action]({ req, params: url.searchParams, body: await readBody(req) }));
    } catch (err) {
      log('warn', '[SEARCH][READ_MODEL][ADMIN] request failed', { path: url.pathname, error: err.message });
      send(res, err.status || 500, { error: err.message, reason: err.reason });
    }
  }

  return handle;
}

module.exports.create = create;
module.exports.readBody = readBody;
module.exports.BASE_PATH = BASE_PATH;
