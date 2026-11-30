'use strict';

/**
 * The SQL expressions the translator reads fields with. Stored columns are declared as exactly these expressions
 * (columns.js), so a column and the expression it replaces always give the same answer.
 *
 * Rows are aliased `d`: `d.doc` is the document as Elasticsearch stores it, `d.norm` what the writer precomputes.
 */

const crypto = require('crypto');
const { INTEGERS } = require('./mappings');

// Postgres keeps a name's first 63 bytes and drops the rest, so two longer names that begin alike would be one.
const NAME_BYTES = 63;

/**
 * A name for an index the package builds, as Postgres keeps it: the name itself when it fits in 63 bytes, else its
 * first 54 characters and 8 hex digits of its hash, so two long names that begin alike stay apart. The names the
 * package builds are ASCII, one byte a character.
 *
 * @param {string} name - e.g. `articles_f_tags_idx`
 * @returns {string} at most 63 characters
 */
function identifier(name) {
  return name.length <= NAME_BYTES ? name : `${name.slice(0, NAME_BYTES - 9)}_${crypto.createHash('sha256').update(name).digest('hex').slice(0, 8)}`;
}

/**
 * Quotes a string as an SQL literal.
 *
 * @param {string} value - any string
 * @returns {string} the literal
 */
function literal(value) {
  return `'${String(value).replace(/'/g, '\'\'')}'`;
}

/**
 * The JSON value at a path in a row's column. A longer path goes through arrays of objects, as Elasticsearch flattens
 * them, and gives every value found as one array.
 *
 * @param {string} column - `d.doc` or `d.norm`
 * @param {string[]} source - path segments
 * @returns {string} an SQL expression of type jsonb
 */
function json(column, source) {
  if (source.length === 1) {
    return `${column}->${literal(source[0])}`;
  }

  return `search.es_values(${column}, ARRAY[${source.map(literal).join(', ')}])`;
}

/**
 * The text value at a path, for single-valued fields.
 *
 * @param {string} column - `d.doc` or `d.norm`
 * @param {string[]} source - path segments
 * @param {number} [ignoreAbove] - the field's ignore_above: a longer value reads as NULL, being unindexed
 * @returns {string} an SQL expression of type text
 */
function text(column, source, ignoreAbove) {
  const value = source.length === 1
    ? `(${column}->>${literal(source[0])})`
    : `(${column} #>> ARRAY[${source.map(literal).join(', ')}])`;

  return Number.isInteger(ignoreAbove) ? `search.es_keyword_up_to(${value}, ${ignoreAbove})` : value;
}

/**
 * The keywords at a path, as text[].
 *
 * @param {string} column - `d.doc` or `d.norm`
 * @param {string[]} source - path segments
 * @param {number} [ignoreAbove] - the field's ignore_above: longer values are left out, being unindexed
 * @returns {string} an SQL expression of type text[]
 */
function keywords(column, source, ignoreAbove) {
  return Number.isInteger(ignoreAbove)
    ? `search.es_keywords_up_to(${json(column, source)}, ${ignoreAbove})`
    : `search.es_keywords(${json(column, source)})`;
}

/**
 * The numbers at a path, as Elasticsearch indexes a numeric field: strings it coerces (`"5.0"`) included, fractions
 * truncated for an integer type and values beyond its bounds left out, and a double's values read as the doubles
 * Elasticsearch keeps.
 *
 * @param {string[]} source - path segments
 * @param {string} [type] - the mapping type, e.g. `integer` or `double`
 * @returns {string} an SQL expression of type numeric[] for an integer type, float8[] for a double (see numberType)
 */
function numbers(source, type) {
  return INTEGERS.includes(type) ? `search.es_integers(${json('d.doc', source)}, ${literal(type)})` : `search.es_doubles(${json('d.doc', source)})`;
}

/**
 * Whether a numeric field holds a value Elasticsearch indexes: one it reads as a number. A value it can't read, which
 * it leaves out under ignore_malformed (or refuses the document for), doesn't count.
 *
 * @param {string[]} source - path segments
 * @param {string} [type] - the mapping type
 * @returns {string} an SQL expression of type boolean
 */
function numberExists(source, type) {
  return `(cardinality(${numbers(source, type)}) > 0)`;
}

/**
 * A double field's numbers exactly as written, strings Elasticsearch coerces included, for adding them, since
 * Postgres raises where a sum of doubles overflows. A value Java reads as infinite is left out, as search.es_doubles
 * leaves it out: Elasticsearch refuses it, or under ignore_malformed indexes the field without it.
 *
 * @param {string[]} source - path segments
 * @returns {string} an SQL expression of type numeric[]
 */
