'use strict';

/**
 * Compares an Elasticsearch answer with Postgres's for the same request, the core of shadow mode, the admin compare
 * route and the parity report. Elasticsearch breaks ties between equal sort values in an internal order Postgres
 * cannot reproduce, so hits with equal sort values are compared as a group, and a group cut off by the page size may
 * legitimately hold different members.
 *
 * Time fields stamped by different clocks (a handler stamps its own `publishTime`, a backfill the page's) count as
 * equal within a slack, by default ten minutes for `publishTime`.
 */

const stringify = require('json-stable-stringify');
const values = require('./values');

const DEFAULT_SLACK = Object.freeze({ publishTime: 10 * 60 * 1000 });

/**
 * Whether two values of a time field name the same moment: equal, or dates within the slack.
 *
 * @param {*} a - one value
 * @param {*} b - the other
 * @param {number} slackMs - how far apart they may be
 * @returns {boolean} true when they count as equal
 */
function sameTime(a, b, slackMs) {
  const left = values.parseDate(a);
  const right = values.parseDate(b);

  return stringify(a) === stringify(b) || left !== null && right !== null && Math.abs(left - right) <= slackMs;
}

/**
 * The top-level fields where two documents differ, time fields within their slack counting as equal.
 *
 * @param {Object} es - Elasticsearch's `_source`
 * @param {Object} pg - Postgres's `doc`
 * @param {Object} [slack] - time field -> milliseconds
 * @returns {string[]} field names
 */
function differingFields(es, pg, slack = DEFAULT_SLACK) {
  const keys = Array.from(new Set(Object.keys(es || {}).concat(Object.keys(pg || {})))).sort();

  return keys.filter(key => Object.hasOwn(slack, key)
    ? !sameTime(es && es[key], pg && pg[key], slack[key])
    : stringify(es && es[key]) !== stringify(pg && pg[key]));
}

/**
 * Groups consecutive hits by their sort values.
 *
 * @param {Object[]} hits - Elasticsearch hits
 * @param {boolean} unordered - the request had no meaningful order
 * @returns {Object[]} `{ key, ids: Set, size }` groups, in order
 */
function tieGroups(hits, unordered) {
  const groups = [];

  hits.forEach(hit => {
    const key = tieKey(hit, unordered);

    if (!groups.length || key !== groups[groups.length - 1].key) {
      groups.push({ key, ids: new Set(), size: 0 });
    }
    groups[groups.length - 1].ids.add(hit._id);
    groups[groups.length - 1].size++;
  });

  return groups;
}

/**
 * What ties a hit with others: its sort values, or its score when the request did not sort.
 *
 * @param {Object} hit - a search hit
 * @param {boolean} unordered - the request had no meaningful order
 * @returns {string} the key
 */
function tieKey(hit, unordered) {
  return unordered ? 'all' : stringify(hit.sort === undefined ? [hit._score] : hit.sort);
}

/**
 * Finds the first path where two JSON values differ.
 *
 * @param {*} a - Elasticsearch's value
 * @param {*} b - Postgres's value
 * @param {string} [path] - path so far
 * @returns {string|null} a dotted path, or null when equal
 */
function firstDifference(a, b, path = '') {
  if (stringify(a) === stringify(b)) {
    return null;
  }

  if (a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b)) {
    const keys = Array.from(new Set(Object.keys(a).concat(Object.keys(b)))).sort();

    for (const key of keys) {
      const found = firstDifference(a[key], b[key], path ? `${path}.${key}` : key);

      if (found) {
        return found;
      }
    }
  }

  return path || '(root)';
}

/**
 * Whether Postgres's ids follow Elasticsearch's order, group by group. The last group may be cut by the page size,
 * so when the page is partial its members may differ, as long as Postgres's stand-ins are tied with it.
 *
 * @param {Object[]} groups - from tieGroups
 * @param {Object} pg - Postgres's `{ ids, keys }`, in order
 * @param {boolean} pageIsPartial - more matches exist than the page holds
 * @returns {boolean} true when every group lines up
 */
function orderMatches(groups, pg, pageIsPartial) {
  let position = 0;

  return groups.every((group, at) => {
    const slice = new Set(pg.ids.slice(position, position + group.size));
    const same = group.size === slice.size && Array.from(group.ids).every(id => slice.has(id));
    const cut = at === groups.length - 1 && pageIsPartial
      && pg.keys.slice(position, position + group.size).every(key => key === group.key);

    position += group.size;

    return same || cut;
  });
}

