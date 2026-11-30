'use strict';

/**
 * Repairs the copy on its own, from the site's document sources rather than from Elasticsearch (which would copy
 * its gaps). For every index whose source can build documents:
 *
 * 1. Rebuilds the documents changed in the last `lookbackHours` and rewrites any that are missing or differ (time
 *    fields within their slack count as equal).
 * 2. When the source can tell which documents are gone, deletes them, a slice of the table per run, resuming where
 *    the last run stopped, so the whole table is swept every few runs.
 *
 * Runs hourly in one process (an advisory lock picks it) while the `reconcile` switch is on; the timer checks the
 * switch on each tick, so turning it on needs no deploy.
 */

const stringify = require('json-stable-stringify');
const compare = require('./compare');
const { nextCursor } = require('./backfill');
const { readTime } = require('./writer');
const lists = require('./lists');

const LOCK_KEY = '7213917150420932';
const INTERVAL_MS = 60 * 60 * 1000;
const JITTER_MS = 5 * 60 * 1000;
const JOB_TIMEOUT_MS = 10 * 60 * 1000;
const SWEEP_SLICE = 20000;
const SWEEP_BATCH = 500;
const MAX_EXAMPLES = 10;

/**
 * Notes an example of what a run changed.
 *
 * @param {Object} job - the run so far
 * @param {string} text - e.g. `rewrote articles abc`
 */
function example(job, text) {
  if (job.examples.length < MAX_EXAMPLES) {
    job.examples.push(text);
  }
}

/**
 * The SELECT list a sweep reads stored documents with: only the fields the source asks for, since whole documents
 * are large.
 *
 * @param {string[]} [fields] - top-level fields
 * @returns {string} SQL
 */
function sweepColumns(fields) {
  if (!Array.isArray(fields) || !fields.length) {
    return 'id, doc';
  }

  const pairs = fields.map(field => `'${String(field).replace(/'/g, '\'\'')}', doc->'${String(field).replace(/'/g, '\'\'')}'`);

  return `id, jsonb_build_object(${pairs.join(', ')}) AS doc`;
}

/**
 * Counts a repair's write that did not happen: a live write or delete newer than the repair's read, or a failure.
 *
 * @param {Object} job - the run so far
 * @param {string} outcome - from writer.putFromSource or writer.deleteFromSource
 * @returns {boolean} true when the write happened
 */
function happened(job, outcome) {
  if (outcome === 'newer' || outcome === 'failed') {
    job[outcome]++;

    return false;
  }

  return true;
}

/**
 * Builds the repair loop for one engine.
 *
 * @param {Object} deps - what repairs need
 * @param {Object} deps.catalog - the site's indices and their sources
 * @param {Object} deps.settings - the switches
 * @param {Object} deps.pool - from pool.create
 * @param {Object} deps.writer - from writer.create
 * @param {Object} deps.migrations - from migrate.create
 * @param {Object} [deps.slack] - time field -> milliseconds comparisons allow
 * @param {Function} deps.log - `(level, message, data)`
 * @returns {Object} `{ runOnce, start, stop, lastRun, resetCursors }`
 */
