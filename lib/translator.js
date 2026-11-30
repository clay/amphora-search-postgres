'use strict';

/**
 * Turns Elasticsearch 6 queries into SQL on the engine's tables. It covers bool, term, terms, match and
 * match_phrase, prefix, exists, range with date math, ids, match_all, wildcard `*`, constant_score and filter-weight
 * function_score; sorts, from/size, search_after and _source. It follows the index's mapping, so a field the
 * mapping leaves out matches nothing, as in Elasticsearch.
 *
 * Anything else is refused with a reason, never guessed at: the caller falls back to Elasticsearch and the census
 * counts it. Ranking by `_score` is approximated (matched `should` clauses, weighted by boost) and flagged.
 */

const sql = require('./sql');
const values = require('./values');
const dateMath = require('./date-math');
const spelling = require('./spelling');
const lists = require('./lists');
const { INTEGERS, ROUNDED_NUMBERS } = require('./mappings');

const QUERY_KEYS = ['index', 'type', 'body', 'size', 'from', 'sort', '_source', '_sourceInclude', '_source_include',
  '_source_includes', '_sourceExclude', '_source_exclude', '_source_excludes', 'ignore_unavailable', 'allow_no_indices',
  'requestTimeout', 'preference', 'track_total_hits'];
const BODY_KEYS = ['query', 'sort', 'size', 'from', '_source', 'search_after', 'track_total_hits', 'timeout'];
const COUNT_BODY_KEYS = ['query'];
const DEFAULT_SIZE = 10;
// How a search_after value is cast, by sort kind.
const CASTS = { keyword: '::text', date: '::bigint' };
// What Elasticsearch puts in a hit's `sort` for a missing value, last ascending and last descending: Long.MAX and
// Long.MIN for a date, a boolean or an integer type (as JSON.parse reads them), and infinity for a double, which it
// writes as a string.
const MISSING_LAST_ASC = 9223372036854775807;
const MISSING_LAST_DESC = -9223372036854775808;
const MISSING_DOUBLE = ['Infinity', '-Infinity'];
const RANGE_OPS = { gt: '>', gte: '>=', lt: '<', lte: '<=' };
const RANGE_KEYS = Object.keys(RANGE_OPS).concat(['format', 'time_zone', 'boost', 'from', 'to', 'include_lower', 'include_upper']);

/**
 * A query the translator will not run. `reason` is short and stable, for the census.
 */
class Refusal extends Error {
  /**
   * @param {string} reason - why
   */
  constructor(reason) {
    super(reason);
    this.reason = reason;
    this.refused = true;
  }
}

/**
 * Builds the context one translation shares.
 *
 * @param {Object} catalog - the site's indices (catalog.js)
 * @param {string} index - logical index
 * @param {number} now - epoch ms for date math
 * @param {Object} [lookups] - what the reader looked up, each null before it has
 * @param {Map} [lookups.expansions] - the listed terms each prefix matches, by expansionKey
 * @param {Map} [lookups.similar] - the terms of each more_like_this, by its request key
 * @param {Map} [lookups.spelled] - the word to match for each multi_match term, null when none is close enough
 * @returns {Object} the context
 */
function context(catalog, index, now, { expansions = null, similar = null, spelled = null } = {}) {
  return {
    catalog,
    index,
    now,
    expansions,
    similar,
    spelled,
    prefixes: [],
    moreLikeThis: [],
    spellings: [],
    params: [],
    approximate: false,
    /**
     * Adds a bound parameter.
     *
     * @param {*} value - its value
     * @returns {string} the placeholder
     */
    param(value) {
      this.params.push(value);

      return `$${this.params.length}`;
    }
  };
}

/**
 * Splits a single-key object.
 *
 * @param {Object} node - e.g. `{ term: { tags: 'tv' } }`
 * @param {string} what - for the refusal message
 * @returns {Array} `[key, value]`
 */
function single(node, what) {
  const keys = node && typeof node === 'object' && !Array.isArray(node) ? Object.keys(node) : [];

  if (keys.length !== 1) {
    throw new Refusal(`${what} with ${keys.length} keys`);
  }

  return [keys[0], node[keys[0]]];
}

/**
 * Reads a field clause such as `{ tags: 'tv' }` or `{ tags: { value: 'tv', boost: 2 } }`.
 *
 * @param {Object} body - the clause body
 * @param {string} type - clause type, for refusals
 * @param {string} valueKey - `value` or `query`
 * @param {string[]} [allowed] - other option keys allowed
 * @returns {Object} `{ field, value, options }`
 */
function fieldClause(body, type, valueKey, allowed = []) {
  const [field, spec] = single(body, type);

  if (spec && typeof spec === 'object' && !Array.isArray(spec)) {
    const extra = Object.keys(spec).filter(key => ![valueKey, 'boost', '_name'].concat(allowed).includes(key));

    if (extra.length) {
      throw new Refusal(`${type} option ${extra.sort().join(',')}`);
    }

    return { field, value: spec[valueKey], options: spec };
  }

  return { field, value: spec, options: {} };
}

/**
 * Resolves a field against the index mapping.
 *
 * @param {Object} ctx - translation context
 * @param {string} field - dotted field name
 * @returns {Object} from mappings.resolveField
 */
function resolve(ctx, field) {
  const resolved = ctx.catalog.resolveField(ctx.index, field);
  const reason = whereRefused(resolved) || howRefused(resolved);

  if (reason) {
    throw new Refusal(reason);
  }

  return resolved;
}

/**
 * Why no query on a field is answered, its existence included: its values aren't in its own place in the document.
 *
 * @param {Object} resolved - from mappings.resolveField
 * @returns {string|null} the refusal reason, or null
 */
function whereRefused(resolved) {
  if (resolved.kind === 'geo' || resolved.kind === 'nested') {
    return `${resolved.kind} field`;
  }

  if (resolved.kind === 'copied') {
    return 'copy_to target field';
  }

  if (resolved.kind === 'templated') {
    return 'dynamic template field';
  }

  // Elasticsearch indexes the null_value for an explicit null, which the document's SQL does not hold.
  return resolved.nullValue !== undefined ? 'null_value field' : null;
}

/**
 * Why a field's values can't be compared as Elasticsearch indexes them, though whether it holds one still can.
 *
 * @param {Object} resolved - from mappings.resolveField
 * @returns {string|null} the refusal reason, or null
 */
function howRefused(resolved) {
  if (resolved.normalizer && !values.canNormalize(resolved.normalizer)) {
    return 'normalizer the engine cannot apply';
  }

  if (resolved.kind === 'number' && ROUNDED_NUMBERS.includes(resolved.type)) {
    return `${resolved.type} field`;
  }

  // Elasticsearch leaves out a string or a fraction this field won't coerce, which the engine reads as a number.
  if (resolved.dropsUncoerced) {
    return 'number ignoring uncoerced values';
  }

  // Elasticsearch searches no field it doesn't index, and the writer reads dates only in formats it parses exactly.
  if (resolved.indexed === false) {
    return 'unindexed field';
  }

  if (resolved.kind === 'date' && !values.canReadFormat(resolved.format)) {
    return 'date format';
  }

  // Postgres' text search reads words as the standard analyzer does; stemming, stop words and the like differ.
  return resolved.kind === 'text' && resolved.analyzers.length ? 'text analyzer' : null;
}

/**
 * The stored column holding an expression on this index's table, or the expression itself.
 *
 * @param {Object} ctx - translation context
 * @param {string} expr - SQL expression from sql.js
 * @returns {string} SQL
 */
function hot(ctx, expr) {
  return ctx.catalog.column(ctx.index, expr);
}

/**
 * Containment on the whole document, as JSON, for a path and one boolean term: every form Elasticsearch reads as that
 * boolean, each level also inside an array (`[{ "x": true }]`, `[true]`), as Elasticsearch flattens arrays. Every
 * form can use a GIN index on `doc`; an array inside an array isn't reached (a known difference in the README). A true
 * flag (`crosspost.x`, `feeds.x`) reads its stored column instead.
 *
 * @param {Object} ctx - translation context
 * @param {string[]} source - path segments
 * @param {*} value - the term
 * @param {Array} forms - the values in `_source` that match it
 * @returns {string} SQL
 */
function contains(ctx, source, value, forms) {
  const flag = source.length === 2 && ctx.catalog.flagColumn(ctx.index, source[0]);

  if (flag && (value === true || value === 'true')) {
    return `${flag} @> ${ctx.param([source[1]])}::text[]`;
  }

  const shapes = forms.reduce((all, form) => all.concat(nest(source, form)), []);

  return `(${shapes.map(shape => `d.doc @> ${ctx.param(JSON.stringify(shape))}::jsonb`).join(' OR ')})`;
}

/**
 * The values in `_source` a boolean field indexes as a term: true or `"true"` for true, and false, `"false"`
 * or `""` for false, as Elasticsearch 6 reads an empty string. Any other term is an error in Elasticsearch.
 *
 * @param {*} value - the term
 * @returns {Array} the forms
 */
function booleanForms(value) {
  if (value === true || value === 'true') {
    return [true, 'true'];
  }

  if (value === false || value === 'false') {
    return [false, 'false', ''];
  }

  throw new Refusal('boolean value');
}

/**
 * A term on a field under a dynamic object that the mapping doesn't list. Elasticsearch maps such a field from the
 * first value it sees, a string as text or a date and a number as a long or a float, which the package can't know; a
 * term of true or false is answered as on the boolean field it maps a JSON boolean to, and any other is refused.
 *
 * @param {Object} ctx - translation context
 * @param {Object} resolved - the field
 * @param {Array} list - the query values
 * @returns {string} SQL
 */
function dynamicEquals(ctx, resolved, list) {
  if (!list.every(value => [true, false, 'true', 'false'].includes(value))) {
    throw new Refusal('non-boolean term on dynamic field');
  }

  return `(${list.map(value => contains(ctx, resolved.source, value, booleanForms(value))).join(' OR ')})`;
}

/**
 * Wraps a value in objects along a path, each level also as an array.
 *
 * @param {string[]} source - path segments
 * @param {*} value - the leaf
 * @returns {Object[]} e.g. `{ flags: { a: true } }`, `{ flags: [{ a: true }] }`, `{ flags: { a: [true] } }` and
 *   `{ flags: [{ a: [true] }] }`
 */
function nest(source, value) {
  return source.reduceRight((inners, key) => inners.reduce((all, inner) => all.concat({ [key]: inner }, { [key]: [inner] }), []),
    [value]);
}

/**
 * Turns a query value into the keyword Elasticsearch compares, normalized for a normalized subfield.
 *
 * @param {*} value - the query value
 * @param {Object} resolved - the field
 * @returns {string} the keyword
 */
