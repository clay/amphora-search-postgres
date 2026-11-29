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
  const stats = { put: 0, update: 0, delete: 0, skipped: 0, failed: 0, severalDates: 0 };
  const warned = new Set();

  /**
   * Counts a document whose date field keeps one date but holds several, and says once per field how to fix it.
   *
   * @param {string} index - logical index
   * @param {Object} doc - the document
   */
  function noteExtraDates(index, doc) {
    values.extraDates(catalog.derivedFields(index), doc).forEach(field => {
      stats.severalDates++;
      if (!warned.has(`${index} ${field}`)) {
        warned.add(`${index} ${field}`);
        log('warn', `[SEARCH][READ_MODEL][DATES] index=${index} field=${field} holds several dates; queries read the first. `
          + 'List it in the index\'s multiValuedDates so they read every date');
      }
    });
  }

  /**
   * Upserts a whole document.
   *
   * @param {Object} client - a pg client or pool
   * @param {Object} row - `{ table, index, id, doc }`: the table, the logical index (for norm), id and document
   * @returns {Promise} resolves once written
   */
  function upsert(client, { table, index, id, doc }) {
    noteExtraDates(index, doc);

    return client.query(
      `INSERT INTO ${table} (id, doc, norm, written_at) VALUES ($1, $2, $3, now())
       ON CONFLICT (id) DO UPDATE SET doc = EXCLUDED.doc, norm = EXCLUDED.norm, written_at = now()`,
      [id, JSON.stringify(doc), JSON.stringify(values.computeNorm(catalog.derivedFields(index), doc))]
    );
  }

  /**
   * Applies one operation, inside the caller's transaction for updates.
   *
   * @param {Object} client - a pg client
   * @param {Object} op - `{ action: 'put'|'update'|'delete', index, id, doc, upsert }`
   * @returns {Promise<boolean>} false when the index is not copied
   */
  async function applyOne(client, op) {
    const table = catalog.tableOf(op.index);
    const index = catalog.logicalIndex(op.index);

    if (!table || !op.id) {
      stats.skipped++;

      return false;
    }

    if (op.action === 'delete') {
      await client.query(`DELETE FROM ${table} WHERE id = $1`, [op.id]);
    } else if (op.action === 'update') {
      const { rows } = await client.query(`SELECT doc FROM ${table} WHERE id = $1 FOR UPDATE`, [op.id]);

      if (rows.length) {
        await upsert(client, { table, index, id: op.id, doc: deepMerge(rows[0].doc, op.doc) });
      } else if (op.upsert) {
        await upsert(client, { table, index, id: op.id, doc: op.doc });
      }
    } else {
      await upsert(client, { table, index, id: op.id, doc: op.doc });
    }

    stats[op.action in stats ? op.action : 'put']++;

    return true;
  }

  /**
   * Applies operations in one transaction, re-creating the schema once if it has gone missing.
   *
   * @param {Object[]} ops - from the helpers below
   * @param {boolean} [retried] - set on the second attempt
   * @returns {Promise<boolean>} true once stored; false when the write failed or touched no copied index. Never
   *   rejects
   */
  async function apply(ops, retried = false) {
    const relevant = ops.filter(op => catalog.tableOf(op.index) && op.id);

    stats.skipped += ops.length - relevant.length;

    if (!relevant.length) {
      return false;
    }

    let client;

    try {
      await migrations.ensureSchema();
      client = await pool.writePool().connect();
      await client.query('BEGIN');
      for (const op of relevant) {
        await applyOne(client, op);
      }
      await client.query('COMMIT');

      return true;
    } catch (err) {
      if (client) {
        await client.query('ROLLBACK').catch(() => {});
      }

      if (!retried && migrations.isMissingSchema(err)) {
        if (client) {
          client.release();
          client = null;
        }

        return apply(ops, true);
      }

      stats.failed += relevant.length;
      log('error', `[SEARCH][READ_MODEL][WRITE_ERROR] index=${relevant[0].index} id=${relevant[0].id} ops=${relevant.length}`, {
        error: err.message,
        code: err.code
      });

      return false;
    } finally {
      if (client) {
        client.release();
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

  return { put, update, del, bulk, apply, applyOne, upsert, stats };
}

module.exports.deepMerge = deepMerge;
module.exports.opsFromBulk = opsFromBulk;
module.exports.create = create;
