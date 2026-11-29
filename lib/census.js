'use strict';

/**
 * The query census: for a sampled share of queries, log the query's shape (its structure with every value replaced
 * by a type), which code built it, and whether the translator can run it. Counting the logged shapes by caller over
 * a week shows what moving reads to Postgres covers; the in-process registry answers the same question for one
 * process through the admin route.
 */

const crypto = require('crypto');
const stringify = require('json-stable-stringify');

const MAX_SHAPES = 500;
const EXAMPLE_CHARS = 2000;

/**
 * Replaces values by their type, collapsing arrays of same-shaped items.
 *
 * @param {*} value - any JSON value
 * @returns {*} its shape
 */
function shapeOf(value) {
  if (Array.isArray(value)) {
    const items = value.map(shapeOf);
    const unique = Array.from(new Map(items.map(item => [stringify(item), item])).values());

    return unique.length ? unique : [];
  }

  if (value && typeof value === 'object') {
    const shape = {};

    Object.keys(value).forEach(key => {
      shape[key] = shapeOf(value[key]);
    });

    return shape;
  }

  if (value === null) {
    return null;
  }

  return `<${typeof value}>`;
}

/**
 * Hashes a shape into a short stable id.
 *
 * @param {Object} shape - `{ op, index, body }`
 * @returns {string} twelve hex characters
 */
function shapeId(shape) {
  return crypto.createHash('sha1').update(stringify(shape)).digest('hex').slice(0, 12);
}

/**
 * A new registry entry, with one concrete example (kept in the process, never logged).
 *
 * @param {Object} seen - `{ id, op, index, body, check, query }`
 * @returns {Object} the entry
 */
function newEntry({ id, op, index, body, check, query }) {
  const example = op === 'mget' ? { index, ids: (query.ids || []).slice(0, 3), fields: query.fields } : query.body;

  return {
    id,
    op,
    index,
    shape: body,
    supported: check.supported,
    reason: check.reason,
    count: 0,
    callers: {},
    firstSeen: new Date().toISOString(),
    example: JSON.stringify(example).slice(0, EXAMPLE_CHARS)
  };
}

/**
 * Builds a census for a site's indices.
 *
 * @param {Object} deps - what the census reads
 * @param {Object} deps.catalog - the site's indices
 * @param {Object} deps.translator - from translator.create
 * @param {Function} deps.log - `(level, message, data)`
 * @returns {Object} `{ record, shapes, reset }`
 */
function create({ catalog, translator, log }) {
  const registry = new Map();

  /**
   * Whether Postgres can answer a request.
   *
   * @param {string} op - `search`, `count` or `mget`
   * @param {Object} query - the request
   * @param {string} index - logical index
   * @returns {Object} `{ supported, reason }`
   */
  function support(op, query, index) {
    if (op !== 'mget') {
      return translator.check(query, op);
    }

    return catalog.tableOf(index) ? { supported: true, reason: null } : { supported: false, reason: 'index not copied' };
  }

  /**
   * Records one query, if it falls in the sample.
   *
   * @param {Object} entry - the query and who made it
   * @param {string} entry.op - `search`, `count` or `mget`
   * @param {Object} entry.query - the request (for mget: `{ index, ids, fields }`)
   * @param {string} entry.caller - from caller.js
   * @param {number} rate - the census share, 0 to 1
   * @param {Function} [random] - for tests
   * @returns {Object|null} the registry entry, or null when not sampled
   */
  function record({ op, query, caller }, rate, random = Math.random) {
    if (!(rate > 0) || random() >= rate) {
      return null;
    }

    const index = catalog.logicalIndex(String(query.index || ''));
    const body = op === 'mget' ? { ids: '<array>', _source: shapeOf(query.fields || null) } : shapeOf(query.body || {});
    const id = shapeId({ op, index, body });
    const known = registry.get(id);

    if (!known && registry.size >= MAX_SHAPES) {
      return null;
    }

    const check = support(op, query, index);
    const entry = known || newEntry({ id, op, index, body, check, query });

    entry.count++;
    entry.callers[caller] = (entry.callers[caller] || 0) + 1;
    registry.set(id, entry);

    log('info', `[SEARCH][CENSUS] shape=${id} op=${op} index=${index} caller=${caller} supported=${check.supported}`
      + `${check.reason ? ` reason=${check.reason}` : ''}`, known ? {} : { shape: JSON.stringify(body).slice(0, EXAMPLE_CHARS) });

    return entry;
  }

  /**
   * The shapes this process has seen, busiest first.
   *
   * @returns {Object[]} registry entries
   */
  function shapes() {
    return Array.from(registry.values()).sort((a, b) => b.count - a.count);
  }

  return { record, shapes, reset: () => registry.clear() };
}

module.exports.shapeOf = shapeOf;
module.exports.shapeId = shapeId;
module.exports.create = create;