function keywordValue(value, resolved) {
  if (value === null || value === undefined || typeof value === 'object') {
    throw new Refusal('non-scalar term value');
  }

  return resolved.normalizer ? values.normalizeKeyword(value, resolved.normalizer) : values.keywordOf(value);
}

/**
 * Equality on one field against any of several values: the shared core of term, terms and keyword match.
 *
 * @param {Object} ctx - translation context
 * @param {string} field - dotted field
 * @param {Array} list - the values
 * @returns {string} SQL
 */
function equalsAny(ctx, field, list) {
  const resolved = resolve(ctx, field);

  if (!list.length) {
    return 'FALSE';
  }

  switch (resolved.kind) {
    case 'id':
      return `d.id = ANY(${ctx.param(list.map(values.keywordOf))}::text[])`;
    case 'unmapped':
      return 'FALSE';
    case 'keyword':
      if (resolved.normalizer) {
        return `${hot(ctx, sql.keywords('d.norm', [resolved.key]))} && ${ctx.param(list.map(value => keywordValue(value, resolved)))}::text[]`;
      }
      if (ctx.catalog.isSingleValued(ctx.index, resolved.source)) {
        return `${hot(ctx, sql.text('d.doc', resolved.source, resolved.ignoreAbove))} = ANY(${ctx.param(list.map(value => keywordValue(value, resolved)))}::text[])`;
      }

      return `${hot(ctx, sql.keywords('d.doc', resolved.source, resolved.ignoreAbove))} && ${ctx.param(list.map(value => keywordValue(value, resolved)))}::text[]`;
    case 'boolean':
      return `(${list.map(value => contains(ctx, resolved.source, value, booleanForms(value))).join(' OR ')})`;
    case 'dynamic':
      return dynamicEquals(ctx, resolved, list);
    case 'number':
      return numberEquals(ctx, resolved, list);
    case 'date':
      return dateEquals(ctx, resolved, list);
    case 'text':
      return `(${list.map(value => textMatch(ctx, resolved, String(value), 'term').sql).join(' OR ')})`;
    default:
      throw new Refusal(`term on ${resolved.kind} field`);
  }
}

/**
 * A term on a date field, as Elasticsearch runs one: a range from the value rounded down to the value rounded up, so
 * `2026-11-25` is that whole day and `now/d` today, while an epoch value is one millisecond. It reads the field's one
 * stored date, or any of its dates when it is declared to hold several.
 *
 * @param {Object} ctx - translation context
 * @param {Object} resolved - the field
 * @param {Array} list - the query values
 * @returns {string} SQL
 */
function dateEquals(ctx, resolved, list) {
  const name = resolved.key;
  const several = ctx.catalog.isMultiValuedDate(ctx.index, name);
  const column = several ? 't::bigint' : hot(ctx, sql.date(name));
  const spans = list.map(value => dateSpan(ctx, resolved, value));
  const exact = spans.filter(([low, high]) => low === high).map(([low]) => low);
  const conditions = exact.length ? [`${column} = ANY(${ctx.param(exact)}::bigint[])`] : [];

  spans.filter(([low, high]) => low !== high)
    .forEach(([low, high]) => conditions.push(`(${column} >= ${ctx.param(low)}::bigint AND ${column} <= ${ctx.param(high)}::bigint)`));

  const condition = conditions.length > 1 ? `(${conditions.join(' OR ')})` : conditions[0];

  return several ? `EXISTS (SELECT 1 FROM ${sql.dates(name)} AS t WHERE ${condition})` : condition;
}

/**
 * The first and last millisecond a date term covers, read with the field's format.
 *
 * @param {Object} ctx - translation context
 * @param {Object} resolved - the field
 * @param {*} value - a date string, date math or epoch value
 * @returns {number[]} `[low, high]` in epoch ms
 */
function dateSpan(ctx, resolved, value) {
  const span = [false, true].map(roundUp => dateMath.evaluate(value, { now: ctx.now, roundUp, format: resolved.format || undefined }));

  if (span.includes(null)) {
    throw new Refusal('unparseable date value');
  }

  return span;
}

/**
 * A `range` on a date field, with date math. Like Elasticsearch, a field holding several dates matches when one of
 * them is within every bound.
 *
 * @param {Object} ctx - translation context
 * @param {Object} resolved - the field
 * @param {Object} bounds - from rangeBounds
 * @param {string[]} ops - the bounds given, e.g. `['gte', 'lt']`
 * @returns {string} SQL
 */
function dateRange(ctx, resolved, bounds, ops) {
  if (!values.canReadFormat(bounds.format)) {
    throw new Refusal('date format');
  }

  const name = resolved.key;
  const several = ctx.catalog.isMultiValuedDate(ctx.index, name);
  const conditions = ops.map(op => {
    // A date reads with the query's format, else the field's, as Elasticsearch reads it.
    const time = dateMath.evaluate(bounds[op], {
      now: ctx.now,
      roundUp: op === 'gt' || op === 'lte',
      format: bounds.format || resolved.format || undefined,
      timeZone: bounds.time_zone
    });

    if (time === null) {
      throw new Refusal('range date value or time zone');
    }

    return `${several ? 't::bigint' : hot(ctx, sql.date(name))} ${RANGE_OPS[op]} ${ctx.param(time)}::bigint`;
  });

  return several ? `EXISTS (SELECT 1 FROM ${sql.dates(name)} AS t WHERE ${conditions.join(' AND ')})` : `(${conditions.join(' AND ')})`;
}

/**
 * Reads a numeric query value as Elasticsearch does, a number or a numeric string, or refuses. A whole-number string
 * for an integer type stays a string, which Postgres reads exactly, as Elasticsearch reads a long: a JavaScript number
 * would round one past 2^53. Other values read as doubles, as Elasticsearch reads a double. An integer type's value
 * Elasticsearch won't take is refused, since it answers that with an error.
 *
 * @param {*} value - the query value
 * @param {string} [type] - the field's mapping type
 * @returns {number|string} the number, or an exact integer string
 */
function mustNumber(value, type) {
  const whole = typeof value === 'string' && INTEGERS.includes(type) && /^\s*[+-]?[0-9]+\s*$/.test(value) ? value.trim() : null;
  // The numeric strings Elasticsearch parses, as the helpers read stored ones: a sign, a leading or trailing dot, an
  // exponent.
  const number = whole || (typeof value === 'string' && /^\s*[+-]?([0-9]+\.?[0-9]*|\.[0-9]+)([eE][+-]?[0-9]+)?\s*$/.test(value)
    ? Number(value) : value);

  if (!whole && (typeof number !== 'number' || !Number.isFinite(number))) {
    throw new Refusal('number value');
  }

  if (INTEGERS.includes(type) && !inQueryRange(number, type)) {
    throw new Refusal('number out of range');
  }

  return number;
}

/**
 * Whether Elasticsearch 6.8 takes a query value for an integer type, which it answers with an error otherwise: a byte,
 * a short or an integer's value as an integer, checked as written (INTEGER.parse), a long's by its whole part
 * (Numbers.toLong). A field's own bounds don't matter here: 200 on a byte field is taken, and matches nothing.
 *
 * @param {number|string} value - from mustNumber: a number, or an exact whole-number string
 * @param {string} type - an integer type
 * @returns {boolean} true when taken
 */
function inQueryRange(value, type) {
  if (type === 'long') {
    const whole = typeof value === 'string' ? BigInt(value) : BigInt(Math.trunc(value));

    return whole >= -(2n ** 63n) && whole < 2n ** 63n;
  }

  return Number(value) >= -(2 ** 31) && Number(value) <= 2 ** 31 - 1;
}

/**
 * Splits text roughly the way the standard analyzer does: lowercase runs of letters and digits, lowered one code
 * point at a time as Lucene and Postgres's `simple` configuration lower them.
 *
 * @param {string} text - query text
 * @returns {string[]} tokens
 */
function tokens(text) {
  return values.lowerCase(text).match(/[\p{L}\p{N}]+/gu) || [];
}

/**
 * Full-text match on an analyzed field with Postgres's `simple` configuration (lowercase, no stemming), close to
 * the standard analyzer the mappings use.
 *
 * @param {Object} ctx - translation context
 * @param {Object} resolved - the field
 * @param {string} text - query text
 * @param {string} mode - `or`, `and`, `phrase` or `term`
 * @returns {Object} `{ sql, score }`: the condition, and a relevance score for ranking (null when it can't match)
 */
function textMatch(ctx, resolved, text, mode) {
  const words = mode === 'term' ? [text] : tokens(text);

  if (!words.length || mode === 'term' && words[0] !== values.lowerCase(words[0])) {
    return { sql: 'FALSE', score: null };
  }

  // search.es_tsvector leaves Elasticsearch's default 100 positions between an array's values; with another gap, a
  // phrase across two values matches where it wouldn't, or the other way round.
  if (mode === 'phrase' && resolved.positionGap !== 100) {
    throw new Refusal('phrase on a position_increment_gap other than 100');
  }

  const joiner = { or: ' | ', and: ' & ', phrase: ' <-> ', term: '' }[mode];
  const query = `to_tsquery('simple', ${ctx.param(words.map(word => `'${word.replace(/'/g, '\'\'')}'`).join(joiner))})`;
  const vector = hot(ctx, sql.tsvector(resolved.source));

  // Rank normalization 2 divides by the field's length, so shorter fields rank first, as BM25 ranks them: "Ahmed
  // Klink" ahead of "Maya Robinson, Ahmed Klink".
  // Postgres indexes a hyphenated word whole ("babür-winter") ahead of its parts, which shifts phrase positions; its
  // own phrase parser reads the query text the same way, so a hyphenated name still finds itself.
  if (mode === 'phrase' && /[^\p{L}\p{N}\s]/u.test(text)) {
    const parsed = `phraseto_tsquery('simple', ${ctx.param(String(text))})`;

    return {
      sql: `(${vector} @@ ${query} OR ${vector} @@ ${parsed})`,
      score: `GREATEST(ts_rank(${vector}, ${query}, 2), ts_rank(${vector}, ${parsed}, 2))`
    };
  }

  return { sql: `(${vector} @@ ${query})`, score: `ts_rank(${vector}, ${query}, 2)` };
}

/**
 * `term`.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function term(body, ctx) {
  const { field, value } = fieldClause(body, 'term', 'value');

  return equalsAny(ctx, field, [value]);
}

/**
 * `terms`.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function terms(body, ctx) {
  const keys = Object.keys(body || {}).filter(key => key !== 'boost' && key !== '_name');

  if (keys.length !== 1 || !Array.isArray(body[keys[0]])) {
    throw new Refusal('terms lookup or malformed terms');
  }

  return equalsAny(ctx, keys[0], body[keys[0]]);
}

/**
 * `match` and `match_phrase`: exact on keyword-like fields, full text on analyzed ones.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @param {string} type - `match` or `match_phrase`
 * @returns {string|Object} SQL, or `{ sql, score }` for full text on an analyzed field
 */
