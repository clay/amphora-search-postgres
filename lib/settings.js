'use strict';

/**
 * The engine's switches. Everything is off until the site's settings source turns it on; where the value comes
 * from (an environment variable, a feature-flag service, Redis) is the site's choice.
 *
 * Shape (every key optional):
 *   {
 *     "census": 0.01,               share of queries whose shape is logged
 *     "write": true,                copy every Elasticsearch write into Postgres (creates the tables)
 *     "reconcile": true,            hourly repairs of the copy, and the admin backfill
 *     "read": { "default": "es", "indices": { "authors": "shadow" }, "callers": { "article-list": "pg" } },
 *     "shadowSample": 0.05,         share of shadow-routed queries that also run on Postgres
 *     "readTimeoutMs": 1000,        statement timeout for reads
 *     "compareIgnoreFields": []     top-level `_source` fields comparisons set aside (test environments only)
 *   }
 *
 * Callers win over indices, indices over the default. Anything missing, malformed or unreadable is off; keys the
 * engine does not know are left for the site.
 */

const REFRESH_MS = 30000;
const MODES = ['es', 'shadow', 'pg'];
const DEFAULT_SHADOW_SAMPLE = 0.05;
const DEFAULT_READ_TIMEOUT_MS = 1000;
const MAX_READ_TIMEOUT_MS = 10000;

/**
 * Builds the all-off settings.
 *
 * @param {number} readTimeoutMs - the read timeout when the switch names none
 * @returns {Object} frozen settings
 */
function off(readTimeoutMs) {
  return Object.freeze({
    census: 0,
    write: false,
    reconcile: false,
    read: Object.freeze({ default: 'es', indices: Object.freeze({}), callers: Object.freeze({}) }),
    shadowSample: 0,
    readTimeoutMs,
    compareIgnoreFields: Object.freeze([])
  });
}

const OFF = off(DEFAULT_READ_TIMEOUT_MS);

/**
 * Clamps a share to 0..1, reading anything else as 0.
 *
 * @param {*} value - the configured share
 * @returns {number} a number from 0 to 1
 */
function share(value) {
  const number = Number(value);

  return Number.isFinite(number) ? Math.min(Math.max(number, 0), 1) : 0;
}

/**
 * Keeps only valid `name -> mode` pairs.
 *
 * @param {*} value - the configured map
 * @returns {Object} a frozen map of names to 'es', 'shadow' or 'pg'
 */
function modeMap(value) {
  const map = {};

  if (value && typeof value === 'object' && !Array.isArray(value)) {
    Object.keys(value).forEach(name => {
      if (MODES.includes(value[name])) {
        map[name] = value[name];
      }
    });
  }

  return Object.freeze(map);
}

/**
 * Turns a raw switch value into settings, treating anything unexpected as off.
 *
 * @param {*} value - the value the site's source gave
 * @param {Object} [defaults] - `{ readTimeoutMs }` when the value names none
 * @returns {Object} frozen settings
 */
function normalize(value, { readTimeoutMs = DEFAULT_READ_TIMEOUT_MS } = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return readTimeoutMs === DEFAULT_READ_TIMEOUT_MS ? OFF : off(readTimeoutMs);
  }

  const read = value.read && typeof value.read === 'object' ? value.read : {};
  const timeout = Number(value.readTimeoutMs);

  return Object.freeze({
    census: share(value.census),
    write: value.write === true,
    reconcile: value.reconcile === true,
    read: Object.freeze({
      default: MODES.includes(read.default) ? read.default : 'es',
      indices: modeMap(read.indices),
      callers: modeMap(read.callers)
    }),
    shadowSample: value.shadowSample === undefined ? DEFAULT_SHADOW_SAMPLE : share(value.shadowSample),
    readTimeoutMs: Math.min(timeout > 0 ? timeout : readTimeoutMs, MAX_READ_TIMEOUT_MS),
    compareIgnoreFields: Object.freeze((Array.isArray(value.compareIgnoreFields) ? value.compareIgnoreFields : [])
      .filter(field => typeof field === 'string'))
  });
}

/**
 * Whether anything needs the Postgres tables, which is what lets migrations create them.
 *
 * @param {Object} settings - from current() or get()
 * @returns {boolean} true when writes, repairs or any non-es read route is on
 */
function needsTables(settings) {
  const routes = [settings.read.default]
    .concat(Object.values(settings.read.indices), Object.values(settings.read.callers));

  return settings.write || settings.reconcile || routes.some(mode => mode !== 'es');
}

/**
 * Whether any read route is configured, so the site's query helper has to work out its caller.
 *
 * @param {Object} settings - from current() or get()
 * @returns {boolean} true when a non-default route or the census is on
 */
function needsRouting(settings) {
  return settings.census > 0 || settings.read.default !== 'es'
    || Object.keys(settings.read.indices).length > 0 || Object.keys(settings.read.callers).length > 0;
}

/**
 * Builds the switches for one engine.
 *
 * @param {Object} [deps] - where the value comes from
 * @param {Function|Object} [deps.source] - `() => value` or a Promise of it, or a fixed value; none means off
 * @param {Object} [deps.defaults] - `{ readTimeoutMs }` when the value names none
 * @param {number} [deps.refreshMs] - how long a value is kept before it is read again
 * @param {Function} [deps.log] - `(level, message, data)`
 * @returns {Object} `{ current, get, refresh, load, setSnapshot, reset }`
 */
function create({ source, defaults = {}, refreshMs = REFRESH_MS, log = () => {} } = {}) {
  const allOff = normalize(null, defaults);
  let snapshot = allOff;
  let loadedAt = 0;
  let inFlight = null;

  /**
   * Reads the switches from the site's source. Never rejects.
   *
   * @returns {Promise<Object>} frozen settings
   */
  async function load() {
    try {
      const value = typeof source === 'function' ? await source() : source;

      return normalize(value, defaults);
    } catch (err) {
      log('warn', '[SEARCH][READ_MODEL][SETTINGS] switches unavailable; treating as off', { error: err && err.message });

      return allOff;
    }
  }

  /**
   * Refreshes the in-process snapshot, sharing one read across concurrent callers.
   *
   * @returns {Promise<Object>} the new snapshot
   */
  function refresh() {
    if (!inFlight) {
      inFlight = load()
        .then(settings => {
          snapshot = settings;
          loadedAt = Date.now();

          return settings;
        })
        .finally(() => {
          inFlight = null;
        });
    }

    return inFlight;
  }

  /**
   * The last known settings, without waiting. Starts a background refresh once the snapshot is stale, so a change
   * at the source reaches each process within about refreshMs of its next query.
   *
   * @returns {Object} frozen settings; everything off until the first read lands
   */
  function current() {
    if (Date.now() - loadedAt > refreshMs) {
      refresh().catch(() => {});
    }

    return snapshot;
  }

  /**
   * The settings, read fresh when the snapshot is stale.
   *
   * @returns {Promise<Object>} frozen settings
   */
  function get() {
    return Date.now() - loadedAt > refreshMs ? refresh() : Promise.resolve(snapshot);
  }

  return {
    current,
    get,
    refresh,
    load,
    off: allOff,
    setSnapshot: (value, at = Date.now()) => {
      snapshot = value;
      loadedAt = at;
    },
    reset: () => {
      snapshot = allOff;
      loadedAt = 0;
      inFlight = null;
    }
  };
}

module.exports.OFF = OFF;
module.exports.MODES = MODES;
module.exports.normalize = normalize;
module.exports.needsTables = needsTables;
module.exports.needsRouting = needsRouting;
module.exports.create = create;