/**
 * A `_source` without the fields set aside.
 *
 * @param {*} source - a `_source`
 * @param {string[]} ignore - top-level fields to drop
 * @returns {*} the source, copied only when something is dropped
 */
function without(source, ignore) {
  if (!ignore.length || !source || typeof source !== 'object') {
    return source;
  }

  const copy = Object.assign({}, source);

  ignore.forEach(field => delete copy[field]);

  return copy;
}

/**
 * The first difference between two `_source`s, with the fields set aside dropped and time fields equal within
 * their slack.
 *
 * @param {*} esSource - Elasticsearch's `_source`
 * @param {*} pgSource - Postgres's `_source`
 * @param {Object} options - `{ ignore, slack }`: top-level fields set aside, time field -> milliseconds
 * @returns {string|null} a dotted path, or null when equal
 */
function sourceDifference(esSource, pgSource, { ignore, slack }) {
  const es = without(esSource, ignore);
  let pg = without(pgSource, ignore);

  if (es && pg && typeof es === 'object' && typeof pg === 'object') {
    Object.keys(slack).forEach(field => {
      if (field in es && sameTime(es[field], pg[field], slack[field])) {
        pg = Object.assign({}, pg, { [field]: es[field] });
      }
    });
  }

  return firstDifference(es, pg);
}

/**
 * Counts hits whose `_source` differs between the two answers, and names the top-level fields that differ.
 *
 * @param {Object[]} esHits - Elasticsearch's hits
 * @param {Object[]} pgHits - Postgres's hits
 * @param {Object} options - `{ ignore, slack }`, as for sourceDifference
 * @returns {Object} `{ sourceDiffs, firstSourceDiff, sourceFields }`
 */
function sourceDifferences(esHits, pgHits, options) {
  const pgById = new Map(pgHits.map(hit => [hit._id, hit]));
  const fields = new Set();
  let sourceDiffs = 0;
  let firstSourceDiff = null;

  esHits.forEach(hit => {
    const other = pgById.get(hit._id);
    const diff = other ? sourceDifference(hit._source, other._source, options) : null;

    if (diff) {
      sourceDiffs++;
      firstSourceDiff = firstSourceDiff || `${hit._id}: ${diff}`;
      fields.add(diff.split('.')[0]);
    }
  });

  return { sourceDiffs, firstSourceDiff, sourceFields: Array.from(fields).slice(0, 10) };
}

/**
 * Ids on one side only, leaving out the ones a partial page explains: the page can end inside its last tie group, so
 * Postgres may fill those places with other documents, as long as all of them are tied with that group.
 *
 * @param {Object} sides - `{ esIds, pg, groups, pageIsPartial, unordered }`, `pg` being Postgres's `{ ids, keys }`
 * @returns {Object} `{ missing, extra }`: in Elasticsearch only, in Postgres only
 */
function oneSided({ esIds, pg, groups, pageIsPartial, unordered }) {
  const lastGroup = groups.length ? groups[groups.length - 1] : null;
  const lastStart = lastGroup ? esIds.length - lastGroup.size : 0;
  const cut = pageIsPartial && Boolean(lastGroup) && pg.keys.slice(lastStart).every(key => key === lastGroup.key);
  const tolerated = new Set(cut ? Array.from(lastGroup.ids) : []);
  const pgSet = new Set(pg.ids);
  const esSet = new Set(esIds);
  const loose = unordered && pageIsPartial;

  return {
    missing: esIds.filter(id => !pgSet.has(id) && !tolerated.has(id) && !loose),
    extra: pg.ids.filter((id, at) => !esSet.has(id) && !loose && !(cut && at >= lastStart))
  };
}

/**
 * Whether more documents match than the page holds.
 *
 * @param {Object} left - Elasticsearch's side, from side()
 * @param {number} size - the page size requested
 * @returns {boolean} true when the page is not the whole result
 */
function partial(left, size) {
  return typeof left.total === 'number' ? left.total > left.hits.length : left.hits.length >= size;
}

/**
 * Whether both sides report the same total, or Elasticsearch reported none.
 *
 * @param {Object} left - Elasticsearch's side
 * @param {Object} right - Postgres's side
 * @returns {boolean} true when the totals agree
 */
