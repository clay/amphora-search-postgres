'use strict';

/**
 * Builds one engine from a site's options: its indices, its Postgres, its migrations, where its switches come from
 * and its logger. Everything below is per engine; nothing is shared between two engines in one process.
 */

const adminModule = require('./admin');
const backfillModule = require('./backfill');
const callerModule = require('./caller');
const catalogModule = require('./catalog');
const censusModule = require('./census');
const columns = require('./columns');
const compare = require('./compare');
const install = require('./install');
const jobsModule = require('./jobs');
const migrateModule = require('./migrate');
const parityModule = require('./parity');
const poolModule = require('./pool');
const readerModule = require('./reader');
const repairModule = require('./repair');
const routingModule = require('./routing');
const settingsModule = require('./settings');
const translatorModule = require('./translator');
const writerModule = require('./writer');

const JOB_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * A logger that drops everything.
 */
function silent() {}

/**
 * Builds an engine.
 *
 * @param {Object} [options] - the site's setup
 * @param {Object} [options.indices] - index name -> `{ mapping, singleValued, columns, arrayPrefix, dateField, source }`
 *   (catalog.js)
 * @param {string} [options.prefix] - the prefix amphora-search puts before index names (its ELASTIC_PREFIX)
 * @param {Object} [options.pg] - Postgres: `{ connectionString | host, port, user, password, database, ssl, readPool,
 *   writePool, readTimeoutMs, writeTimeoutMs, applicationName, driver }`
 * @param {string|string[]} [options.migrations] - the site's own migration folders
 * @param {Function|Object} [options.settings] - the switches: `() => value` (or a Promise of it), or a fixed value
 * @param {Object} [options.caller] - how to name callers (caller.js)
 * @param {Object} [options.timeSlack] - time field -> milliseconds comparisons allow; `{ publishTime: 600000 }` by
 *   default
 * @param {Function} [options.elasticsearch] - `() => client` for parity and comparisons; by default the client of the
 *   elastic service passed to install()
 * @param {Function} [options.log] - `(level, message, data)`; nothing is logged without one
 * @returns {Object} the engine
 */
