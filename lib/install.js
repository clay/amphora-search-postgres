'use strict';

/**
 * Copies every Elasticsearch write into Postgres, at the one place they all pass: amphora-search's `elastic`
 * service. A site's search handlers and amphora-search's own lists all call `elastic.put/update/batch/del` on that
 * shared object, so wrapping its four methods once covers every writer with no handler changes. When the write
 * switch is off the wrappers return the original call's own promise, untouched.
 *
 * With the switch on, the copy runs after the Elasticsearch write settles, whether it succeeded or not (Postgres
 * should not inherit Elasticsearch's failures), and the caller still gets Elasticsearch's result or error. The copy
 * never rejects (writer.js). Copies of one document land in the order its writes were called: Elasticsearch can apply
 * two writes in that order yet answer the later one first, and copying each as its answer came would leave the older
 * document in Postgres. amphora-search's `put` and `batch` drop Elasticsearch's answer, versions and all, so the order
 * of the calls is what the copy has. Writes from two processes at the same moment can still land in either order;
 * the next write to the document, or a repair, sets it right.
 *
 * This is the hook to move into amphora-search itself (a supported copy hook) once it has a Postgres backend.
 */

const { opsFromBulk } = require('./writer');

const INSTALLED = Symbol('amphoraSearchPostgresCopy');

/**
 * Snapshots a value as JSON, so a caller mutating it after the call cannot change the copy.
 *
 * @param {*} value - a document or bulk body
 * @returns {*} a deep copy
 */
function snapshot(value) {
  return value === undefined ? value : JSON.parse(JSON.stringify(value));
}

/**
 * Runs the copy once the original promise settles, then settles the same way the original did.
 *
 * @param {Promise} result - the original call's promise
 * @param {Function} copy - `() => Promise`, never rejects
 * @returns {Promise} the original result or error
 */
function after(result, copy) {
  return result.then(
    value => copy().then(() => value),
    err => copy().then(() => {
      throw err;
    })
  );
}

/**
 * Wraps amphora-search's elastic service. Idempotent.
 *
 * @param {Object} elastic - `require('amphora-search').elastic`
 * @param {Object} deps - `{ settings, writer, catalog }`: the switches, the engine's writer, and the site's indices,
 *   which tell an alias and the index it names apart from other indices
 * @returns {Object} the same object
 */
function install(elastic, { settings, writer, catalog }) {
  if (!elastic || elastic[INSTALLED]) {
    return elastic;
  }

  const original = { put: elastic.put, update: elastic.update, batch: elastic.batch, del: elastic.del };
  // The latest copy of each document: a write's copy waits for those of the writes to its documents called before it.
  const latest = new Map();

  /**
   * A document's key: the table it is copied to, so an alias and the index it names share one, and its id.
   *
   * @param {string} index - index or alias
   * @param {string} id - document id
   * @returns {string} the key
   */
  function key(index, id) {
    return `${catalog && catalog.tableOf(index) || index} ${id}`;
  }

  /**
   * Copies a write once it settles and once the copies of every earlier write to the same documents have run, so a
   * document's copies land in the order its writes were called, whichever answer Elasticsearch sends first. Then
   * settles the way the write did.
   *
   * @param {string[]} keys - the documents the write touches
   * @param {Promise} result - the write's promise
   * @param {Function} copy - `() => Promise`, never rejects
   * @returns {Promise} the write's result or error
   */
  function inOrder(keys, result, copy) {
    const earlier = keys.map(item => latest.get(item)).filter(Boolean);
    const copied = Promise.all(earlier.concat(result.then(() => null, () => null))).then(copy);

    keys.forEach(item => latest.set(item, copied));
    copied.then(() => keys.forEach(item => {
      if (latest.get(item) === copied) {
        latest.delete(item);
      }
    }));

    return after(result, () => copied);
  }

  elastic.put = function (index, ref, source) {
    const result = original.put.apply(this, arguments);

    if (!settings.current().write) {
      return result;
    }

    const doc = snapshot(source);

    return inOrder([key(index, ref)], result, () => writer.put(index, ref, doc));
  };

  // (index, id, data, refresh, upsert), as amphora-search's update takes them.
  elastic.update = function (...args) {
    const [index, id, data, , upsert] = args;
    const result = original.update.apply(this, args);

    if (!settings.current().write || !data) {
      return result;
    }

    const doc = snapshot(data);

    return inOrder([key(index, id)], result, () => writer.update(index, id, doc, upsert));
  };

  elastic.batch = function (ops) {
    const result = original.batch.apply(this, arguments);

    if (!settings.current().write) {
      return result;
    }

    const body = snapshot(ops);
    const keys = new Set(opsFromBulk(body).filter(op => op.id).map(op => key(op.index, op.id)));

    return inOrder([...keys], result, () => writer.bulk(body));
  };

  elastic.del = function (index, ref) {
    const result = original.del.apply(this, arguments);

    if (!settings.current().write) {
      return result;
    }

    return inOrder([key(index, ref)], result, () => writer.del(index, ref));
  };

  elastic[INSTALLED] = original;

  return elastic;
}

/**
 * Puts the original methods back (tests only).
 *
 * @param {Object} elastic - a wrapped elastic service
 */
function uninstall(elastic) {
  const original = elastic && elastic[INSTALLED];

  if (original) {
    Object.assign(elastic, original);
    delete elastic[INSTALLED];
  }
}

module.exports.install = install;
module.exports.uninstall = uninstall;
module.exports.after = after;