function sameTotal(left, right) {
  return typeof left.total !== 'number' || left.total === right.total;
}

/**
 * Compares two search responses.
 *
 * @param {Object} es - Elasticsearch's response
 * @param {Object} pg - Postgres's response
 * @param {Object} [options] - how to compare
 * @param {boolean} [options.unordered] - no meaningful order (no sort, equal scores)
 * @param {number} [options.size] - the page size requested
 * @param {string[]} [options.ignoreFields] - top-level `_source` fields set aside, for test environments whose
 *   Elasticsearch documents were rewritten when they were copied
 * @param {boolean} [options.checkTotal] - false when the caller never sees `hits.total`, so Postgres skipped it
 * @param {Object} [options.slack] - time field -> milliseconds they may differ by
 * @returns {Object} `{ match, ids, order, total, source, esCount, pgCount, missing, extra, sourceDiffs, firstSourceDiff,
 *   sourceFields }`
 */
function compareSearch(es, pg, { unordered = false, size = 10, ignoreFields = [], checkTotal = true, slack = DEFAULT_SLACK } = {}) {
  const left = side(es);
  const right = side(pg);
  // A page that is not the whole result can end inside a tie group, and with no order at all any members will do.
  const pageIsPartial = partial(left, size);
  const groups = tieGroups(left.hits, unordered);
  const pgOrder = { ids: right.ids, keys: right.hits.map(hit => tieKey(hit, unordered)) };
  const { missing, extra } = oneSided({ esIds: left.ids, pg: pgOrder, groups, pageIsPartial, unordered });
  const ids = !missing.length && !extra.length && left.ids.length === right.ids.length;
  const order = ids && orderMatches(groups, pgOrder, pageIsPartial);
  const { sourceDiffs, firstSourceDiff, sourceFields } = sourceDifferences(left.hits, right.hits, { ignore: ignoreFields, slack });
  const total = !checkTotal || sameTotal(left, right);

  return {
    match: ids && order && total && !sourceDiffs,
    ids,
    order,
    total,
    source: !sourceDiffs,
    esCount: left.hits.length,
    pgCount: right.hits.length,
    esTotal: left.total,
    pgTotal: right.total,
    missing: missing.slice(0, 5),
    extra: extra.slice(0, 5),
    sourceDiffs,
    firstSourceDiff,
    sourceFields
  };
}

/**
 * The hits, ids and total of one answer.
 *
 * @param {Object} response - a search response, possibly empty
 * @returns {Object} `{ hits, ids, total }`, total null when absent
 */
function side(response) {
  const hits = response && response.hits || {};
  const list = hits.hits || [];

  return { hits: list, ids: list.map(hit => hit._id), total: hits.total === undefined ? null : hits.total };
}

/**
 * Compares two mget responses.
 *
 * @param {Object} es - Elasticsearch's `{ docs }`
 * @param {Object} pg - Postgres's `{ docs }`
 * @param {Object} [options] - how to compare
 * @param {string[]} [options.ignoreFields] - top-level `_source` fields set aside, as in compareSearch
 * @param {Object} [options.slack] - time field -> milliseconds, as in compareSearch
 * @returns {Object} `{ match, found, source, firstSourceDiff }`
 */
function compareMget(es, pg, { ignoreFields = [], slack = DEFAULT_SLACK } = {}) {
  const esDocs = es && es.docs || [];
  const pgDocs = pg && pg.docs || [];
  const found = esDocs.length === pgDocs.length && esDocs.every((doc, at) => Boolean(doc.found) === Boolean(pgDocs[at].found));
  let firstSourceDiff = null;

  esDocs.forEach((doc, at) => {
    const diff = doc.found && pgDocs[at] && pgDocs[at].found
      ? sourceDifference(doc._source, pgDocs[at]._source, { ignore: ignoreFields, slack })
      : null;

    firstSourceDiff = firstSourceDiff || (diff ? `${doc._id}: ${diff}` : null);
  });

  return { match: found && !firstSourceDiff, found, source: !firstSourceDiff, firstSourceDiff };
}

module.exports.DEFAULT_SLACK = DEFAULT_SLACK;
module.exports.sameTime = sameTime;
module.exports.differingFields = differingFields;
module.exports.compareSearch = compareSearch;
module.exports.compareMget = compareMget;
module.exports.firstDifference = firstDifference;
module.exports.tieGroups = tieGroups;