function match(body, ctx, type) {
  const { field, value, options } = fieldClause(body, type, 'query', type === 'match' ? ['operator'] : []);
  const resolved = resolve(ctx, field);

  if (resolved.kind === 'text') {
    const operator = String(options.operator || 'or').toLowerCase();

    const mode = operator === 'and' ? 'and' : 'or';

    return textMatch(ctx, resolved, value, type === 'match_phrase' ? 'phrase' : mode);
  }

  return equalsAny(ctx, field, [value]);
}

/**
 * Escapes a LIKE pattern.
 *
 * @param {string} value - literal text
 * @returns {string} the escaped text
 */
function likeEscape(value) {
  return value.replace(/[\\%_]/g, char => `\\${char}`);
}

/**
 * `prefix` on keywords.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function prefix(body, ctx) {
  const { field, value } = fieldClause(body, 'prefix', 'value');
  const resolved = resolve(ctx, field);

  if (resolved.kind === 'unmapped') {
    return 'FALSE';
  }

  if (resolved.kind !== 'keyword') {
    throw new Refusal(`prefix on ${resolved.kind} field`);
  }

  const single = ctx.catalog.isSingleValued(ctx.index, resolved.source);
  // A list holds the listed field's own values; a multi-field reading the same source indexes its own.
  const listed = !single && !resolved.normalizer && ctx.catalog.isTermListed(ctx.index, [resolved.key]);

  if (!single && !listed && !ctx.catalog.arrayPrefix(ctx.index)) {
    throw new Refusal('prefix on a multi-valued field without an index');
  }

  const like = `${likeEscape(keywordValue(value, resolved))}%`;

  if (listed) {
    return listedPrefix(resolved, like, ctx);
  }

  const pattern = ctx.param(like);

  if (resolved.normalizer) {
    return `EXISTS (SELECT 1 FROM unnest(${hot(ctx, sql.keywords('d.norm', [resolved.key]))}) AS k WHERE k LIKE ${pattern})`;
  }

  if (single) {
    return `${hot(ctx, sql.text('d.doc', resolved.source, resolved.ignoreAbove))} LIKE ${pattern}`;
  }

  return `EXISTS (SELECT 1 FROM unnest(${hot(ctx, sql.keywords('d.doc', resolved.source, resolved.ignoreAbove))}) AS k WHERE k LIKE ${pattern})`;
}

/**
 * The key a prefix's listed terms are looked up under.
 *
 * @param {string} field - the listed field
 * @param {string} pattern - its LIKE pattern
 * @returns {string} the key
 */
function expansionKey(field, pattern) {
  return JSON.stringify([field, pattern]);
}

/**
 * `prefix` on a field whose terms search.terms lists. With the terms looked up (the reader does), they go in as an
 * array, so Postgres estimates the match from the column's statistics and uses the field's index for a rare term;
 * with the lookup inside the query it would plan for an unknown list. Without them, the lookup runs inside the query.
 *
 * @param {Object} resolved - the field
 * @param {string} like - the LIKE pattern, escaped
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function listedPrefix(resolved, like, ctx) {
  const column = hot(ctx, sql.keywords('d.doc', resolved.source, resolved.ignoreAbove));
  const field = resolved.key;
  const key = expansionKey(field, like);

  ctx.prefixes.push({ field, pattern: like });

  if (ctx.expansions && ctx.expansions.has(key)) {
    return `${column} && ${ctx.param(ctx.expansions.get(key))}::text[]`;
  }

  return `${column} && ARRAY(SELECT t.term FROM search.terms AS t WHERE t.index_name = ${sql.literal(ctx.index)} `
    + `AND t.field = ${sql.literal(field)} AND t.term LIKE ${ctx.param(like)})`;
}

// Elasticsearch's own defaults for the more_like_this options this translator runs.
const MLT_DEFAULTS = { max_query_terms: 25, min_term_freq: 2, min_doc_freq: 5, minimum_should_match: '30%' };
const MLT_KEYS = ['fields', 'like', 'include', 'min_term_freq', 'max_query_terms', 'min_doc_freq', 'minimum_should_match'];

/**
 * An option of more_like_this, or Elasticsearch's default.
 *
 * @param {Object} body - the clause body
 * @param {string} key - the option
 * @returns {number} its value
 */
function mltNumber(body, key) {
  const value = Number(body[key] === undefined ? MLT_DEFAULTS[key] : body[key]);

  if (!Number.isFinite(value)) {
    throw new Refusal(`more_like_this ${key}`);
  }

  return value;
}

/**
 * The one keyword field a more_like_this may run on: refuses other options, several fields, other kinds of field,
 * and a field of an index too big to count terms on the spot (`arrayPrefix: false`) unless its terms are listed.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {Object} the resolved field
 */
function mltField(body, ctx) {
  const unknown = Object.keys(body || {}).filter(key => !MLT_KEYS.includes(key));

  if (unknown.length) {
    throw new Refusal(`more_like_this ${unknown.sort()[0]}`);
  }

  if (!Array.isArray(body.fields) || body.fields.length !== 1) {
    throw new Refusal('more_like_this needs exactly one field');
  }

  const resolved = resolve(ctx, body.fields[0]);

  if (resolved.kind !== 'keyword' || resolved.normalizer || resolved.source.length !== 1) {
    throw new Refusal(`more_like_this on a ${resolved.normalizer ? 'normalized' : resolved.kind} field`);
  }

  if (!ctx.catalog.arrayPrefix(ctx.index) && !ctx.catalog.isTermListed(ctx.index, [resolved.key])) {
    throw new Refusal('more_like_this on a field without listed terms');
  }

  return resolved;
}

/**
 * Splits more_like_this's `like` into documents of this index (by id) and texts (terms as given).
 *
 * @param {*} like - one item or a list: a text, or `{ _index, _type, _id }`
 * @param {Object} resolved - the keyword field
 * @param {Object} ctx - translation context
 * @returns {Object} `{ likeIds, likeTexts }`
 */
function likeItems(like, resolved, ctx) {
  const likeIds = [];
  const likeTexts = [];

  [].concat(like === undefined ? [] : like).forEach(item => {
    if (typeof item === 'string') {
      likeTexts.push(keywordValue(item, resolved));
    } else if (item && typeof item === 'object' && item._id !== undefined
      && (!item._index || ctx.catalog.logicalIndex(String(item._index)) === ctx.index)) {
      likeIds.push(String(item._id));
    } else {
      throw new Refusal('more_like_this like item');
    }
  });

  return { likeIds, likeTexts };
}

/**
 * `more_like_this` on one keyword field, as Elasticsearch runs it: the terms of the like documents and texts, the
 * rarest `max_query_terms` of them, at least `minimum_should_match` of those in common, and a score adding up each
 * shared term's BM25 idf (a keyword field has no length to weigh). The reader looks up the terms and how many
 * documents hold each first (`similar`); without them the clause matches nothing. Elasticsearch picks and scores terms
 * per shard, so close scores can order a little differently: the translation is approximate.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {Object|string} `{ sql, score }`, or SQL matching nothing until the terms are looked up
 */
function moreLikeThis(body, ctx) {
  const resolved = mltField(body, ctx);
  const { likeIds, likeTexts } = likeItems(body.like, resolved, ctx);
  const request = {
    field: resolved.key,
    likeIds,
    likeTexts,
    maxQueryTerms: mltNumber(body, 'max_query_terms'),
    minTermFreq: mltNumber(body, 'min_term_freq'),
    minDocFreq: mltNumber(body, 'min_doc_freq'),
    minimumShouldMatch: body.minimum_should_match === undefined ? MLT_DEFAULTS.minimum_should_match : body.minimum_should_match,
    include: body.include === true
  };
  const key = JSON.stringify(request);
  const found = ctx.similar && ctx.similar.get(key);

  // Refuses a minimum_should_match Postgres can't follow before anything runs.
  minimumShould(request.minimumShouldMatch, 1);
  ctx.moreLikeThis.push(Object.assign({ key }, request));
  ctx.approximate = true;

  if (!found || !found.terms.length) {
    return 'FALSE';
  }

  return similarTo(ctx, resolved, found, request);
}

/**
 * The SQL of a more_like_this whose terms the reader looked up.
 *
 * @param {Object} ctx - translation context
 * @param {Object} resolved - the keyword field
 * @param {Object} found - `{ terms, weights, minimum, essential }` (reader.js)
 * @param {Object} request - the clause's options, from moreLikeThis
 * @returns {Object} `{ sql, score }`
 */
function similarTo(ctx, resolved, found, request) {
  const column = hot(ctx, sql.keywords('d.doc', resolved.source, resolved.ignoreAbove));
  const terms = ctx.param(found.terms);
  const conditions = [`${column} && ${terms}::text[]`];

  // Sharing one term is what the overlap already checks.
  if (found.minimum > 1) {
    conditions.push(`(SELECT count(*) FROM unnest(${terms}::text[]) AS m(t) WHERE m.t = ANY(${column})) >= ${ctx.param(found.minimum)}`);
  }

  // The reader's first pass looks only at documents sharing a rarer term (reader.js, searchSimilarFirst).
  if (found.essential) {
    conditions.push(`${column} && ${ctx.param(found.essential)}::text[]`);
  }

  if (!request.include && request.likeIds.length) {
    conditions.push(`d.id <> ALL(${ctx.param(request.likeIds)}::text[])`);
  }

  // The weights are numbers the reader computed, six decimals each, written in as literals: a count, which leaves the
  // score out, then binds none it never uses.
  const weights = found.weights.map(weight => Number(weight).toFixed(6)).join(',');

  return {
    sql: `(${conditions.join(' AND ')})`,
    score: `(SELECT coalesce(sum(m.w), 0) FROM unnest(${terms}::text[], ARRAY[${weights}]::float8[]) AS m(t, w) `
      + `WHERE m.t = ANY(${column}))`
  };
}