function create({ catalog, settings, pool, writer, migrations, slack = compare.DEFAULT_SLACK, log }) {
  const cursors = new Map();
  let timer = null;
  let lastRun = null;

  /**
   * Rebuilds an index's recently changed documents and rewrites what differs.
   *
   * @param {Object} client - pg client
   * @param {string} index - logical index
   * @param {number} lookbackHours - window
   * @param {Object} job - the run so far
   * @returns {Promise} resolves when done
   */
  async function repairRecent(client, index, lookbackHours, job) {
    const source = catalog.source(index);
    const table = catalog.tableOf(index);
    const since = new Date(Date.now() - lookbackHours * 36e5).toISOString();
    let after = null;

    do {
      const readAt = await readTime(client);
      const page = await source.documents({ client, after, since }) || {};
      const items = page.items || [];
      const ok = items.filter(item => !item.error && !item.skipped);
      const stored = await client.query(`SELECT id, doc FROM ${table} WHERE id = ANY($1::text[])`, [ok.map(item => item.id)]);
      const byId = new Map(stored.rows.map(row => [row.id, row.doc]));

      job.checked += ok.length;
      job.failed += items.filter(item => item.error).length;

      for (const item of ok) {
        const current = byId.get(item.id);

        if (current && !compare.differingFields(current, item.doc, slack).length) {
          continue;
        }

        if (happened(job, await writer.putFromSource(index, item.id, item.doc, readAt))) {
          job[current ? 'rewritten' : 'added']++;
          example(job, `${current ? 'rewrote' : 'added'} ${index} ${item.id}`);
        }
      }

      after = nextCursor(index, after, page, log);
    } while (after !== null);
  }

  /**
   * Deletes an index's documents whose source is gone, one slice per run.
   *
   * @param {Object} client - pg client
   * @param {string} index - logical index
   * @param {Object} job - the run so far
   * @returns {Promise} resolves when done
   */
  async function sweep(client, index, job) {
    const source = catalog.source(index);
    const table = catalog.tableOf(index);
    let seen = 0;

    while (seen < SWEEP_SLICE) {
      const cursor = cursors.get(index) || '';
      const readAt = await readTime(client);
      const rows = (await client.query(`SELECT ${sweepColumns(source.sweepFields)} FROM ${table} WHERE id > $1 ORDER BY id LIMIT $2`,
        [cursor, SWEEP_BATCH])).rows;

      if (!rows.length) {
        cursors.set(index, '');
        break;
      }

      cursors.set(index, rows[rows.length - 1].id);
      seen += rows.length;

      for (const id of await source.gone({ client, rows }) || []) {
        if (happened(job, await writer.deleteFromSource(index, id, readAt))) {
          job.deleted++;
          example(job, `deleted ${index} ${id}`);
        }
      }
    }

    job.swept += seen;
  }

  /**
   * One repair run over every index with a source, if this process wins the lock.
   *
   * @param {Object} [options] - the window, and a connection for tests
   * @param {number} [options.lookbackHours] - window for rebuilding recent changes
   * @param {Function} [options.connect] - returns a connected client
   * @returns {Promise<Object>} the run: counts and examples, or `{ skipped }`
   */
  async function runOnce({ lookbackHours = 3, connect = () => pool.connectClient('repair', JOB_TIMEOUT_MS) } = {}) {
    const job = { startedAt: new Date().toISOString(), checked: 0, added: 0, rewritten: 0, deleted: 0, swept: 0, newer: 0, failed: 0,
      termCounts: 0, examples: [] };

    await migrations.ensureSchema();

    const client = await connect();

    try {
      const { rows } = await client.query('SELECT pg_try_advisory_lock($1::bigint) AS locked', [LOCK_KEY]);

      if (!rows[0].locked) {
        return { skipped: 'another process is repairing' };
      }

      try {
        for (const index of catalog.names().filter(name => catalog.source(name))) {
          const source = catalog.source(index);

          if (source.documents) {
            await repairRecent(client, index, lookbackHours, job);
          }
          if (source.gone) {
            await sweep(client, index, job);
          }
        }
        // more_like_this weighs terms by how many documents hold them.
        job.termCounts = await lists.refreshCounts(client, catalog);
      } finally {
        await client.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK_KEY]).catch(() => {});
      }
    } finally {
      await client.end().catch(() => {});
    }

    job.finishedAt = new Date().toISOString();
    lastRun = job;
    log(job.added || job.rewritten || job.deleted ? 'warn' : 'info', `[SEARCH][READ_MODEL][RECONCILE] checked=${job.checked} `
      + `added=${job.added} rewritten=${job.rewritten} deleted=${job.deleted} swept=${job.swept} newer=${job.newer} failed=${job.failed} termCounts=${job.termCounts}`,
    { examples: stringify(job.examples) });

    return job;
  }

  /**
   * Starts the hourly timer. Each tick does nothing unless the `reconcile` switch is on and a database is configured.
   */
  function start() {
    if (timer) {
      return;
    }

    /**
     * Schedules the next tick with jitter, so processes do not all wake at once.
     */
    function schedule() {
      timer = setTimeout(tick, INTERVAL_MS + Math.floor(Math.random() * JITTER_MS));
      if (timer.unref) {
        timer.unref();
      }
    }

    /**
     * One tick.
     */
    function tick() {
      settings.get()
        .then(current => current.reconcile && pool.configured() ? runOnce() : null)
        .catch(err => log('error', '[SEARCH][READ_MODEL][RECONCILE] failed', { error: err.message }))
        .finally(schedule);
    }

    schedule();
  }

  /**
   * Stops the timer, for shutdown and tests.
   */
  function stop() {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  }

  return { runOnce, start, stop, lastRun: () => lastRun, resetCursors: () => cursors.clear() };
}

module.exports.create = create;
module.exports.sweepColumns = sweepColumns;
module.exports.LOCK_KEY = LOCK_KEY;
