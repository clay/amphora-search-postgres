'use strict';

/**
 * Elasticsearch `_source` filtering: include and exclude patterns on dotted paths, `*` as a wildcard. An included
 * path keeps everything under it; an object stays when anything under it is included; excludes win; arrays of
 * objects are filtered element by element.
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
 * Whether a pattern might match something below a path.
 *
 * @param {string[]} patterns - raw include patterns
 * @param {string} path - dotted path
 * @returns {boolean} true when worth descending
 */
function mightIncludeBelow(patterns, path) {
  return patterns.some(pattern => pattern.includes('*') || String(pattern).startsWith(`${path}.`));
}

/**
 * Filters one value at a path.
 *
 * @param {*} value - the value
 * @param {string} path - its dotted path
 * @param {Object} rules - `{ includes, includeRegexes, excludeRegexes, included }`
 * @returns {*} the filtered value, or undefined to drop it
 */
function filterValue(value, path, rules) {
  if (rules.excludeRegexes.some(regex => regex.test(path))) {
    return undefined;
  }

  const included = rules.included || !rules.includes.length || matchesSelfOrAncestor(rules.includeRegexes, path);
  const inner = Object.assign({}, rules, { included });

  if (Array.isArray(value)) {
    return filterArray(value, path, inner);
  }

  if (value && typeof value === 'object') {
    if (!included && !mightIncludeBelow(rules.includes, path)) {
      return undefined;
    }

    const filtered = filterObject(value, path, inner);

    return Object.keys(filtered).length || included ? filtered : undefined;
  }

  return included ? value : undefined;
}

/**
 * Filters an array: scalars stay when the array's path is included, objects are filtered key by key.
 *
 * @param {Array} value - the array
 * @param {string} path - its dotted path
 * @param {Object} rules - see filterValue, with `included` set for this path
 * @returns {Array|undefined} the filtered array, or undefined to drop it
 */
function filterArray(value, path, rules) {
  if (rules.included && !value.some(item => item && typeof item === 'object')) {
    return value;
  }

  if (!rules.included && !mightIncludeBelow(rules.includes, path)) {
    return undefined;
  }

  const items = value
    .map(item => {
      if (item && typeof item === 'object' && !Array.isArray(item)) {
        const filtered = filterObject(item, path, rules);

        return Object.keys(filtered).length || rules.included ? filtered : undefined;
      }

      return rules.included ? item : undefined;
    })
    .filter(item => item !== undefined);

  return items.length || rules.included ? items : undefined;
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
    includeRegexes: compile(includes),
    excludeRegexes: compile(excludes),
    included: false
  });
}

module.exports.filterSource = filterSource;