/**
 * `exists`, and `wildcard` with `*`.
 *
 * @param {string} field - dotted field
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function exists(field, ctx) {
  const resolved = resolve(ctx, field);

  switch (resolved.kind) {
    case 'unmapped':
      return 'FALSE';
    case 'id':
      return 'TRUE';
    case 'date': {
      const name = resolved.key;
      const stored = hot(ctx, sql.date(name));

      return stored === sql.date(name) ? `(d.norm->>${sql.literal(name)}) IS NOT NULL` : `${stored} IS NOT NULL`;
    }
    case 'keyword':
      if (resolved.normalizer) {
        return `search.es_exists(d.norm->${sql.literal(resolved.key)})`;
      }

      return ctx.catalog.isSingleValued(ctx.index, resolved.source)
        ? `${hot(ctx, sql.text('d.doc', resolved.source, resolved.ignoreAbove))} IS NOT NULL`
        : hot(ctx, sql.exists(resolved.source, resolved.ignoreAbove));
    case 'object':
      return objectExists(field, resolved, ctx);
    case 'dynamic':
      return hot(ctx, sql.hasValue(resolved.source));
    case 'number':
      return hot(ctx, sql.numberExists(resolved.source, resolved.type));
    case 'text':
    case 'boolean':
    case 'unknownIndex':
      return hot(ctx, sql.exists(resolved.source));
    default:
      return otherExists(resolved, ctx);
  }
}

/**
 * `exists` on a field of a type the translator doesn't compare: a value present when Elasticsearch notes every value
 * (an ip, a range, a completion), never when it notes none (a binary, by default), and refused for a type whose
 * noting the package doesn't know (a join, a percolator, a plugin's type, an alias with no field to stand for).
 *
 * @param {Object} resolved - the field
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function otherExists(resolved, ctx) {
  if (resolved.existence === 'value') {
    return hot(ctx, sql.exists(resolved.source));
  }

  if (resolved.existence === 'never') {
    return 'FALSE';
  }

  throw new Refusal(`exists on ${resolved.kind} field`);
}

/**
 * Whether a field beneath an object holds an indexed value, for `exists` on the object: a field whose values the
 * translator won't compare (an analyzer, a rounded number, an unread date format) still exists when it holds one, a
 * nested object's fields are indexed in their own documents, and a field Elasticsearch neither indexes nor keeps doc
 * values for never exists.
 *
 * @param {string} field - the field's dotted name
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function childExists(field, ctx) {
  const resolved = ctx.catalog.resolveField(ctx.index, field);

  // A type the translator doesn't compare says for itself what Elasticsearch notes (mappings.existenceOf).
  if (resolved.kind === 'nested' || !resolved.existence && resolved.indexed === false
    && (resolved.docValues === false || resolved.kind === 'text')) {
    return 'FALSE';
  }

  // A geo field is refused for queries, but holding a point is plain existence, unless an explicit null indexes its
  // null_value or a malformed point may have been left out.
  if (resolved.kind === 'geo' && resolved.nullValue === undefined && !resolved.ignoreMalformed) {
    return hot(ctx, sql.exists(resolved.source));
  }

  const where = whereRefused(resolved);

  if (where) {
    throw new Refusal(where);
  }

  return heldExists(field, resolved, ctx);
}

/**
 * Whether a field beneath an object holds a value Elasticsearch notes, once nothing refuses it: an object by its own
 * children, a type the translator doesn't compare by what Elasticsearch notes of it, a number by the values read as
 * numbers, and a field whose values the translator doesn't compare (an analyzer, an unread date format) by a value
 * held, unless Elasticsearch may have left that value out as malformed.
 *
 * @param {string} field - the field's dotted name
 * @param {Object} resolved - the field
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function heldExists(field, resolved, ctx) {
  if (resolved.kind === 'object') {
    return objectExists(field, resolved, ctx);
  }

  if (resolved.existence) {
    return otherExists(resolved, ctx);
  }

  if (resolved.kind === 'number' && !resolved.dropsUncoerced) {
    return hot(ctx, sql.numberExists(resolved.source, resolved.type));
  }

  if (!howRefused(resolved)) {
    return exists(field, ctx);
  }

  if (resolved.ignoreMalformed) {
    throw new Refusal('ignore_malformed field');
  }

  return hot(ctx, sql.exists(resolved.source, resolved.kind === 'keyword' ? resolved.ignoreAbove : undefined));
}

/**
 * `exists` on an object, as Elasticsearch 6 answers it: a field mapped beneath it, a child's multi-field included,
 * holds an indexed value. Under a
 * dynamic object a child the mapping doesn't list counts too, since Elasticsearch maps it when it first sees one; a
 * child the mapping leaves out of any other object isn't indexed, and neither is a null.
 *
 * @param {string} field - the object's dotted name
 * @param {Object} resolved - the object, from resolve()
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function objectExists(field, resolved, ctx) {
  const parts = resolved.children.concat(resolved.subfields).map(child => childExists(`${field}.${child}`, ctx));

  if (resolved.dynamic) {
    const value = sql.json('d.doc', resolved.source);

    if (resolved.templated) {
      throw new Refusal('dynamic template field');
    }

    // Objects in arrays at any depth, as Elasticsearch flattens them.
    parts.push(`EXISTS (SELECT 1 FROM jsonb_array_elements(search.es_items(${value})) AS o, jsonb_each(CASE jsonb_typeof(o) `
      + `WHEN 'object' THEN o ELSE '{}'::jsonb END) AS e WHERE e.key <> ALL(${ctx.param(resolved.children)}::text[]) `
      + 'AND search.es_has_value(e.value))');
  }

  return parts.length ? `(${parts.join(' OR ')})` : 'FALSE';
}

/**
 * `wildcard`, only as "has any value".
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function wildcard(body, ctx) {
  const { field, value } = fieldClause(body, 'wildcard', 'value');

  if (value !== '*') {
    throw new Refusal('wildcard pattern other than *');
  }

  const resolved = resolve(ctx, field);

  // `*` matches any indexed term: a text field's words, so text with none doesn't match though it exists.
  if (resolved.kind === 'text') {
    return `(length(${hot(ctx, sql.tsvector(resolved.source))}) > 0)`;
  }

  if (resolved.kind === 'keyword') {
    return exists(field, ctx);
  }

  // An object, or a field the mapping leaves out, holds no terms of its own; Elasticsearch refuses `*` on other types.
  if (resolved.kind === 'object' || resolved.kind === 'unmapped') {
    return 'FALSE';
  }

  throw new Refusal(`wildcard on ${resolved.kind} field`);
}

/**
 * A double query value's zero, by its sign, as Elasticsearch reads it: -0.0 from a string that parses to negative
 * zero (`"-0.0"`, `"-1e-400"`), else 0, since a JavaScript -0 reaches Elasticsearch as JSON's 0. Null for an integer
 * type, which has no -0, and for a value that isn't zero.
 *
 * @param {*} value - the query value
 * @param {number|string} number - from mustNumber
 * @param {string} type - the field's mapping type
 * @returns {string|null} `-0`, `0` or null
 */
function zeroOf(value, number, type) {
  if (INTEGERS.includes(type) || number !== 0) {
    return null;
  }

  return typeof value === 'string' && Object.is(Number(value), -0) ? '-0' : '0';
}

/**
 * Compares a double `n` with a zero by sign, as Elasticsearch orders -0.0 just below 0, where Postgres's double
 * precision finds the two equal: a value other than zero compares with 0 as usual, and a zero by its sign (search.es_doubles
 * keeps -0).
 *
 * @param {string} op - `=`, `>`, `>=`, `<` or `<=`
 * @param {string} zero - `-0` or `0`
 * @returns {string} SQL on `n`
 */
function zeroCompare(op, zero) {
  return `(n <> 0 AND n ${op} 0 OR n = 0 AND (CASE WHEN n::text = '-0' THEN 0 ELSE 1 END) ${op} ${zero === '-0' ? 0 : 1})`;
}

/**
 * `term` and `terms` on a numeric field: one of its values among the terms. A double's zero term compares by sign.
 *
 * @param {Object} ctx - translation context
 * @param {Object} resolved - the field
 * @param {Array} list - the terms
 * @returns {string} SQL
 */
function numberEquals(ctx, resolved, list) {
  const numbers = hot(ctx, sql.numbers(resolved.source, resolved.type));
  const read = list.map(value => {
    const number = mustNumber(value, resolved.type);

    return { number, zero: zeroOf(value, number, resolved.type) };
  });
  const others = read.filter(item => !item.zero).map(item => item.number);
  const zeros = [...new Set(read.filter(item => item.zero).map(item => item.zero))];
  const parts = (others.length ? [`${numbers} && ${ctx.param(others)}::${sql.numberType(resolved.type)}[]`] : [])
    .concat(zeros.map(zero => `EXISTS (SELECT 1 FROM unnest(${numbers}) AS n WHERE ${zeroCompare('=', zero)})`));

  return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
}

/**
 * A `range` on a numeric field: like Elasticsearch, it matches when one of the field's values is within every bound.
 * A double's bound at zero compares by sign.
 *
 * @param {Object} ctx - translation context
 * @param {Object} resolved - the field
 * @param {Object} bounds - from rangeBounds
 * @param {string[]} ops - the bounds given, e.g. `['gte', 'lt']`
 * @returns {string} SQL
 */
function numberRange(ctx, resolved, bounds, ops) {
  const conditions = ops.map(op => {
    const number = mustNumber(bounds[op], resolved.type);
    const zero = zeroOf(bounds[op], number, resolved.type);

    return zero ? zeroCompare(RANGE_OPS[op], zero) : `n ${RANGE_OPS[op]} ${ctx.param(number)}::${sql.numberType(resolved.type)}`;
  });

  return `EXISTS (SELECT 1 FROM unnest(${hot(ctx, sql.numbers(resolved.source, resolved.type))}) AS n WHERE ${conditions.join(' AND ')})`;
}

/**
 * Reads a `range` clause's bounds, turning Elasticsearch's legacy from/to form into gt, gte, lt and lte.
 *
 * @param {Object} spec - the field's range options
 * @returns {Object} the bounds and options
 */
function rangeBounds(spec) {
  const bounds = Object.assign({}, spec);
  const extra = Object.keys(bounds).filter(key => !RANGE_KEYS.includes(key));

  if (extra.length) {
    throw new Refusal(`range option ${extra.sort().join(',')}`);
  }

  if ('from' in bounds && bounds.from !== null) {
    bounds[bounds.include_lower === false ? 'gt' : 'gte'] = bounds.from;
  }
  if ('to' in bounds && bounds.to !== null) {
    bounds[bounds.include_upper === false ? 'lt' : 'lte'] = bounds.to;
  }

  return bounds;
}

