'use strict';

/**
 * The indices a site copies into Postgres, compiled once: each one's table, mapping, single-valued keyword fields,
 * stored columns and document source, and the names Elasticsearch knows them by.
 *
 * An index's options:
 *   mapping       its Elasticsearch mapping, as amphora-search reads it (mappings.readMappings)
 *   singleValued  keyword fields that never hold an array, compared as plain text (an index on `doc->>'field'`
 *                 serves them)
 *   columns       stored columns (columns.js)
 *   arrayPrefix   false refuses `prefix` on multi-valued keyword fields, which no index serves on a big table
 *   dateField     the date field that orders documents newest first; `date` when the mapping has one
 *   source        the site's document builder, for backfills and repairs (backfill.js)
 */

const mappings = require('./mappings');
const columns = require('./columns');

const NAME = /^[a-z][a-z0-9_-]*$/;

/**
 * Compiles one index's options.
 *
 * @param {string} name - the index name, without prefix
 * @param {Object} options - see the module comment
 * @returns {Object} the compiled index
 */
function compileIndex(name, options) {
  if (!NAME.test(name)) {
    throw new Error(`Index name ${name}: use lowercase letters, digits, - and _, starting with a letter`);
  }

  const mapping = options.mapping ? mappings.compile(options.mapping) : null;
  const singleValued = (options.singleValued || []).slice();

  singleValued.forEach(field => {
    const resolved = mappings.resolveField(mapping, field);

    if (resolved.kind !== 'keyword' || resolved.normalizer || resolved.source.length !== 1) {
      throw new Error(`${name}: singleValued ${field} must be a top-level keyword field without a normalizer`);
    }
  });

  const declared = (options.columns || []).map(declaration => columns.declare({ name, mapping, singleValued }, declaration));
  const byName = new Set();
  const exprs = {};
  const flags = {};

  declared.forEach(column => {
    if (byName.has(column.name)) {
      throw new Error(`${name}: two declarations make column ${column.name}`);
    }

    byName.add(column.name);

    if (column.as === 'flags') {
      flags[column.field] = `d.${column.name}`;
    } else {
      exprs[column.expr] = `d.${column.name}`;
    }
  });

  return {
    name,
    table: `search.${name.replace(/-/g, '_')}`,
    mapping,
    derived: mappings.derivedFields(mapping),
    singleValued,
    columns: declared,
    exprs,
    flags,
    arrayPrefix: options.arrayPrefix !== false,
    dateField: dateFieldOf(name, mapping, options.dateField),
    source: options.source || null
  };
}

/**
 * The date field that orders an index newest first.
 *
 * @param {string} name - the index name
 * @param {Object|null} mapping - the compiled mapping
 * @param {string} [chosen] - the site's choice
 * @returns {string|null} the field, or null when there is none
 */
function dateFieldOf(name, mapping, chosen) {
  const field = chosen || 'date';
  const isDate = mappings.resolveField(mapping, field).kind === 'date';

  if (chosen && !isDate) {
    throw new Error(`${name}: dateField ${chosen} is not a date field in the mapping`);
  }

  return isDate ? field : null;
}

/**
 * Compiles a site's indices.
 *
 * @param {Object} [options] - the site's index options
 * @param {Object} [options.indices] - index name -> options (see the module comment)
 * @param {string} [options.prefix] - the prefix amphora-search puts before index names (its ELASTIC_PREFIX)
 * @returns {Object} the catalog
 */
function create({ indices = {}, prefix = '' } = {}) {
  const entries = new Map(Object.keys(indices).map(name => [name, compileIndex(name, indices[name] || {})]));

  /**
   * Turns an Elasticsearch index or alias name into the logical index: no prefix, no `_v1` suffix.
   *
   * @param {string} name - e.g. `branch_articles` or `articles_v1`
   * @returns {string} e.g. `articles`
   */
  function logicalIndex(name) {
    const start = prefix ? `${prefix}_` : '';
    const bare = start && name.startsWith(start) ? name.slice(start.length) : name;

    return bare.replace(/_v\d+$/, '');
  }

  /**
   * The compiled index for a name.
   *
   * @param {string} name - index or alias, prefixed or not
   * @returns {Object|null} the compiled index, or null when not copied
   */
  function entry(name) {
    return entries.get(logicalIndex(String(name))) || null;
  }

  /**
   * The name Elasticsearch knows an index by, the way amphora-search's indexWithPrefix builds it.
   *
   * @param {string} index - a logical index
   * @returns {string} the prefixed name
   */
  function prefixed(index) {
    return prefix ? `${prefix}_${logicalIndex(index)}` : logicalIndex(index);
  }

  /**
   * The table holding an index, if it is copied.
   *
   * @param {string} name - index or alias, prefixed or not
   * @returns {string|null} e.g. `search.articles`
   */
  function tableOf(name) {
    const found = entry(name);

    return found ? found.table : null;
  }

  /**
   * Describes how Elasticsearch indexes a field of an index.
   *
   * @param {string} index - a logical index
   * @param {string} field - a dotted field
   * @returns {Object} from mappings.resolveField
   */
  function resolveField(index, field) {
    const found = entries.get(index);

    return mappings.resolveField(found ? found.mapping : null, field);
  }

  /**
   * The dates and normalized keywords the writer precomputes for an index.
   *
   * @param {string} index - a logical index
   * @returns {Object} `{ dates, normalized }`
   */
  function derivedFields(index) {
    const found = entries.get(index);

    return found ? found.derived : { dates: [], normalized: [] };
  }

  /**
   * Whether a keyword field is declared single-valued.
   *
   * @param {string} index - a logical index
   * @param {string[]} source - path segments
   * @returns {boolean} true for a top-level single-valued field
   */
  function isSingleValued(index, source) {
    const found = entries.get(index);

    return Boolean(found) && source.length === 1 && found.singleValued.includes(source[0]);
  }

  /**
   * The stored column holding an expression, when the index declares one.
   *
   * @param {string} index - a logical index
   * @param {string} expr - an expression from sql.js
   * @returns {string} the column, or the expression unchanged
   */
  function column(index, expr) {
    const found = entries.get(index);

    return found && found.exprs[expr] || expr;
  }

  /**
   * The stored column of true keys for a flag object.
   *
   * @param {string} index - a logical index
   * @param {string} name - the object's field
   * @returns {string|null} the column, or null when there is none
   */
  function flagColumn(index, name) {
    const found = entries.get(index);

    return found && found.flags[name] || null;
  }

  return {
    prefix,
    names: () => Array.from(entries.keys()),
    entries: () => Array.from(entries.values()),
    entry,
    logicalIndex,
    prefixed,
    tableOf,
    resolveField,
    derivedFields,
    isSingleValued,
    column,
    flagColumn,
    arrayPrefix: index => !entries.has(index) || entries.get(index).arrayPrefix,
    dateField: index => entries.has(index) ? entries.get(index).dateField : null,
    source: index => entries.has(index) ? entries.get(index).source : null
  };
}

module.exports.create = create;
