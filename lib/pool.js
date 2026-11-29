'use strict';

/**
 * The engine's Postgres connections, separate from amphora-storage-postgres's pool so a slow search can never hold
 * a connection a page render or a publish is waiting for. Two small pools, created on first use only:
 *
 * - reads: `readPool` connections (default 5), statement timeout from the switch (default 1 s)
 * - writes: `writePool` connections (default 3), `writeTimeoutMs` statement timeout (default 5 s); the copy,
 *   backfills and repairs
 *
 * Long jobs (migrations, backfills, parity, repairs) get a dedicated connection each.
 */

const WRITE_TIMEOUT_MS = 5000;
const CONNECT_TIMEOUT_MS = 2000;
const IDLE_MS = 30000;
const CONNECTION_KEYS = ['connectionString', 'host', 'port', 'user', 'password', 'database', 'ssl'];

/**
 * Builds the connections for one engine.
 *
 * @param {Object} deps - the connection settings and a logger
 * @param {Object} [deps.config] - `{ connectionString, host, port, user, password, database, ssl, readPool, writePool,
 *   writeTimeoutMs, applicationName, driver }`; `driver` is the `pg` module or one shaped like it
 * @param {Function} deps.log - `(level, message, data)`
 * @returns {Object} `{ configured, readPool, writePool, connectClient, end }`
 */
function create({ config = {}, log }) {
  const driver = config.driver || require('pg');
  const applicationName = config.applicationName || 'amphora-search-postgres';
  const pools = {};

  /**
   * The settings every connection shares.
   *
   * @returns {Object} the connection settings given, and nothing else
   */
  function connection() {
    const picked = {};

    CONNECTION_KEYS.filter(key => config[key] !== undefined).forEach(key => {
      picked[key] = config[key];
    });

    return picked;
  }

  /**
   * Whether a database is configured at all.
   *
   * @returns {boolean} true with a connection string, a host or a driver of the site's own
   */
  function configured() {
    return Boolean(config.connectionString || config.host || config.driver);
  }

  /**
   * Creates or reuses a named pool. A pool is rebuilt when its statement timeout changes.
   *
   * @param {string} name - `read` or `write`
   * @param {number} max - most connections
   * @param {number} timeoutMs - statement timeout
   * @returns {Object} the pool
   */
  function named(name, max, timeoutMs) {
    const existing = pools[name];

    if (existing && existing.timeoutMs === timeoutMs) {
      return existing.pool;
    }

    if (!configured()) {
      throw new Error('No Postgres connection is configured (pg.connectionString or pg.host)');
    }

    const pool = new driver.Pool(Object.assign(connection(), {
      max,
      idleTimeoutMillis: IDLE_MS,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      statement_timeout: timeoutMs,
      application_name: `${applicationName}-${name}`
    }));

    // An idle client's network error is emitted on the pool; unhandled, it would crash the process.
    pool.on('error', err => log('warn', `[SEARCH][READ_MODEL][POOL] ${name} idle client error`, { error: err.message }));

    if (existing) {
      existing.pool.end().catch(() => {});
    }

    pools[name] = { pool, timeoutMs };

    return pool;
  }

  /**
   * The read pool.
   *
   * @param {number} timeoutMs - statement timeout, from the switch
   * @returns {Object} the pool
   */
  function readPool(timeoutMs) {
    return named('read', Number(config.readPool) || 5, timeoutMs);
  }

  /**
   * The write pool.
   *
   * @returns {Object} the pool
   */
  function writePool() {
    return named('write', Number(config.writePool) || 3, Number(config.writeTimeoutMs) || WRITE_TIMEOUT_MS);
  }

  /**
   * Opens a dedicated connection outside the pools, for long jobs.
   *
   * @param {string} name - for application_name
   * @param {number} timeoutMs - statement timeout
   * @returns {Promise<Object>} a connected client; the caller ends it
   */
  async function connectClient(name, timeoutMs) {
    if (!configured()) {
      throw new Error('No Postgres connection is configured (pg.connectionString or pg.host)');
    }

    const client = new driver.Client(Object.assign(connection(), {
      statement_timeout: timeoutMs,
      application_name: `${applicationName}-${name}`
    }));

    await client.connect();

    return client;
  }

  /**
   * Closes every pool, for shutdown and tests.
   *
   * @returns {Promise} resolves once closed
   */
  function end() {
    const closing = Object.keys(pools).map(name => pools[name].pool.end().catch(() => {}));

    Object.keys(pools).forEach(name => delete pools[name]);

    return Promise.all(closing);
  }

  return { connection, configured, readPool, writePool, connectClient, end };
}

module.exports.create = create;