/**
 * `range` on dates (with date math), numbers and keywords.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function range(body, ctx) {
  const [field, spec] = single(body, 'range');
  const resolved = resolve(ctx, field);
  const bounds = rangeBounds(spec);
  const ops = Object.keys(RANGE_OPS).filter(op => op in bounds && bounds[op] !== null && bounds[op] !== undefined);

  if (resolved.kind === 'unmapped') {
    return 'FALSE';
  }

  // With no bounds, a range matches every document holding a value, as Elasticsearch's open range does.
  if (!ops.length) {
    return exists(field, ctx);
  }

  if (resolved.kind === 'number') {
    return numberRange(ctx, resolved, bounds, ops);
  }

  if (resolved.kind === 'date') {
    return dateRange(ctx, resolved, bounds, ops);
  }

  const parts = ops.map(op => {
    if (resolved.kind === 'keyword' && !resolved.normalizer && ctx.catalog.isSingleValued(ctx.index, resolved.source)) {
      return `${hot(ctx, sql.text('d.doc', resolved.source, resolved.ignoreAbove))} COLLATE "C" ${RANGE_OPS[op]} ${ctx.param(String(bounds[op]))}`;
    }

    throw new Refusal(`range on ${resolved.kind} field`);
  });

  return `(${parts.join(' AND ')})`;
}

/**
 * `ids`.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function ids(body, ctx) {
  if (!body || !Array.isArray(body.values)) {
    throw new Refusal('malformed ids');
  }

  return body.values.length ? `d.id = ANY(${ctx.param(body.values.map(String))}::text[])` : 'FALSE';
}

/**
 * Reads `minimum_should_match`: a count, a percentage, or a negative form.
 *
 * @param {*} value - the setting
 * @param {number} count - how many should clauses there are
 * @returns {number} the clauses required
 */
function minimumShould(value, count) {
  if (typeof value === 'number') {
    return value < 0 ? Math.max(count + value, 0) : value;
  }

  const text = String(value).trim();
  const percent = /^(-?\d+)%$/.exec(text);

  if (percent) {
    const share = Number(percent[1]);
    const clauses = Math.floor(count * Math.abs(share) / 100);

    return share < 0 ? count - clauses : clauses;
  }

  if (/^-?\d+$/.test(text)) {
    return minimumShould(Number(text), count);
  }

  throw new Refusal('minimum_should_match form');
}

/**
 * Lists a bool section, which can be one clause or an array.
 *
 * @param {*} section - `must`, `filter`, `should` or `must_not`
 * @returns {Object[]} clauses
 */
function clauses(section) {
  if (section === undefined || section === null) {
    return [];
  }

  return Array.isArray(section) ? section : [section];
}

/**
 * `bool`. Elasticsearch 6: a bool in filter context, or one with no must or filter, needs one should clause to
 * match unless minimum_should_match says otherwise; a scoring bool with must or filter treats should as optional.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @param {boolean} scoring - query (true) or filter (false) context
 * @returns {Object} `{ sql, score }`
 */
function bool(body, ctx, scoring) {
  const extra = Object.keys(body || {}).filter(key => !['must', 'filter', 'should', 'must_not', 'minimum_should_match',
    'boost', '_name', 'adjust_pure_negative', 'disable_coord'].includes(key));

  if (extra.length) {
    throw new Refusal(`bool option ${extra.sort().join(',')}`);
  }

  const must = clauses(body.must).map(clause => compile(clause, ctx, scoring));
  const filter = clauses(body.filter).map(clause => compile(clause, ctx, false).sql);
  const mustNot = clauses(body.must_not).map(clause => compile(clause, ctx, false).sql);
  const shouldRaw = clauses(body.should);
  const should = shouldRaw.map(clause => compile(clause, ctx, scoring));

  const bare = bareBool(body, { must, filter, should, mustNot });

  if (bare) {
    return bare;
  }

  const required = requiredShould(body.minimum_should_match, should.length, scoring, must.length + filter.length);
  // IS NOT TRUE keeps a row whose clause is NULL (a missing field), as Elasticsearch does. Unlike NOT COALESCE, which
  // Postgres guesses at 50% each, it is estimated from the clause's statistics.
  const parts = must.map(part => part.sql).concat(filter, mustNot.map(sql => `(${sql}) IS NOT TRUE`));
  const condition = shouldCondition(should, required);

  if (condition) {
    parts.push(condition);
  }

  return {
    sql: parts.length ? `(${parts.join(' AND ')})` : 'TRUE',
    score: scoring ? boolScore(should, shouldRaw, must) : null,
    // Scores differ between matching documents when a should clause may or may not match.
    varies: scoring && (should.length > required || must.concat(should).some(part => part.varies))
  };
}

/**
 * What a bool with no must, filter or should clause matches: everything when it has no clauses at all, whatever its
 * minimum_should_match, and nothing when it has must_not clauses alone and `adjust_pure_negative: false`, as
 * Elasticsearch then adds no match-all for them to exclude from.
 *
 * @param {Object} body - the bool
 * @param {Object} clauses - `{ must, filter, should, mustNot }`, compiled
 * @returns {Object|null} the bool's translation, or null when its clauses decide
 */
function bareBool(body, { must, filter, should, mustNot }) {
  if (must.length || filter.length || should.length) {
    return null;
  }

  if (!mustNot.length) {
    return { sql: 'TRUE', score: null, varies: false };
  }

  return String(body.adjust_pure_negative) === 'false' ? { sql: 'FALSE', score: null, varies: false } : null;
}

/**
 * How many should clauses a bool requires: minimum_should_match when set, else one when Elasticsearch 6 requires
 * one (filter context, or no must or filter clause).
 *
 * @param {*} setting - minimum_should_match
 * @param {number} count - should clauses
 * @param {boolean} scoring - whether the bool is in query context
 * @param {number} others - its must and filter clauses
 * @returns {number} clauses required
 */
function requiredShould(setting, count, scoring, others) {
  const required = setting !== undefined ? minimumShould(setting, count) : Number((!scoring || !others) && count > 0);

  // Lucene matches a bool with no must or filter clause only through one of its should clauses, even when
  // minimum_should_match works out to 0.
  return !others && count > 0 ? Math.max(required, 1) : required;
}

/**
 * The condition a bool's should clauses add.
 *
 * @param {Object[]} should - compiled should clauses
 * @param {number} required - how many must match
 * @returns {string|null} SQL, or null when none is required
 */
function shouldCondition(should, required) {
  if (required > should.length) {
    // More should clauses required than given: Lucene matches nothing.
    return 'FALSE';
  }

  if (required === 1) {
    return `(${should.map(part => part.sql).join(' OR ')})`;
  }

  // Every clause required: AND keeps their indexes usable; Postgres can neither index nor estimate a counted sum.
  if (required > 1 && required === should.length) {
    return `(${should.map(part => part.sql).join(' AND ')})`;
  }

  return required > 1
    ? `((${should.map(part => `(CASE WHEN ${part.sql} THEN 1 ELSE 0 END)`).join(' + ')}) >= ${required})`
    : null;
}

/**
 * A bool's approximate score: matched should clauses add their boost, must clauses add their own score.
 *
 * @param {Object[]} should - compiled should clauses
 * @param {Object[]} shouldRaw - the raw should clauses, for boosts
 * @param {Object[]} must - compiled must clauses
 * @returns {string|null} SQL, or null when constant
 */
function boolScore(should, shouldRaw, must) {
  // A should clause adds its own score times its boost, as in Elasticsearch; one without a score counts as its boost.
  const parts = should.map((part, at) => {
    const boost = boostOf(shouldRaw[at]);

    return `(CASE WHEN ${part.sql} THEN ${part.score ? `(${part.score}) * ${boost}` : boost} ELSE 0 END)`;
  }).concat(must.filter(part => part.score).map(part => part.score));

  return parts.length ? `(${parts.join(' + ')})` : null;
}

const MULTI_MATCH_KEYS = ['query', 'fields', 'fuzziness', 'max_expansions', 'minimum_should_match', 'type', 'boost', '_name'];
// More words than a search box sends; past this the spelling lookups would cost more than the search.
const MAX_SEARCH_WORDS = 64;

/**
 * The spelling the reader looked up for a multi_match term, registering the lookup the first time.
 *
 * @param {Object} ctx - translation context
 * @param {string} field - dotted field
 * @param {string} term - the typed term, analyzed
 * @param {boolean} fuzzy - whether typos are allowed (fuzziness AUTO)
 * @returns {string|null|undefined} the word to match; null when the field holds none close enough; undefined before
 *   the lookup
 */
function spelled(ctx, field, term, fuzzy) {
  // The word list leaves out a word this long, so it can't say whether the field holds it.
  if (Buffer.byteLength(term) > lists.LONGEST_LISTED) {
    throw new Refusal('multi_match term too long to list');
  }

  const edits = fuzzy ? spelling.autoEdits(term) : 0;
  const key = JSON.stringify([field, term, edits]);

  if (!ctx.spellings.some(request => request.key === key)) {
    ctx.spellings.push({ key, field, term, edits });
  }

  return ctx.spelled ? ctx.spelled.get(key) : undefined;
}

/**
 * Reads multi_match's options, refusing what the translator doesn't run: other types, fuzziness other than AUTO
 * (which needs max_expansions 1, the closest word), and minimum_should_match other than all words.
 *
 * @param {Object} body - the clause body
 * @returns {Object} `{ text, fields, fuzzy, every }`
 */
function multiMatchOptions(body) {
  const spec = body && typeof body === 'object' ? body : {};
  const unknown = Object.keys(spec).filter(key => !MULTI_MATCH_KEYS.includes(key));
  const fuzzy = /^auto$/i.test(String(spec.fuzziness));
  const problem = [
    [unknown.length, `multi_match option ${unknown.sort().join(',')}`],
    [!['string', 'number'].includes(typeof spec.query), 'multi_match query'],
    [!Array.isArray(spec.fields) || !spec.fields.length, 'multi_match without fields'],
    [![undefined, 'best_fields'].includes(spec.type), `multi_match type ${spec.type}`],
    [spec.fuzziness !== undefined && !fuzzy && String(spec.fuzziness) !== '0', `multi_match fuzziness ${spec.fuzziness}`],
    // One expansion is "the closest word"; Elasticsearch's default, 50, would match up to 50 close words.
    [fuzzy && Number(spec.max_expansions) !== 1, 'multi_match fuzzy max_expansions other than 1'],
    [![undefined, '100%'].includes(spec.minimum_should_match), `multi_match minimum_should_match ${spec.minimum_should_match}`]
  ].find(([found]) => found);

  if (problem) {
    throw new Refusal(problem[1]);
  }

  return { text: String(spec.query), fields: spec.fields, fuzzy, every: spec.minimum_should_match === '100%' };
}

/**
 * A query's words, each as its parts: Elasticsearch's standard tokenizer keeps an apostrophe inside a word ("o'neil",
 * "it's"), while Postgres indexes the parts on either side as separate words.
 *
 * @param {string} text - what was typed
 * @returns {Array<string[]>} each word's lowercase parts, e.g. `[['o', 'neil'], ['cups']]`
 */
