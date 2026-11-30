'use strict';

/**
 * Writes Postgres's copy of an Elasticsearch document: the same `_id` and `_source` Elasticsearch ends up with, plus
 * `norm` (values.computeNorm). Partial updates are merged the way Elasticsearch merges a `doc`: objects
 * recursively, everything else replaced. Indices the site does not copy are skipped.
 *
 * Never throws: a failed copy is logged and counted, and repairs fix it. Each write resolves to whether it was
 * stored, so backfills and repairs can count what failed.
 */

const values = require('./values');

// Postgres aborts one of two transactions that wait on each other (deadlock_detected), or a serializable one that
// conflicts with another (serialization_failure); run again, it goes through.
const CONFLICTS = ['40P01', '40001'];
const CONFLICT_RETRIES = 2;

/**
 * Merges a partial document into a document the way Elasticsearch's update API does.
 *
 * @param {*} target - the stored document
 * @param {*} patch - the partial document
 * @returns {*} the merged value
 */
function deepMerge(target, patch) {
  if (!isPlainObject(target) || !isPlainObject(patch)) {
    return patch;
  }

  const merged = Object.assign({}, target);

  Object.keys(patch).forEach(key => {
    merged[key] = key in target ? deepMerge(target[key], patch[key]) : patch[key];
  });

  return merged;
}

/**
 * Whether a value is a plain JSON object.
 *
 * @param {*} value - any value
 * @returns {boolean} true for an object that is not an array or null
 */
function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Turns an Elasticsearch bulk body into operations: action lines (`index`, `create`, `update`, `delete`), each but
 * `delete` followed by its body.
 *
 * @param {Array} body - the bulk body amphora-search's convertRedisBatchtoElasticBatch builds
 * @returns {Object[]} operations
 */
function opsFromBulk(body) {
  const ops = [];

  for (let at = 0; at < (body || []).length; at++) {
    const line = body[at] || {};
    const action = ['index', 'create', 'update', 'delete'].find(name => line[name]);

    if (!action) {
      continue;
    }

    const meta = line[action];

    if (action === 'delete') {
      ops.push({ action: 'delete', index: meta._index, id: meta._id });
      continue;
    }

    const source = body[++at] || {};

    if (action === 'update') {
      ops.push({ action: 'update', index: meta._index, id: meta._id, doc: source.doc, upsert: Boolean(source.doc_as_upsert) });
    } else {
      ops.push({ action: 'put', index: meta._index, id: meta._id, doc: source });
    }
  }

  return ops;
}

/**
 * Builds the writer for one engine.
 *
 * @param {Object} deps - what the writer needs
 * @param {Object} deps.catalog - the site's indices
 * @param {Object} deps.pool - from pool.create
 * @param {Object} deps.migrations - from migrate.create
 * @param {Function} deps.log - `(level, message, data)`
 * @returns {Object} `{ put, update, del, bulk, apply, applyOne, upsert, stats }`
 */