function create(options = {}) {
  const log = options.log || silent;
  const pg = options.pg || {};
  const slack = options.timeSlack || compare.DEFAULT_SLACK;
  const catalog = catalogModule.create({ indices: options.indices, prefix: options.prefix });
  const translator = translatorModule.create(catalog);
  const settings = settingsModule.create({ source: options.settings, defaults: { readTimeoutMs: Number(pg.readTimeoutMs) || undefined }, log });
  const pool = poolModule.create({ config: pg, log });
  const migrations = migrateModule.create({ pool, catalog, dirs: [].concat(options.migrations || []), log });
  const writer = writerModule.create({ catalog, pool, migrations, log });
  const reader = readerModule.create({ catalog, translator, pool, migrations, settings });
  const census = censusModule.create({ catalog, translator, log });
  const routing = routingModule.create({ settings, reader, census, caller: callerModule.create(options.caller), catalog, slack, log });
  const repair = repairModule.create({ catalog, settings, pool, writer, migrations, slack, log });
  const backfills = backfillModule.create({ catalog, writer, log });
  const jobs = jobsModule.create(log);
  let elastic = null;

  /**
   * The Elasticsearch client, for parity and comparisons.
   *
   * @returns {Object} the client
   */
  function elasticsearch() {
    if (options.elasticsearch) {
      return options.elasticsearch();
    }

    if (elastic && typeof elastic.getInstance === 'function') {
      return elastic.getInstance();
    }

    throw new Error('No Elasticsearch client: call install(amphoraSearch.elastic) or pass options.elasticsearch');
  }

  /**
   * Runs work on a dedicated connection.
   *
   * @param {string} name - for application_name
   * @param {Function} work - `(client) => Promise`
   * @returns {Promise} the work's result
   */
  async function withClient(name, work) {
    const client = await pool.connectClient(name, JOB_TIMEOUT_MS);

    try {
      return await work(client);
    } finally {
      await client.end().catch(() => {});
    }
  }

  /**
   * The migrations recorded and the size of each table.
   *
   * @param {Object} client - pg client
   * @returns {Promise<Object>} `{ migrations: { package, site }, sizes }`, or `{ schema: 'missing' }`
   */
  async function tables(client) {
    const found = (await client.query(`SELECT to_regclass('${migrateModule.TABLES.package}') AS package,
      to_regclass('${migrateModule.TABLES.site}') AS site`)).rows[0];

    if (!found.package && !found.site) {
      return { schema: 'missing' };
    }

    const recorded = {};

    for (const namespace of ['package', 'site']) {
      recorded[namespace] = found[namespace]
        ? (await client.query(`SELECT version, name, applied_at FROM ${migrateModule.TABLES[namespace]} ORDER BY version`)).rows
        : [];
    }

    const sizes = (await client.query(`SELECT c.relname AS table, c.reltuples::bigint AS estimated_rows,
        pg_total_relation_size(c.oid) AS bytes
      FROM pg_class AS c JOIN pg_namespace AS n ON n.oid = c.relnamespace
      WHERE n.nspname = 'search' AND c.relkind = 'r' ORDER BY c.relname`)).rows;

    return { migrations: recorded, sizes };
  }

  /**
   * What the engine is doing: switches, counters and, with a database, its tables.
   *
   * @returns {Promise<Object>} the status
   */
  async function status() {
    const current = await settings.get();
    const job = jobs.current();
    const body = {
      settings: current,
      needsTables: settingsModule.needsTables(current),
      postgresConfigured: pool.configured(),
      writer: writer.stats,
      shadow: routing.summary(),
      censusShapes: census.shapes().length,
      repair: repair.lastRun(),
      job: job && { kind: job.kind, state: job.state, startedAt: job.startedAt }
    };

    if (pool.configured()) {
      body.tables = await withClient('status', tables);
    }

    return body;
  }

  /**
   * Counts on both backends.
   *
   * @param {Object} prepared - the request, its index prefixed
   * @param {Object} out - the answer so far, updated in place
   * @returns {Promise} resolves once compared
   */
  async function compareCount(prepared, out) {
    let started = Date.now();
    const esCount = (await elasticsearch().count(prepared)).count;

    out.esMs = Date.now() - started;
    started = Date.now();
    out.sql = translator.translateCount(prepared).sql;

    const pgCount = await reader.count(prepared);

    out.pgMs = Date.now() - started;
    out.comparison = { match: esCount === pgCount, esTotal: esCount, pgTotal: pgCount };
  }

  /**
   * Documents by id on both backends.
   *
   * @param {Object} prepared - `{ index, ids, fields }`, the index prefixed
   * @param {Object} out - the answer so far, updated in place
   * @returns {Promise} resolves once compared
   */
  async function compareMget(prepared, out) {
    let started = Date.now();
    const esDocs = await elasticsearch().mget({ index: prepared.index, body: { ids: prepared.ids || [] } });

    out.esMs = Date.now() - started;
    started = Date.now();

    const pgDocs = await reader.mget(prepared.index, prepared.ids || [], prepared.fields);

    out.pgMs = Date.now() - started;
    out.comparison = compare.compareMget(esDocs, pgDocs, { ignoreFields: settings.current().compareIgnoreFields, slack });
  }

  /**
   * A search on both backends.
   *
   * @param {Object} prepared - the request, its index prefixed
   * @param {Object} out - the answer so far, updated in place
   * @param {boolean} total - false skips Postgres's count and the total check
   * @returns {Promise} resolves once compared
   */
  async function compareSearch(prepared, out, total) {
    let started = Date.now();
    const esResult = await elasticsearch().search(prepared);

    out.esMs = Date.now() - started;
    started = Date.now();

    const translation = translator.translate(prepared);
    const pgResult = await reader.search(prepared, { total });
    // The SQL the reader ran, with what it looked up first; a stand-in reader may not say.
    const ran = pgResult._readModel || translation;

    out.pgMs = Date.now() - started;
    out.sql = ran.sql;
    out.params = ran.params;
    out.approximate = translation.approximate;
    out.comparison = compare.compareSearch(esResult, pgResult, {
      unordered: translation.unordered,
      size: translation.size,
      ignoreFields: settings.current().compareIgnoreFields,
      checkTotal: total,
      slack
    });
    out.esIds = esResult.hits.hits.map(hit => hit._id);
    out.pgIds = pgResult.hits.hits.map(hit => hit._id);
  }

  /**
   * Runs one request on both backends and compares the answers.
   *
   * @param {Object} [request] - `{ op, query, total, explain }`: `search` (the default), `count` or `mget`; `query.index`
   *   is the logical index; `total: false` skips Postgres's count and the total check, as for a caller that never reads
   *   it; `explain: true` adds the plan Postgres ran a search with, with its real timings
   * @returns {Promise<Object>} both timings, the comparison, and the SQL for searches and counts
   */
  async function compareOne(request = {}) {
    const op = request.op || 'search';
    const query = request.query || {};
    const prepared = Object.assign({}, query, { index: catalog.prefixed(query.index || '') });
    const out = { op, index: catalog.logicalIndex(prepared.index) };

    try {
      if (op === 'count') {
        await compareCount(prepared, out);
      } else if (op === 'mget') {
        await compareMget(prepared, out);
      } else {
        await compareSearch(prepared, out, request.total !== false);
        if (request.explain) {
          out.plan = await reader.explain(prepared);
        }
      }
    } catch (err) {
      out.error = err.message;
      out.refused = Boolean(err.refused);
      out.reason = err.reason;
    }

    return out;
  }

  /**
   * The parity report for one index.
   *
   * @param {string} index - logical index
   * @param {Object} [reportOptions] - `{ sample }`
   * @returns {Promise<Object>} the report (parity.js)
   */
  function parity(index, { sample = 200 } = {}) {
    return withClient('parity', client => parityModule.report({
      catalog,
      index: catalog.logicalIndex(index),
      es: elasticsearch(),
      client,
      sample,
      ignoreFields: settings.current().compareIgnoreFields,
      slack
    }));
  }

  /**
   * Backfills one index on a dedicated connection: from its source, or from Elasticsearch's own records for an index
   * without one or when `fill.source` is `elasticsearch`.
   *
   * @param {string} index - logical index
   * @param {Object} [fill] - `{ source, since, until, limit, job }` (backfill.js)
   * @returns {Promise<Object>} the job
   */
  function backfill(index, fill = {}) {
    const logical = catalog.logicalIndex(index);

    if (fill.source === 'elasticsearch' || !catalog.source(logical)) {
      return withClient('backfill', client => backfills.fromElasticsearch(Object.assign({}, fill, {
        index: logical, client, es: elasticsearch(), esIndex: catalog.prefixed(logical)
      })));
    }

    return withClient('backfill', client => backfills.run(Object.assign({}, fill, { index: logical, client })));
  }

  /**
   * The migration that adds an index's declared stored columns, to save among the site's migrations.
   *
   * @param {string} index - logical index
   * @returns {string} the SQL, empty when the index declares no columns
   */
  function columnsMigration(index) {
    const entry = catalog.entry(index);

    if (!entry) {
      throw new Error(`Index ${index} is not copied`);
    }

    return columns.migrationSql(entry.table, entry.columns, entry.indexedFlags);
  }

  /**
   * Checks every declared stored column against the site's migrations.
   *
   * @returns {string[]} one line per problem; empty when every declaration matches its migration
   */
  function checkColumns() {
    return columns.check(catalog.entries(), migrations.list().site.map(migration => migration.sql));
  }

  const engine = {
    log,
    catalog,
    settings,
    census,
    jobs,
    repair,
    writer,
    reader,
    translate: translator.translate,
    translateCount: translator.translateCount,
    check: translator.check,
    route: routing.route,
    search: routing.search,
    count: routing.count,
    mget: routing.mget,
    summary: routing.summary,
    install: target => {
      elastic = target || elastic;

      return install.install(target, { settings, writer, catalog });
    },
    uninstall: target => install.uninstall(target),
    migrate: () => migrations.migrate(),
    ensureSchema: () => migrations.ensureSchema(),
    migrations,
    status,
    compare: compareOne,
    parity,
    backfill,
    columnsMigration,
    checkColumns,
    adminRouter: adminOptions => adminModule.create(engine, adminOptions),
    startRepairs: () => repair.start(),
    /**
     * Stops the repair timer and closes the pools, for shutdown and tests.
     *
     * @returns {Promise} resolves once closed
     */
    end() {
      repair.stop();

      return pool.end();
    }
  };

  return engine;
}

module.exports.create = create;