function searchWords(text) {
  return (values.lowerCase(text).match(/[\p{L}\p{N}]+(?:['’‘ʼ][\p{L}\p{N}]+)*/gu) || []).map(word => word.split(/['’‘ʼ]/));
}

/**
 * One field of a multi_match. A keyword field matches the whole query as one value; a text field matches its words,
 * every one or any of them, a word with an apostrophe as a phrase of its parts.
 *
 * @param {Object} ctx - translation context
 * @param {string} spec - `field` or `field^boost`
 * @param {Object} options - from multiMatchOptions
 * @returns {Object} `{ sql, boost }`
 */
function multiMatchField(ctx, spec, options) {
  const [name, weight] = String(spec).split('^');
  const boost = weight === undefined ? 1 : Number(weight);

  if (!ctx.catalog.hasWordList(ctx.index, name) || !Number.isFinite(boost)) {
    throw new Refusal(`multi_match field ${name}`);
  }

  const resolved = resolve(ctx, name);

  if (resolved.kind === 'keyword') {
    const word = spelled(ctx, name, keywordValue(options.text, resolved), options.fuzzy);

    return { sql: word ? equalsAny(ctx, name, [word]) : 'FALSE', boost };
  }

  const words = searchWords(options.text);

  if ([].concat(...words).length > MAX_SEARCH_WORDS) {
    throw new Refusal(`multi_match over ${MAX_SEARCH_WORDS} words`);
  }

  const matched = words.map(parts => parts.map(part => spelled(ctx, name, part, options.fuzzy)))
    .filter(parts => parts.every(Boolean))
    .map(parts => parts.map(part => `'${part.replace(/'/g, '\'\'')}'`))
    .map(parts => parts.length > 1 ? `(${parts.join(' <-> ')})` : parts[0]);
  const kept = [...new Set(options.every && matched.length < words.length ? [] : matched)];
  const vector = hot(ctx, sql.tsvector(resolved.source));

  return { sql: kept.length ? `${vector} @@ to_tsquery('simple', ${ctx.param(kept.join(options.every ? ' & ' : ' | '))})` : 'FALSE', boost };
}

/**
 * `multi_match` the way search boxes send it: best_fields over fields with word lists, typos corrected as fuzziness
 * AUTO with max_expansions 1 does, the closest word a field holds standing in for a word it doesn't. Matches nothing
 * until the reader has looked the spellings up. The score only approximates Elasticsearch's.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {Object} `{ sql, score }`
 */
function multiMatch(body, ctx) {
  const options = multiMatchOptions(body);
  const parts = options.fields.map(spec => multiMatchField(ctx, spec, options));
  const boost = Number.isFinite(Number(body.boost)) ? Number(body.boost) : 1;

  ctx.approximate = true;

  return {
    sql: `(${parts.map(part => part.sql).join(' OR ')})`,
    score: `(GREATEST(${parts.map(part => `CASE WHEN ${part.sql} THEN ${part.boost} ELSE 0 END`).join(', ')}) * ${boost})`
  };
}

/**
 * The boost on a clause, default 1: on the clause body (`bool`) or on its field options (`term`, `range`).
 *
 * @param {Object} clause - e.g. `{ range: { date: { gt: 'now-7d', boost: 4 } } }`
 * @returns {number} the boost
 */
function boostOf(clause) {
  const body = Object.values(clause || {})[0];
  const inner = body && typeof body === 'object' ? Object.values(body)[0] : null;
  let boost = 1;

  if (body && typeof body === 'object' && 'boost' in body) {
    boost = Number(body.boost);
  } else if (inner && typeof inner === 'object' && 'boost' in inner) {
    boost = Number(inner.boost);
  }

  return Number.isFinite(boost) ? boost : 1;
}

/**
 * The score a function_score's query gives every document, when it gives them all one: 1 with no query or a
 * match_all, times the match_all's boost.
 *
 * @param {Object} [query] - the function_score's query
 * @returns {number|null} the score, or null when documents score differently
 */
function uniformScore(query) {
  if (!query || !Object.keys(query).length) {
    return 1;
  }

  if (Object.keys(query).length !== 1 || !Object.hasOwn(query, 'match_all')) {
    return null;
  }

  const boost = query.match_all && query.match_all.boost !== undefined ? Number(query.match_all.boost) : 1;

  return Number.isFinite(boost) ? boost : null;
}

/**
 * The final score of a function_score: its functions' score combined with its query's by `boost_mode`. The
 * function_score's own boost multiplies its query's score, never its functions', as in Elasticsearch, so `replace`
 * ignores it; any mode but `replace` is exact only with a query that scores every document alike.
 *
 * @param {Object} body - the clause body
 * @param {string} functions - SQL for the functions' score
 * @returns {string} SQL for the final score
 */
function combinedScore(body, functions) {
  const mode = String(body.boost_mode || 'multiply').toLowerCase();
  const boost = body.boost === undefined ? 1 : Number(body.boost);

  if (!Number.isFinite(boost)) {
    throw new Refusal('function_score boost');
  }

  if (mode === 'replace') {
    return functions;
  }

  const base = uniformScore(body.query);

  if (base === null) {
    throw new Refusal(`function_score boost_mode ${mode} with a scoring query`);
  }

  const query = base * boost;

  switch (mode) {
    case 'multiply':
      return query === 1 ? functions : `(${query} * ${functions})`;
    case 'sum':
      return `(${query} + ${functions})`;
    case 'avg':
      return `((${query} + ${functions}) / 2.0)`;
    case 'max':
      return `GREATEST(${query}, ${functions})`;
    case 'min':
      return `LEAST(${query}, ${functions})`;
    default:
      throw new Refusal(`function_score boost_mode ${mode}`);
  }
}

/**
 * `function_score` with filter + weight functions, score_mode max and an optional min_score: the shape that ranks
 * one query's matches above another's. The result is exact, not approximate.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {Object} `{ sql, score }`
 */
function functionScore(body, ctx) {
  const extra = Object.keys(body || {}).filter(key => !['functions', 'score_mode', 'min_score', 'boost_mode', 'query', 'boost']
    .includes(key));

  if (extra.length || (body.score_mode || 'multiply') !== 'max' || !Array.isArray(body.functions)) {
    throw new Refusal('function_score shape');
  }

  const weighted = body.functions.map(fn => {
    const keys = Object.keys(fn || {});

    if (keys.some(key => key !== 'filter' && key !== 'weight') || typeof fn.weight !== 'number') {
      throw new Refusal('function_score function');
    }

    return `CASE WHEN ${fn.filter ? compile(fn.filter, ctx, false).sql : 'TRUE'} THEN ${fn.weight} END`;
  });
  const score = combinedScore(body, `COALESCE(GREATEST(${weighted.join(', ')}), 1)`);
  const parts = [];

  if (body.query) {
    parts.push(compile(body.query, ctx, true).sql);
  }
  if (typeof body.min_score === 'number') {
    parts.push(`${score} >= ${ctx.param(body.min_score)}::numeric`);
  }

  // Exact: filter weights are all Elasticsearch adds here, unlike a bool's should clauses.
  return { sql: parts.length ? `(${parts.join(' AND ')})` : 'TRUE', score, varies: true, exact: true };
}

/**
 * `constant_score`: its filter, in filter context.
 *
 * @param {Object} body - the clause body
 * @param {Object} ctx - translation context
 * @returns {Object} `{ sql, score }`
 */
function constantScore(body, ctx) {
  if (Object.keys(body || {}).some(key => key !== 'filter' && key !== 'boost')) {
    throw new Refusal('constant_score shape');
  }

  return { sql: compile(body.filter, ctx, false).sql, score: null };
}

// Leaf clauses: `(body, ctx, type) => sql`; none of them scores.
const LEAVES = {
  term: (body, ctx) => term(body, ctx),
  terms: (body, ctx) => terms(body, ctx),
  match: (body, ctx, type) => match(body, ctx, type),
  match_phrase: (body, ctx, type) => match(body, ctx, type),
  prefix: (body, ctx) => prefix(body, ctx),
  exists: (body, ctx) => exists(body && body.field, ctx),
  range: (body, ctx) => range(body, ctx),
  ids: (body, ctx) => ids(body, ctx),
  match_all: () => 'TRUE',
  wildcard: (body, ctx) => wildcard(body, ctx),
  more_like_this: (body, ctx) => moreLikeThis(body, ctx),
  multi_match: (body, ctx) => multiMatch(body, ctx)
};

/**
 * Compiles one query clause.
 *
 * @param {Object} node - e.g. `{ term: { tags: 'tv' } }`
 * @param {Object} ctx - translation context
 * @param {boolean} scoring - query (true) or filter (false) context
 * @returns {Object} `{ sql, score, varies }`
 */
function compile(node, ctx, scoring) {
  const [type, body] = single(node, 'query clause');

  if (type === 'bool') {
    return bool(body, ctx, scoring);
  }

  if (type === 'function_score') {
    return functionScore(body, ctx);
  }

  if (type === 'constant_score') {
    return constantScore(body, ctx);
  }

  if (!LEAVES[type]) {
    throw new Refusal(`query type ${type}`);
  }

  const leaf = LEAVES[type](body, ctx, type);

  // Full text ranks by relevance in query context, as Elasticsearch does; the score is Postgres's own, so it varies.
  if (typeof leaf === 'object') {
    return scoring && leaf.score ? { sql: leaf.sql, score: leaf.score, varies: true } : { sql: leaf.sql, score: null };
  }

  return { sql: leaf, score: null };
}

/**
 * Compiles the top-level query. A missing or empty one (`query: {}`, how query builders often start) matches
 * everything.
 *
 * @param {Object} [query] - body.query
 * @param {Object} ctx - translation context
 * @returns {Object} `{ sql, score, varies }`
 */
function compileTop(query, ctx) {
  return query && Object.keys(query).length ? compile(query, ctx, true) : { sql: 'TRUE', score: null, varies: false };
}

/**
 * Normalizes a sort into `[{ field, order, missing, unmappedType }]`.
 *
 * @param {*} sort - body.sort
 * @returns {Object[]} sort keys
 */
function sortKeys(sort) {
  if (sort === undefined || sort === null) {
    return [];
  }

  return (Array.isArray(sort) ? sort : [sort]).map(item => {
    if (typeof item === 'string') {
      if (item.includes(':')) {
        throw new Refusal('sort string with order');
      }

      return { field: item, order: item === '_score' ? 'desc' : 'asc' };
    }

    const keys = Object.keys(item || {});

    if (!keys.length) {
      throw new Refusal('empty sort');
    }

    // Several keys in one object sort in key order, as in Elasticsearch.
    return keys.map(field => {
      const spec = item[field];

      if (typeof spec === 'string') {
        return { field, order: spec.toLowerCase() };
      }

      const extra = Object.keys(spec || {}).filter(key => !['order', 'missing', 'unmapped_type', 'mode'].includes(key));

      if (extra.length) {
        throw new Refusal(`sort option ${extra.sort().join(',')}`);
      }

      return {
        field,
        order: String(spec.order || (field === '_score' ? 'desc' : 'asc')).toLowerCase(),
        missing: spec.missing,
        unmappedType: spec.unmapped_type,
        mode: spec.mode
      };
    });
  }).reduce((all, keys) => all.concat(keys), []);
}

/**
 * The SQL expression and kind for one sort key.
 *
 * @param {Object} key - from sortKeys
 * @param {Object} ctx - translation context
 * @param {Object} scored - the compiled top-level query
 * @returns {Object} `{ expr, kind, order, nulls }`
 */
function sortExpression(key, ctx, scored) {
  if (!['asc', 'desc'].includes(key.order)) {
    throw new Refusal('sort order');
  }

  if (key.missing !== undefined && !['_first', '_last'].includes(key.missing)) {
    throw new Refusal('sort missing value');
  }

  const nulls = key.missing === '_first' ? 'FIRST' : 'LAST';

  if (key.field === '_score') {
    if (scored.varies && !scored.exact) {
      ctx.approximate = true;
    }

    // `1::numeric`, not `1`: a bare integer in ORDER BY means "the first output column".
    return { expr: scored.score || '1::numeric', kind: 'score', order: key.order, nulls: 'LAST' };
  }

  if (key.field === '_id' || key.field === '_uid') {
    return { expr: 'd.id', kind: 'keyword', order: key.order, nulls };
  }

  return Object.assign({ order: key.order, nulls }, fieldSort(key, resolve(ctx, key.field), ctx));
}

/**
 * Which of a field's values a sort uses: the request's `mode`, else Elasticsearch's default, the smallest for asc
 * and the largest for desc.
 *
 * @param {Object} key - from sortKeys
 * @returns {Object} `{ mode, byDefault }`: the mode asked for, and the default for the order
 */
function sortMode(key) {
  const byDefault = key.order === 'desc' ? 'max' : 'min';
  const mode = key.mode === undefined || key.mode === null ? byDefault : String(key.mode).toLowerCase();

  return { mode, byDefault };
}

/**
 * The expression for sorting on a keyword or boolean field. Keywords compare byte-wise, as Elasticsearch does.
 *
 * @param {Object} key - from sortKeys
 * @param {Object} resolved - the field
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function keywordSort(key, resolved, ctx) {
  const column = resolved.normalizer ? 'd.norm' : 'd.doc';
  const source = resolved.normalizer ? [resolved.key] : resolved.source;
  // The writer already left unindexed values out of a normalized keyword.
  const ignoreAbove = resolved.normalizer ? undefined : resolved.ignoreAbove;
  const { mode } = sortMode(key);

  if (!resolved.normalizer && ctx.catalog.isSingleValued(ctx.index, source)) {
    return `${hot(ctx, sql.text(column, source, ignoreAbove))} COLLATE "C"`;
  }

  if (mode !== 'min' && mode !== 'max') {
    throw new Refusal(`sort mode ${mode}`);
  }

  return `(SELECT ${mode}(k COLLATE "C") FROM unnest(${hot(ctx, sql.keywords(column, source, ignoreAbove))}) AS k)`;
}

/**
 * The expression for sorting on a date field: its one stored date, which only the default mode matches, or the
 * smallest or largest of a field declared to hold several dates, as the sort's `mode` says.
 *
 * @param {Object} key - from sortKeys
 * @param {Object} resolved - the field
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function dateSort(key, resolved, ctx) {
  const name = resolved.key;
  const { mode, byDefault } = sortMode(key);

  if (ctx.catalog.isMultiValuedDate(ctx.index, name) && (mode === 'min' || mode === 'max')) {
    return `(SELECT ${mode}(t::bigint) FROM ${sql.dates(name)} AS t)`;
  }

  if (ctx.catalog.isMultiValuedDate(ctx.index, name) || mode !== byDefault) {
    throw new Refusal(`sort mode ${mode}`);
  }

  return hot(ctx, sql.date(name));
}

/**
 * How a sort combines a field's numbers, as its `mode` says: the smallest for asc and the largest for desc by default.
 *
 * @param {Object} key - from sortKeys
 * @param {boolean} whole - whether the field holds whole numbers, which Elasticsearch averages to a whole number,
 *   rounding halves up (Java's Math.round)
 * @param {string} value - the SQL for one value
 * @returns {string} an SQL aggregate
 */
function numberPick(key, whole, value) {
  const { mode } = sortMode(key);

  if (!['min', 'max', 'avg', 'sum'].includes(mode)) {
    throw new Refusal(`sort mode ${mode}`);
  }

  return mode === 'avg' && whole ? `floor(avg(${value}) + 0.5)` : `${mode}(${value})`;
}

/**
 * The expression for sorting on a numeric field, its values combined as the sort's `mode` says, and the cast a
 * search_after value takes to compare with it. A double's smallest and largest are the doubles Elasticsearch sorts
 * by. Its sum or average adds its exact values instead: adding doubles, Postgres raises where the sum overflows, which
 * Elasticsearch doesn't, and exact sums order differently from Elasticsearch's only where two are a rounding apart.
 *
 * @param {Object} key - from sortKeys
 * @param {Object} resolved - the field
 * @param {Object} ctx - translation context
 * @returns {Object} `{ expr, cast }`
 */
function numberSort(key, resolved, ctx) {
  const whole = INTEGERS.includes(resolved.type);
  const pick = numberPick(key, whole, 'n');
  const exact = !whole && ['sum', 'avg'].includes(sortMode(key).mode);
  const numbers = exact ? sql.exactNumbers(resolved.source) : hot(ctx, sql.numbers(resolved.source, resolved.type));

  return { expr: `(SELECT ${pick} FROM unnest(${numbers}) AS n)`, cast: `::${exact ? 'numeric' : sql.numberType(resolved.type)}` };
}

/**
 * The expression for sorting on a boolean field: Elasticsearch sorts booleans as the numbers it indexes, 1 for true
 * (or `"true"`) and 0 for false (`"false"` and `""` too), combined as the sort's `mode` says.
 *
 * @param {Object} key - from sortKeys
 * @param {Object} resolved - the field
 * @returns {string} SQL
 */
function booleanSort(key, resolved) {
  const pick = numberPick(key, true, '(k = \'true\')::int');

  return `(SELECT ${pick} FROM unnest(${sql.keywords('d.doc', resolved.source)}) AS k)`;
}

/**
 * The expression and kind for sorting on a mapped field. A keyword, a number or a declared multi-valued date with
 * several values sorts by them as the sort's `mode` says.
 *
 * @param {Object} key - from sortKeys
 * @param {Object} resolved - the field
 * @param {Object} ctx - translation context
 * @returns {Object} `{ expr, kind }`, and for a number the `cast` a search_after value takes
 */
function fieldSort(key, resolved, ctx) {
  // Elasticsearch sorts by doc values, and refuses a field without them.
  if (resolved.docValues === false) {
    throw new Refusal('sort on a field without doc values');
  }

  if (resolved.kind === 'date') {
    return { expr: dateSort(key, resolved, ctx), kind: 'date' };
  }

  if (resolved.kind === 'number') {
    return Object.assign({ kind: 'number', doubles: !INTEGERS.includes(resolved.type) }, numberSort(key, resolved, ctx));
  }

  if (resolved.kind === 'keyword') {
    return { expr: keywordSort(key, resolved, ctx), kind: 'keyword' };
  }

  if (resolved.kind === 'boolean') {
    return { expr: booleanSort(key, resolved), kind: 'boolean' };
  }

  if (resolved.kind === 'unmapped' && key.unmappedType) {
    return { expr: 'NULL', kind: 'keyword' };
  }

  throw new Refusal(`sort on ${resolved.kind} field`);
}

/**
 * A search_after value as its sort key compares it: text for a keyword, and for a boolean the 0 or 1 Elasticsearch
 * sorts by, which it also reads from `true`, `false`, `"true"` or `"false"`.
 *
 * @param {Object} sort - the sort key
 * @param {*} value - the cursor's value
 * @returns {*} the parameter
 */
function cursorValue(sort, value) {
  if (sort.kind === 'keyword') {
    return String(value);
  }

  if (sort.kind !== 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    return Math.trunc(value);
  }

  if (value === true || value === 'true') {
    return 1;
  }

  if (value === false || value === 'false') {
    return 0;
  }

  throw new Refusal('search_after value');
}

/**
 * What Elasticsearch puts in a hit's `sort` for a sort key's missing value, last ascending and last descending. A
 * double's are infinity, so a double that is Long.MAX as a JavaScript number (9223372036854775808) is a real value in
 * a cursor, not a missing one.
 *
 * @param {Object} sort - the sort key
 * @returns {Array} `[lastAscending, lastDescending]`
 */
function missingSortValues(sort) {
  return sort.doubles ? MISSING_DOUBLE : [MISSING_LAST_ASC, MISSING_LAST_DESC];
}

/**
 * Builds the search_after condition: rows strictly after the cursor in sort order, missing values last.
 *
 * @param {Object[]} sorts - from sortExpression
 * @param {Array} after - the cursor
 * @param {Object} ctx - translation context
 * @returns {string} SQL
 */
function searchAfter(sorts, after, ctx) {
  if (!Array.isArray(after) || after.length !== sorts.length || !sorts.length) {
    throw new Refusal('search_after does not match sort');
  }

  const groups = [];
  const equal = [];

  sorts.forEach((sort, at) => {
    const value = after[at];
    const missing = value === null || missingSortValues(sort).includes(value) || Boolean(sort.doubles) && Math.abs(value) === Infinity;
    const cast = sort.cast || CASTS[sort.kind] || '::numeric';

    if (sort.nulls !== 'LAST') {
      throw new Refusal('search_after with missing first');
    }

    if (missing) {
      groups.push(`(${equal.concat('FALSE').join(' AND ')})`);
      equal.push(`${sort.expr} IS NULL`);

      return;
    }

    const placeholder = `${ctx.param(cursorValue(sort, value))}${cast}`;
    const beyond = `(${sort.expr} ${sort.order === 'desc' ? '<' : '>'} ${placeholder} OR ${sort.expr} IS NULL)`;

    groups.push(`(${equal.concat(beyond).join(' AND ')})`);
    equal.push(`${sort.expr} = ${placeholder}`);
  });

  return `(${groups.join(' OR ')})`;
}

/**
 * Reads the `_source` filter from the body and the client parameters.
 *
 * @param {Object} query - the request
 * @param {Object} body - its body
 * @returns {Object} `{ enabled, includes, excludes }`
 */
function sourceFilter(query, body) {
  const spec = sourceSpec(body._source !== undefined ? body._source : query._source);

  spec.includes.push(...[].concat(query._sourceInclude || query._source_include || query._source_includes || []));
  spec.excludes.push(...[].concat(query._sourceExclude || query._source_exclude || query._source_excludes || []));

  return spec;
}

/**
 * Reads a `_source` value: false, a field, a list of fields, or `{ include(s), exclude(s) }`.
 *
 * @param {*} spec - the value
 * @returns {Object} `{ enabled, includes, excludes }`
 */
function sourceSpec(spec) {
  if (spec === false) {
    return { enabled: false, includes: [], excludes: [] };
  }

  if (typeof spec === 'string' || Array.isArray(spec)) {
    return { enabled: true, includes: [].concat(spec), excludes: [] };
  }

  if (spec && typeof spec === 'object') {
    return {
      enabled: true,
      includes: [].concat(spec.include || spec.includes || []),
      excludes: [].concat(spec.exclude || spec.excludes || [])
    };
  }

  return { enabled: true, includes: [], excludes: [] };
}

/**
 * Checks the request's keys and picks its index.
 *
 * @param {Object} catalog - the site's indices
 * @param {Object} query - the request
 * @param {string[]} bodyKeys - allowed body keys
 * @returns {Object} `{ index, table, body }`
 */
function prepare(catalog, query, bodyKeys) {
  const extra = Object.keys(query || {}).filter(key => !QUERY_KEYS.includes(key));

  if (extra.length) {
    throw new Refusal(`request parameter ${extra.sort().join(',')}`);
  }

  if (typeof query.index !== 'string' || query.index.includes(',') || query.index.includes('*')) {
    throw new Refusal('index list or pattern');
  }

  const unreadable = catalog.unreadable(query.index);

  if (unreadable) {
    throw new Refusal(unreadable);
  }

  const table = catalog.tableOf(query.index);
  const body = query.body || {};
  const bodyExtra = Object.keys(body).filter(key => !bodyKeys.includes(key));

  if (Array.isArray(body) || bodyExtra.length) {
    throw new Refusal(Array.isArray(body) ? 'msearch body' : `body key ${bodyExtra.sort().join(',')}`);
  }

  return { index: catalog.logicalIndex(query.index), table, body };
}

/**
 * A paging parameter from the body, else from the client parameters.
 *
 * @param {Object} query - the request
 * @param {Object} body - its body
 * @param {string} key - `size` or `from`
 * @returns {*} the value, or undefined
 */
function pageParam(query, body, key) {
  return body[key] !== undefined ? body[key] : query[key];
}

/**
 * Reads size and from, from the body or the client parameters.
 *
 * @param {Object} query - the request
 * @param {Object} body - its body
 * @returns {Object} `{ size, from }`
 */
function paging(query, body) {
  const size = Number(pageParam(query, body, 'size') !== undefined ? pageParam(query, body, 'size') : DEFAULT_SIZE);
  const from = Number(pageParam(query, body, 'from') || 0);

  if (!Number.isInteger(size) || size < 0 || !Number.isInteger(from) || from < 0) {
    throw new Refusal('size or from');
  }

  if (from && body.search_after !== undefined) {
    throw new Refusal('search_after with from');
  }

  return { size, from };
}

/**
 * A statement with only the parameters it uses, renumbered in order. A count leaves out what only the score reads,
 * and a should clause no one requires can leave its parameters unused; Postgres refuses to bind a parameter a
 * statement never uses.
 *
 * @param {string} statement - SQL with `$n` placeholders
 * @param {Array} params - every parameter of the translation
 * @returns {Object} `{ sql, params }`
 */
function bindOnly(statement, params) {
  // Quoted literals are skipped, so a field name holding `$1` stays as it is.
  const placeholders = /'(?:[^']|'')*'|\$(\d+)/g;
  const used = new Set();

  statement.replace(placeholders, (match, number) => {
    if (number !== undefined) {
      used.add(Number(number));
    }

    return match;
  });

  const kept = Array.from(used).sort((a, b) => a - b);
  const numbers = new Map(kept.map((number, at) => [number, at + 1]));

  return {
    sql: statement.replace(placeholders, (match, number) => number === undefined ? match : `$${numbers.get(Number(number))}`),
    params: kept.map(number => params[number - 1])
  };
}

