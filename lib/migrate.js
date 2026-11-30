'use strict';

/**
 * Versioned migrations for the engine's `search` schema, applied by the app behind a Postgres advisory lock, the
 * way amphora-storage-postgres applies its own at boot. Two namespaces, recorded apart, so a package upgrade never
 * collides with a site's own migrations:
 *
 * - the package's, in ./migrations, recorded in `search.package_migrations`
 * - the site's, from the folders it passes, recorded in `search.schema_migrations`
 *
 * Between the two, every index the site lists gets its table, so the site's migrations can alter those tables.
 * Nothing runs until something needs the tables (a write, a Postgres read, a repair or an admin route).
 *
 * Files are `NNN_name.sql`, applied in order, each once, with a checksum. A file whose first line is
 * `-- no-transaction` runs statement by statement outside a transaction, for CREATE INDEX CONCURRENTLY on filled
 * tables. A changed checksum stops the runner: never edit an applied file, add a new one.
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const lists = require('./lists');

const PACKAGE_DIR = path.join(__dirname, '..', 'migrations');
const TABLES = { package: 'search.package_migrations', site: 'search.schema_migrations' };
// Arbitrary, fixed: two processes never migrate at once. amphora-storage-postgres's lock uses a different key.
const LOCK_KEY = '7213917150420931';
const LOCK_WAIT_MS = 60000;
const LOCK_POLL_MS = 500;
const MIGRATION_TIMEOUT_MS = 15 * 60 * 1000;
const NO_TRANSACTION = /^--\s*no-transaction\b/;
// Postgres codes that mean the schema, a table or a function is gone, e.g. after a database is restored from a copy.
const MISSING = ['3F000', '42P01', '42883'];
// After a failed run, callers get the same error for this long instead of starting another run.
const RETRY_AFTER_MS = 60000;

/**
 * Lists the migration files in some folders, in version order.
 *
 * @param {string[]} dirs - folders holding `NNN_name.sql` files
 * @returns {Object[]} `{ version, name, sql, checksum, transaction }`
 */
function list(dirs) {
  const found = [];

  dirs.forEach(dir => {
    fs.readdirSync(dir)
      .filter(file => /^\d{3}_[a-z0-9_]+\.sql$/.test(file))
      .forEach(file => {
        const sql = fs.readFileSync(path.join(dir, file), 'utf8');

        found.push({
          version: Number(file.slice(0, 3)),
          name: file.slice(4, -4),
          sql,
          checksum: crypto.createHash('sha256').update(sql).digest('hex'),
          transaction: !NO_TRANSACTION.test(sql)
        });
      });
  });

  found.sort((a, b) => a.version - b.version);
  found.forEach((migration, at) => {
    if (at && found[at - 1].version === migration.version) {
      throw new Error(`Two migrations have version ${migration.version}: ${found[at - 1].name} and ${migration.name}`);
    }
  });

  return found;
}

/**
 * Splits a no-transaction file into statements. Only for files without function bodies or quoted semicolons.
 *
 * @param {string} sql - the file
 * @returns {string[]} statements without comments
 */
function statements(sql) {
  return sql
    .split('\n')
    .filter(line => !/^\s*--/.test(line))
    .join('\n')
    .split(';')
    .map(statement => statement.trim())
    .filter(Boolean);
}

/**
 * Waits for the advisory lock, polling, so a stuck migration elsewhere cannot hang this process forever.
 *
 * @param {Object} client - a connected client
 * @param {number} waitMs - how long to keep trying
 * @returns {Promise<boolean>} true once held, false after waitMs
 */
async function acquire(client, waitMs) {
  const deadline = Date.now() + waitMs;

  while (Date.now() < deadline) {
    const { rows } = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [LOCK_KEY]);

    if (rows[0].locked) {
      return true;
    }

    await new Promise(resolve => setTimeout(resolve, LOCK_POLL_MS));
  }

  return false;
}

/**
 * The migrations not applied yet. Refuses when an applied one has changed since.
 *
 * @param {Object[]} migrations - from list()
 * @param {Object[]} rows - `{ version, checksum }` already recorded
 * @returns {Object[]} migrations to apply, in order
 */
function pending(migrations, rows) {
  const done = new Map(rows.map(row => [row.version, row.checksum]));

  migrations.forEach(migration => {
    if (done.has(migration.version) && done.get(migration.version) !== migration.checksum) {
      throw new Error(`Migration ${migration.version} (${migration.name}) changed after it was applied`);
    }
  });

  return migrations.filter(migration => !done.has(migration.version));
}

/**
 * Applies one migration and records it.
 *
 * @param {Object} client - a connected client holding the lock
 * @param {string} table - where its namespace records migrations
 * @param {Object} migration - from list()
 * @returns {Promise} resolves once recorded
 */
async function apply(client, table, migration) {
  const record = [`INSERT INTO ${table} (version, name, checksum) VALUES ($1, $2, $3)`,
    [migration.version, migration.name, migration.checksum]];

  if (!migration.transaction) {
    for (const statement of statements(migration.sql)) {
      await client.query(statement);
    }
    await client.query(...record);

    return;
  }

  await client.query('BEGIN');
  try {
    await client.query(migration.sql);
    await client.query(...record);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  }
}