function exactNumbers(source) {
  return `ARRAY(SELECT n FROM unnest(search.es_numbers(${json('d.doc', source)})) AS n WHERE abs(n) < 2::numeric ^ 1024 - 2::numeric ^ 970)`;
}

/**
 * The SQL type a numeric field's values compare as: numeric for an integer type, which reads a whole number exactly as
 * Elasticsearch reads a long, and float8 for a double, which compares as the doubles Elasticsearch keeps.
 *
 * @param {string} [type] - the mapping type
 * @returns {string} `numeric` or `float8`
 */
function numberType(type) {
  return INTEGERS.includes(type) ? 'numeric' : 'float8';
}

/**
 * A precomputed date as epoch milliseconds.
 *
 * @param {string} field - the mapped date field, e.g. `date`
 * @returns {string} an SQL expression of type bigint
 */
function date(field) {
  return `((d.norm->>${literal(field)})::bigint)`;
}

/**
 * Every date of a date field that can hold several, one text row each (read as `t::bigint`). A row written before
 * the field was declared holds one date, which reads the same way.
 *
 * @param {string} field - the mapped date field, e.g. `eventDates`
 * @returns {string} an SQL set-returning expression
 */
function dates(field) {
  const value = `d.norm->${literal(field)}`;

  return `jsonb_array_elements_text(CASE jsonb_typeof(${value}) WHEN 'array' THEN ${value} ELSE jsonb_build_array(${value}) END)`;
}

/**
 * The full-text form of an analyzed field, with Postgres's `simple` configuration and a gap between array values,
 * as Elasticsearch keeps one.
 *
 * @param {string[]} source - path segments
 * @returns {string} an SQL expression of type tsvector
 */
function tsvector(source) {
  return `search.es_tsvector(${json('d.doc', source)})`;
}

/**
 * Whether the value at a path holds anything Elasticsearch indexes, at any depth: for `exists` under a dynamic object.
 *
 * @param {string[]} source - path segments
 * @returns {string} an SQL expression of type boolean
 */
function hasValue(source) {
  return `search.es_has_value(${json('d.doc', source)})`;
}

/**
 * The true keys of a flag object at a path, also inside an array of objects, as an indexed flag reads them.
 *
 * @param {string[]} source - path segments
 * @returns {string} an SQL expression of type text[]
 */
function flags(source) {
  return `search.es_flags(${json('d.doc', source)})`;
}

/**
 * Whether Elasticsearch's `exists` matches the value at a path.
 *
 * @param {string[]} source - path segments
 * @param {number} [ignoreAbove] - a keyword's ignore_above: only a value Elasticsearch indexes counts
 * @returns {string} an SQL expression of type boolean
 */
function exists(source, ignoreAbove) {
  return Number.isInteger(ignoreAbove)
    ? `(cardinality(${keywords('d.doc', source, ignoreAbove)}) > 0)`
    : `search.es_exists(${json('d.doc', source)})`;
}

/**
 * The keys of a flag object whose value is true, for `term: { "flags.key": true }`.
 *
 * @param {string[]} source - path segments of the object
 * @returns {string} an SQL expression of type text[]
 */
function trueKeys(source) {
  // search.es_true_keys reads an array of objects as search.es_flags does (migration 017).
  return `search.es_true_keys(${json('d.doc', source)})`;
}

/**
 * An expression as a table definition spells it: without the row alias.
 *
 * @param {string} expr - an expression from this module
 * @returns {string} the expression on `doc` and `norm`
 */
function unaliased(expr) {
  return expr.replace(/\bd\.(doc|norm)\b/g, '$1');
}

module.exports.NAME_BYTES = NAME_BYTES;
module.exports.identifier = identifier;
module.exports.literal = literal;
module.exports.json = json;
module.exports.text = text;
module.exports.keywords = keywords;
module.exports.numbers = numbers;
module.exports.exactNumbers = exactNumbers;
module.exports.numberExists = numberExists;
module.exports.numberType = numberType;
module.exports.date = date;
module.exports.dates = dates;
module.exports.tsvector = tsvector;
module.exports.exists = exists;
module.exports.flags = flags;
module.exports.hasValue = hasValue;
module.exports.trueKeys = trueKeys;
module.exports.unaliased = unaliased;