/**
 * Translates a search.
 *
 * @param {Object} catalog - the site's indices
 * @param {Object} query - `{ index, type, body }`, as amphora-search's Elasticsearch client takes it
 * @param {Object} [options] - how to translate
 * @param {number} [options.now] - epoch ms for date math
 * @param {boolean} [options.total] - also build the count, for callers that read hits.total
 * @param {Map} [options.expansions] - the listed terms each prefix matches, by expansionKey, from the reader
 * @param {Map} [options.similar] - the terms of each more_like_this, by its request key, from the reader
 * @param {Map} [options.spelled] - the word to match for each multi_match term, from the reader
 * @returns {Object} `{ index, table, sql, params, countSql, countParams, size, from, sorts, source, approximate,
 *   unordered, scored, prefixes, moreLikeThis, spellings }`: the last three say what the reader should look up
 * @throws {Refusal} for a shape the translator does not run
 */
function translate(catalog, query, { now = Date.now(), total = true, ...lookups } = {}) {
  const { index, table, body } = prepare(catalog, query, BODY_KEYS);
  const ctx = context(catalog, index, now, lookups);
  const compiled = compileTop(body.query, ctx);
  const where = [compiled.sql];
  const rawSort = body.sort !== undefined ? body.sort : query.sort;
  const keys = sortKeys(rawSort);
  const sorts = (keys.length ? keys : [{ field: '_score', order: 'desc' }]).map(key => sortExpression(key, ctx, compiled));
  const { size, from } = paging(query, body);

  if (body.search_after !== undefined) {
    where.push(searchAfter(sorts, body.search_after, ctx));
  }

  const whereSql = where.join(' AND ');
  const scored = !keys.length || keys.some(key => key.field === '_score');
  // Under a field sort Elasticsearch returns no score, so none is computed for every match.
  const scoreSelect = compiled.score && scored ? `, ${compiled.score} AS _score` : ', NULL::numeric AS _score';
  const sortSelect = sorts.map((sort, at) => `, ${sort.expr} AS _s${at}`).join('');
  const orderBy = sorts.map(sort => `${sort.expr} ${sort.order.toUpperCase()} NULLS ${sort.nulls}`).concat('d.id ASC').join(', ');
  const search = bindOnly(`SELECT d.id, d.doc${scoreSelect}${sortSelect} FROM ${table} AS d WHERE ${whereSql} ORDER BY ${orderBy} `
    + `LIMIT ${ctx.param(size)} OFFSET ${ctx.param(from)}`, ctx.params);
  const count = bindOnly(`SELECT count(*)::bigint AS total FROM ${table} AS d WHERE ${compiled.sql}`, ctx.params);

  return {
    index,
    table,
    sql: search.sql,
    params: search.params,
    countSql: total ? count.sql : null,
    countParams: count.params,
    size,
    from,
    sorts,
    explicitSort: Boolean(keys.length),
    source: sourceFilter(query, body),
    approximate: ctx.approximate,
    // Elasticsearch breaks ties in an order Postgres cannot reproduce; the comparison allows for it.
    unordered: !keys.length && !compiled.varies,
    scored,
    prefixes: ctx.prefixes,
    moreLikeThis: ctx.moreLikeThis,
    spellings: ctx.spellings
  };
}