function create({ catalog, pool, migrations, log }) {
  const stats = { put: 0, update: 0, delete: 0, skipped: 0, failed: 0, newer: 0, severalDates: 0 };
  const warned = new Set();

  /**
   * Counts a document whose date field keeps one date but holds several, and says once per field how to fix it.
   *
   * @param {string} index - logical index
   * @param {Object} doc - the document
   * @param {Object} tally - the counts to add to
   */
  function noteExtraDates(index, doc, tally) {
    values.extraDates(catalog.derivedFields(index), doc).forEach(field => {
      tally.severalDates++;
      if (!warned.has(`${index} ${field}`)) {
        warned.add(`${index} ${field}`);
        log('warn', `[SEARCH][READ_MODEL][DATES] index=${index} field=${field} holds several dates; queries read the first. `
          + 'List it in the index\'s multiValuedDates so they read every date');
      }
    });
  }

  /**
   * Upserts a whole document. With `readAt`, a backfill's or repair's write, it leaves a copy written since then and a
   * document deleted since then alone: either is newer than what the job read from its source.
   *
   * @param {Object} client - a pg client or pool
   * @param {Object} row - `{ table, index, id, doc, readAt }`: the table, the logical index (for norm), id, document,
   *   and the database time before a job read its source
   * @param {Object} [tally] - the counts to add to; the writer's stats by default
   * @returns {Promise<Object>} the result; `rowCount` 0 when a newer copy or delete stayed
   */
  function upsert(client, { table, index, id, doc, readAt }, tally = stats) {
    const params = [id, JSON.stringify(doc), JSON.stringify(values.computeNorm(catalog.derivedFields(index), doc))];

    noteExtraDates(index, doc, tally);

    // written_at is the statement's time, not its transaction's: a copy in a long transaction counts as written when
    // it was, which is what a job's read time is compared with.
    if (!readAt) {
      return client.query(
        `INSERT INTO ${table} (id, doc, norm, written_at) VALUES ($1, $2, $3, clock_timestamp())
         ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc, norm = EXCLUDED.norm, written_at = clock_timestamp()`,
        params
      );
    }

    return client.query(
      `INSERT INTO ${table} AS t (id, doc, norm, written_at)
       SELECT $1::text, $2::jsonb, $3::jsonb, clock_timestamp()
       WHERE NOT EXISTS (SELECT 1 FROM search.deletions AS g
         WHERE g.table_name = $5::text AND g.id = $1::text AND g.deleted_at >= $4::timestamptz)
       ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc, norm = EXCLUDED.norm, written_at = clock_timestamp()
       WHERE t.written_at < $4::timestamptz`,
      params.concat(readAt, table)
    );
  }

  /**
   * Deletes a document and remembers when for a day, so a backfill or repair that read it earlier cannot bring it
   * back. With `readAt`, a repair's delete, it leaves a copy written since then alone.
   *
   * @param {Object} client - a pg client
   * @param {string} table - the index's table
   * @param {Object} op - `{ id, readAt }`
   * @returns {Promise<boolean>} false when a newer copy stayed
   */
  async function remove(client, table, op) {
    const { rowCount } = op.readAt
      ? await client.query(`DELETE FROM ${table} WHERE id = $1 AND written_at < $2::timestamptz`, [op.id, op.readAt])
      : await client.query(`DELETE FROM ${table} WHERE id = $1`, [op.id]);

    if (op.readAt && !rowCount) {
      return false;
    }

    await client.query(`INSERT INTO search.deletions (table_name, id, deleted_at) VALUES ($1, $2, clock_timestamp())
      ON CONFLICT (table_name, id) DO UPDATE SET deleted_at = clock_timestamp()`, [table, op.id]);
    await client.query('DELETE FROM search.deletions WHERE table_name = $1 AND deleted_at < now() - interval \'1 day\'', [table]);

    return true;
  }

  /**
   * Applies one operation, inside the caller's transaction for updates.
   *
   * @param {Object} client - a pg client
   * @param {Object} op - `{ action: 'put'|'update'|'delete', index, id, doc, upsert }`
   * @param {Object} [tally] - the counts to add to; the writer's stats by default
   * @returns {Promise<boolean>} false when the index is not copied
   */
  async function applyOne(client, op, tally = stats) {
    const table = catalog.tableOf(op.index);
    const index = catalog.logicalIndex(op.index);

    if (!table || !op.id) {
      tally.skipped++;

      return false;
    }

    if (op.action === 'delete') {
      op.newer = !await remove(client, table, op);
    } else if (op.action === 'update') {
      const { rows } = await client.query(`SELECT doc FROM ${table} WHERE id = $1 FOR UPDATE`, [op.id]);

      if (rows.length) {
        await upsert(client, { table, index, id: op.id, doc: deepMerge(rows[0].doc, op.doc) }, tally);
      } else if (op.upsert) {
        await upsert(client, { table, index, id: op.id, doc: op.doc }, tally);
      }
    } else {
      const { rowCount } = await upsert(client, { table, index, id: op.id, doc: op.doc, readAt: op.readAt }, tally);

      op.newer = Boolean(op.readAt) && !rowCount;
    }

    if (op.newer) {
      tally.newer++;
    } else {
      tally[['update', 'delete'].includes(op.action) ? op.action : 'put']++;
    }

    return true;
  }

  /**
   * Runs operations in one transaction on a connection of its own, rolling back on any error.
   *
   * @param {Object[]} relevant - operations on copied indices, in document order
   * @param {Object} tally - the counts to add to, kept apart until the transaction commits
   * @returns {Promise} resolves once committed; rejects with the database's error
   */
  async function transact(relevant, tally) {
    const client = await pool.writePool().connect();

    try {
      await client.query('BEGIN');
      // Every document this transaction writes is locked first, in document order, so no other write to it runs in
      // between: a partial update merges onto what another write stored, even one creating the document, and a backfill's
      // check for a delete since its read runs after a delete in flight has committed. Taken in the same order
      // everywhere, they never deadlock two transactions: one waits for the other.
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM unnest($1::text[]) AS k',
        [[...new Set(relevant.map(op => `${catalog.tableOf(op.index)} ${op.id}`))]]);
      for (const op of relevant) {
        await applyOne(client, op, tally);
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  }

  /**
   * Applies operations in one transaction: again once after re-creating the schema if it has gone missing, and up to
   * twice more when Postgres aborts it for a deadlock or a serialization conflict, as it can when another transaction
   * lists the same new terms in another order (lists.js). Only a committed transaction's writes are counted.
   *
   * @param {Object[]} ops - from the helpers below
   * @returns {Promise<boolean>} true once stored; false when the write failed or touched no copied index. Never
   *   rejects
   */
  async function apply(ops) {
    // In document order, a document's own operations kept in theirs: every transaction then takes its documents' locks
    // in the same order, so two never deadlock over them.
    const relevant = ops.filter(op => catalog.tableOf(op.index) && op.id)
      .map((op, at) => ({ op, at, key: `${catalog.tableOf(op.index)} ${op.id}` }))
      .sort((a, b) => (a.key < b.key ? -1 : Number(a.key > b.key)) || a.at - b.at)
      .map(({ op }) => op);

    stats.skipped += ops.length - relevant.length;

    if (!relevant.length) {
      return false;
    }

    const where = `index=${relevant[0].index} id=${relevant[0].id} ops=${relevant.length}`;
    let recreated = false;
    let conflicts = 0;

    for (;;) {
      const tally = { put: 0, update: 0, delete: 0, skipped: 0, newer: 0, severalDates: 0 };

      try {
        await migrations.ensureSchema();
        await transact(relevant, tally);
        Object.keys(tally).forEach(key => {
          stats[key] += tally[key];
        });

        return true;
      } catch (err) {
        if (!recreated && migrations.isMissingSchema(err)) {
          recreated = true;
        } else if (CONFLICTS.includes(err.code) && conflicts < CONFLICT_RETRIES) {
          conflicts++;
          log('warn', `[SEARCH][READ_MODEL][WRITE_RETRY] ${where} code=${err.code}`);
        } else {
          stats.failed += relevant.length;
          log('error', `[SEARCH][READ_MODEL][WRITE_ERROR] ${where}`, { error: err.message, code: err.code });

          return false;
        }
      }
    }
  }

  /**
   * Copies `elastic.put(index, id, body)`.
   *
   * @param {string} index - index or alias
   * @param {string} id - document id
   * @param {Object} doc - the document
   * @returns {Promise<boolean>} whether it was stored; never rejects
   */
  function put(index, id, doc) {
    return apply([{ action: 'put', index, id, doc }]);
  }

  /**
   * Copies `elastic.update(index, id, doc, refresh, upsert)`.
   *
   * @param {string} index - index or alias
   * @param {string} id - document id
   * @param {Object} doc - the partial document
   * @param {boolean} upsertMissing - create the document when missing (`doc_as_upsert`)
   * @returns {Promise<boolean>} whether it was stored; never rejects
   */
  function update(index, id, doc, upsertMissing) {
    return apply([{ action: 'update', index, id, doc, upsert: Boolean(upsertMissing) }]);
  }

  /**
   * Copies `elastic.del(index, id)`.
   *
   * @param {string} index - index or alias
   * @param {string} id - document id
   * @returns {Promise<boolean>} whether it was stored; never rejects
   */
  function del(index, id) {
    return apply([{ action: 'delete', index, id }]);
  }

  /**
   * Copies `elastic.batch(body)`.
   *
   * @param {Array} body - an Elasticsearch bulk body
   * @returns {Promise<boolean>} whether it was stored; never rejects
   */
  function bulk(body) {
    return apply(opsFromBulk(body));
  }

  /**
   * Writes a document a backfill or repair built from its source, unless a live write or delete reached it after
   * `readAt`, the database time before the job read the source: that copy is newer than the job's.
   *
   * @param {string} index - logical index
   * @param {string} id - document id
   * @param {Object} doc - the document
   * @param {string} readAt - from readTime()
   * @returns {Promise<string>} `written`, `newer` when a newer copy or delete stays, or `failed`
   */
  async function putFromSource(index, id, doc, readAt) {
    const op = { action: 'put', index, id, doc, readAt };

    if (!await apply([op])) {
      return 'failed';
    }

    return op.newer ? 'newer' : 'written';
  }

  /**
   * Deletes a document whose source a repair found gone, unless a live write reached it after `readAt`, the database
   * time before the repair looked.
   *
   * @param {string} index - logical index
   * @param {string} id - document id
   * @param {string} readAt - from readTime()
   * @returns {Promise<string>} `deleted`, `newer` when a newer copy stays, or `failed`
   */
  async function deleteFromSource(index, id, readAt) {
    const op = { action: 'delete', index, id, readAt };

    if (!await apply([op])) {
      return 'failed';
    }

    return op.newer ? 'newer' : 'deleted';
  }

  /**
   * Writes a page of documents a backfill copied, in one transaction, each unless a live write or delete reached it
   * after `readAt`.
   *
   * @param {string} index - logical index
   * @param {Object[]} docs - `{ id, doc }`
   * @param {string} readAt - from readTime(), before the page was read
   * @returns {Promise<Object>} `{ written, newer, failed }`
   */
  async function putAllFromSource(index, docs, readAt) {
    const ops = docs.map(({ id, doc }) => ({ action: 'put', index, id, doc, readAt }));

    if (!await apply(ops)) {
      return { written: 0, newer: 0, failed: ops.length };
    }

    const newer = ops.filter(op => op.newer).length;

    return { written: ops.length - newer, newer, failed: 0 };
  }

  /**
   * Removes an index's documents no write reached since `since`, remembering the deletes: after a full copy, the ones
   * its source doesn't have.
   *
   * @param {string} index - logical index
   * @param {string} since - from readTime(), before the copy began
   * @returns {Promise<number>} how many were removed
   */
  async function removeUnwrittenSince(index, since) {
    const table = catalog.tableOf(index);
    const { rowCount } = await pool.writePool().query(`WITH gone AS (DELETE FROM ${table} WHERE written_at < $1::timestamptz RETURNING id)
      INSERT INTO search.deletions (table_name, id, deleted_at) SELECT $2, id, clock_timestamp() FROM gone
      ON CONFLICT (table_name, id) DO UPDATE SET deleted_at = clock_timestamp()`, [since, table]);

    stats.delete += rowCount || 0;

    return rowCount || 0;
  }

  return { put, update, del, bulk, apply, applyOne, upsert, putFromSource, deleteFromSource, putAllFromSource, removeUnwrittenSince, stats };
}

/**
 * The database's time, as text so no precision is lost, for a backfill or repair to note before it reads its source.
 *
 * @param {Object} client - a pg client
 * @returns {Promise<string>} a timestamptz
 */
async function readTime(client) {
  return (await client.query('SELECT clock_timestamp()::text AS now')).rows[0].now;
}

module.exports.deepMerge = deepMerge;
module.exports.readTime = readTime;
module.exports.opsFromBulk = opsFromBulk;
module.exports.create = create;
