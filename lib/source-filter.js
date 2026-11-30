'use strict';

/**
 * Elasticsearch `_source` filtering, as Elasticsearch 6 runs it: include and exclude patterns on dotted paths, `*` as a
 * wildcard. An included path that no exclude reaches below is kept whole; otherwise an object stays when it is included
 * or anything under it is, excludes win, and an array is filtered item by item, an array inside it at the same path. An
 * object or array that filtering leaves empty inside an array is dropped, and so is an array it leaves empty.
 */

/**
 * Compiles patterns into full-match regexes.
 *
 * @param {string[]} patterns - e.g. `['canonicalUrl', 'feeds.*']`
 * @returns {RegExp[]} regexes
 */
function compile(patterns) {
  return patterns.map(pattern => new RegExp(`^${String(pattern).replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*')}$`));
}

/**
 * Whether a path or one of its ancestors matches.
 *
 * @param {RegExp[]} regexes - compiled patterns
 * @param {string} path - dotted path
 * @returns {boolean} true on a match
 */
function matchesSelfOrAncestor(regexes, path) {
  const parts = path.split('.');

  for (let length = 1; length <= parts.length; length++) {
    const candidate = parts.slice(0, length).join('.');

    if (regexes.some(regex => regex.test(candidate))) {
      return true;
    }
  }

  return false;
}

/**
 * Whether a pattern can match a path below this one: one starting `path.`, with `*` matching anything, dots included.
 *
 * @param {string[]} patterns - raw patterns
 * @param {string} path - dotted path
 * @returns {boolean} true when one can
 */
function mightMatchBelow(patterns, path) {
  const prefix = `${path}.`;

  return patterns.some(pattern => {
    const head = pattern.split('*')[0];

    return head.startsWith(prefix) || pattern.includes('*') && prefix.startsWith(head);
  });
}

/**
 * Filters one value at a path: kept whole when its path is included and no exclude reaches below it.
 *
 * @param {*} value - the value
 * @param {string} path - its dotted path
 * @param {Object} rules - `{ includes, excludes, includeRegexes, excludeRegexes, included }`
 * @returns {*} the filtered value, or undefined to drop it
 */
function filterValue(value, path, rules) {
  if (rules.excludeRegexes.some(regex => regex.test(path))) {
    return undefined;
  }

  const included = rules.included || !rules.includes.length || matchesSelfOrAncestor(rules.includeRegexes, path);

  if (included && !mightMatchBelow(rules.excludes, path)) {
    return value;
  }

  if (!value || typeof value !== 'object') {
    return included ? value : undefined;
  }

  return included || mightMatchBelow(rules.includes, path) ? filterContainer(value, path, Object.assign({}, rules, { included })) : undefined;
}

/**
 * Filters an object or array whose path is included or has an included path below it: the object stays when it is
 * included or keeps anything, the array when it keeps anything.
 *
 * @param {Object|Array} value - the object or array
 * @param {string} path - its dotted path
 * @param {Object} rules - see filterValue, with `included` set for this path
 * @returns {Object|Array|undefined} the filtered value, or undefined to drop it
 */
function filterContainer(value, path, rules) {
  if (Array.isArray(value)) {
    const items = filterArray(value, path, rules);

    return items.length ? items : undefined;
  }

  const filtered = filterObject(value, path, rules);

  return Object.keys(filtered).length || rules.included ? filtered : undefined;
}

/**
 * Filters an array's items at the array's own path: an array inside it the same way, an object key by key, either
 * dropped when nothing in it is kept, and a scalar kept when the path is included.
 *
 * @param {Array} value - the array
 * @param {string} path - its dotted path
 * @param {Object} rules - see filterValue, with `included` set for this path
 * @returns {Array} the items kept
 */
function filterArray(value, path, rules) {
  return value
    .map(item => {
      if (Array.isArray(item)) {
        return filterArray(item, path, rules);
      }

      if (item && typeof item === 'object') {
        return filterObject(item, path, rules);
      }

      return rules.included ? item : undefined;
    })
    .filter(item => item !== undefined && !(item && typeof item === 'object' && !Object.keys(item).length));
}

/**
 * Filters an object's keys.
 *
 * @param {Object} object - the object
 * @param {string} prefix - its dotted path, '' for the root
 * @param {Object} rules - see filterValue
 * @returns {Object} the filtered object
 */
function filterObject(object, prefix, rules) {
  const out = {};

  Object.keys(object).forEach(key => {
    const filtered = filterValue(object[key], prefix ? `${prefix}.${key}` : key, rules);

    if (filtered !== undefined) {
      out[key] = filtered;
    }
  });

  return out;
}

/**
 * Applies `_source` includes and excludes to a document.
 *
 * @param {Object} doc - the stored `_source`
 * @param {Object} filter - `{ includes, excludes }`
 * @returns {Object} the filtered document
 */
function filterSource(doc, { includes = [], excludes = [] } = {}) {
  if (!includes.length && !excludes.length) {
    return doc;
  }

  return filterObject(doc || {}, '', {
    includes: includes.map(String),
    excludes: excludes.map(String),
    includeRegexes: compile(includes),
    excludeRegexes: compile(excludes),
    included: false
  });
}

module.exports.filterSource = filterSource;