/**
 * Translates a count.
 *
 * @param {Object} catalog - the site's indices
 * @param {Object} query - `{ index, type, body: { query } }`
 * @param {Object} [options] - how to translate
 * @param {number} [options.now] - epoch ms for date math
 * @param {Map} [options.expansions] - the listed terms each prefix matches, from the reader
 * @param {Map} [options.similar] - the terms of each more_like_this, from the reader
 * @param {Map} [options.spelled] - the word to match for each multi_match term, from the reader
 * @returns {Object} `{ index, table, sql, params, prefixes, moreLikeThis, spellings }`
 * @throws {Refusal} for a shape the translator does not run
 */
function translateCount(catalog, query, { now = Date.now(), ...lookups } = {}) {
  const { index, table, body } = prepare(catalog, query, COUNT_BODY_KEYS);
  const ctx = context(catalog, index, now, lookups);
  const compiled = compileTop(body.query, ctx);
  const count = bindOnly(`SELECT count(*)::bigint AS total FROM ${table} AS d WHERE ${compiled.sql}`, ctx.params);

  return {
    index,
    table,
    sql: count.sql,
    params: count.params,
    prefixes: ctx.prefixes,
    moreLikeThis: ctx.moreLikeThis,
    spellings: ctx.spellings
  };
}

/**
 * Whether the translator would run a request, and why not.
 *
 * @param {Object} catalog - the site's indices
 * @param {Object} query - the request
 * @param {string} [op] - `search` or `count`
 * @returns {Object} `{ supported, reason }`
 */
function check(catalog, query, op = 'search') {
  try {
    if (op === 'count') {
      translateCount(catalog, query);
    } else {
      translate(catalog, query, { total: false });
    }

    return { supported: true, reason: null };
  } catch (err) {
    if (err.refused) {
      return { supported: false, reason: err.reason };
    }

    return { supported: false, reason: `error: ${err.message}` };
  }
}

/**
 * The translator for a site's indices.
 *
 * @param {Object} catalog - the site's indices (catalog.js)
 * @returns {Object} `{ translate, translateCount, check }`, each taking the request and options
 */
function create(catalog) {
  return {
    translate: (query, options) => translate(catalog, query, options),
    translateCount: (query, options) => translateCount(catalog, query, options),
    check: (query, op) => check(catalog, query, op)
  };
}

module.exports.create = create;
module.exports.Refusal = Refusal;
module.exports.translate = translate;
module.exports.translateCount = translateCount;
module.exports.check = check;
module.exports.sortKeys = sortKeys;
module.exports.minimumShould = minimumShould;
module.exports.expansionKey = expansionKey;
module.exports.tokens = tokens;
module.exports.MISSING_LAST_ASC = MISSING_LAST_ASC;
module.exports.MISSING_LAST_DESC = MISSING_LAST_DESC;
module.exports.missingSortValues = missingSortValues;