/**
 * The last version of a list, or 0.
 *
 * @param {Object[]} migrations - from list()
 * @returns {number} the version
 */
function current(migrations) {
  return migrations.length ? migrations[migrations.length - 1].version : 0;
}

/**
 * Builds the migration runner for one engine.
 *
 * @param {Object} deps - what the runner needs
 * @param {Object} deps.pool - from pool.create
 * @param {Object} deps.catalog - the site's indices; each gets its table
 * @param {string[]} [deps.dirs] - the site's migration folders
 * @param {Function} deps.log - `(level, message, data)`
 * @returns {Object} `{ list, migrate, ensureSchema, isMissingSchema, reset }`
 */
function create({ pool, catalog, dirs = [], log }) {
  let ensured = null;
  let failure = null;

  /**
   * Both namespaces' migration files.
   *
   * @returns {Object} `{ package, site }`, each from list()
   */
  function migrations() {
    return { package: list([PACKAGE_DIR]), site: list(dirs) };
  }

  /**
   * Applies a namespace's pending migrations.
   *
   * @param {Object} client - a connected client holding the lock
   * @param {string} namespace - `package` or `site`
   * @param {Object[]} files - from list()
   * @returns {Promise<number[]>} the versions applied
   */
  async function applyPending(client, namespace, files) {
    const { rows } = await client.query(`SELECT version, checksum FROM ${TABLES[namespace]}`);
    const applied = [];

    for (const migration of pending(files, rows)) {
      await apply(client, TABLES[namespace], migration);
      applied.push(migration.version);
      log('info', `[SEARCH][READ_MODEL][MIGRATE] applied ${namespace} ${migration.version} ${migration.name}`);
    }

    return applied;
  }

  /**
   * Applies every pending migration and creates every index's table. Safe to run from several processes at once
   * and to run again.
   *
   * @param {Object} [options] - for tests and the admin route
   * @param {Function} [options.connect] - returns a connected client
   * @param {number} [options.lockWaitMs] - how long to wait for another process's run
   * @returns {Promise<Object>} `{ applied: { package, site }, current: { package, site } }`, versions
   */
  async function migrate({ connect = () => pool.connectClient('migrate', MIGRATION_TIMEOUT_MS), lockWaitMs = LOCK_WAIT_MS } = {}) {
    const files = migrations();
    const client = await connect();
    const applied = {};

    try {
      if (!await acquire(client, lockWaitMs)) {
        throw new Error(`Could not take the search migration lock within ${lockWaitMs} ms`);
      }

      try {
        // Created under the lock: concurrent CREATE ... IF NOT EXISTS can still collide.
        await client.query('CREATE SCHEMA IF NOT EXISTS search');
        for (const table of Object.values(TABLES)) {
          await client.query(`CREATE TABLE IF NOT EXISTS ${table} (
            version integer PRIMARY KEY,
            name text NOT NULL,
            checksum text NOT NULL,
            applied_at timestamptz NOT NULL DEFAULT now()
          )`);
        }

        applied.package = await applyPending(client, 'package', files.package);
        for (const entry of catalog.entries()) {
          await client.query('SELECT search.create_index_table($1)', [entry.table.replace(/^search\./, '')]);
        }
        await lists.sync(client, catalog, log);
        applied.site = await applyPending(client, 'site', files.site);
      } finally {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK_KEY]).catch(() => {});
      }
    } finally {
      await client.end().catch(() => {});
    }

    return { applied, current: { package: current(files.package), site: current(files.site) } };
  }

  /**
   * Makes sure the schema is current, once per process. After a failure, callers get that error for
   * RETRY_AFTER_MS, then the next caller tries again.
   *
   * @returns {Promise<Object>} the migrate() result
   */
  function ensureSchema() {
    if (failure && Date.now() - failure.at < RETRY_AFTER_MS) {
      return Promise.reject(failure.error);
    }

    if (!ensured) {
      ensured = runner.migrate()
        .then(result => {
          failure = null;

          return result;
        })
        .catch(err => {
          ensured = null;
          failure = { error: err, at: Date.now() };
          log('error', '[SEARCH][READ_MODEL][MIGRATE] failed', { error: err.message });
          throw err;
        });
    }

    return ensured;
  }

  /**
   * Whether a Postgres error means the schema or one of its tables is missing; the next ensureSchema() re-creates it.
   *
   * @param {Error} err - a query error
   * @returns {boolean} true for a missing schema, table or function
   */
  function isMissingSchema(err) {
    if (err && MISSING.includes(err.code)) {
      ensured = null;

      return true;
    }

    return false;
  }

  const runner = {
    list: migrations,
    migrate,
    ensureSchema,
    isMissingSchema,
    reset: () => {
      ensured = null;
      failure = null;
    }
  };

  return runner;
}

module.exports.create = create;
module.exports.list = list;
module.exports.statements = statements;
module.exports.pending = pending;
module.exports.TABLES = TABLES;
module.exports.LOCK_KEY = LOCK_KEY;
module.exports.PACKAGE_DIR = PACKAGE_DIR;
