'use strict';

/**
 * Copies every Elasticsearch write into Postgres, at the one place they all pass: amphora-search's `elastic`
 * service. A site's search handlers and amphora-search's own lists all call `elastic.put/update/batch/del` on that
 * shared object, so wrapping its four methods once covers every writer with no handler changes. When the write
 * switch is off the wrappers return the original call's own promise, untouched.
 *
 * With the switch on, the copy runs after the Elasticsearch write settles, whether it succeeded or not (Postgres
 * should not inherit Elasticsearch's failures), and the caller still gets Elasticsearch's result or error. The copy
 * never rejects (writer.js); when a site runs one page's handlers one after another, copies of that page land in
 * order.
 *
 * This is the hook to move into amphora-search itself (a supported copy hook) once it has a Postgres backend.
 */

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
 * @param {Object} deps - `{ settings, writer }`: the switches and the engine's writer
 * @returns {Object} the same object
 */
function install(elastic, { settings, writer }) {
  if (!elastic || elastic[INSTALLED]) {
    return elastic;
  }

  const original = { put: elastic.put, update: elastic.update, batch: elastic.batch, del: elastic.del };

  elastic.put = function (index, ref, source) {
    const result = original.put.apply(this, arguments);

    if (!settings.current().write) {
      return result;
    }

    const doc = snapshot(source);

    return after(result, () => writer.put(index, ref, doc));
  };

  // (index, id, data, refresh, upsert), as amphora-search's update takes them.
  elastic.update = function (...args) {
    const [index, id, data, , upsert] = args;
    const result = original.update.apply(this, args);

    if (!settings.current().write || !data) {
      return result;
    }

    const doc = snapshot(data);

    return after(result, () => writer.update(index, id, doc, upsert));
  };

  elastic.batch = function (ops) {
    const result = original.batch.apply(this, arguments);

    if (!settings.current().write) {
      return result;
    }

    const body = snapshot(ops);

    return after(result, () => writer.bulk(body));
  };

  elastic.del = function (index, ref) {
    const result = original.del.apply(this, arguments);

    if (!settings.current().write) {
      return result;
    }

    return after(result, () => writer.del(index, ref));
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
