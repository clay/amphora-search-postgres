'use strict';

/**
 * The indices a site copies into Postgres, compiled once: each one's table, mapping, single-valued keyword fields,
 * stored columns and document source, and the names Elasticsearch knows them by.
 *
 * An index's options:
 *   mapping       its Elasticsearch mapping, as amphora-search reads it (mappings.readMappings)
 *   singleValued  keyword fields that never hold an array, compared as plain text (an index on `doc->>'field'`
 *                 serves them)
 *   multiValuedDates  date fields that can hold several dates; the writer keeps every one and queries read them all
 *                 (other date fields keep their first date, which an index or a stored column can serve)
 *   columns       stored columns (columns.js)
 *   arrayPrefix   false refuses `prefix` on multi-valued keyword fields, which no index serves on a big table
 *   dateField     the date field that orders documents newest first; `date` when the mapping has one
 *   source        the site's document builder, for backfills and repairs (backfill.js)
 */

const mappings = require('./mappings');
const columns = require('./columns');
const lists = require('./lists');
const sql = require('./sql');
const values = require('./values');

const NAME = /^[a-z][a-z0-9_-]*$/;
// The longest name the package builds from an index's table alone, `<table>_written_at_idx`, then fits in the 63 bytes
// Postgres keeps of a name. A longer table name would be cut short, and two indices could share one table.
const LONGEST_NAME = sql.NAME_BYTES - '_written_at_idx'.length;
// Tables the package keeps in the search schema for itself, which no index's table may be.
const RESERVED_TABLES = ['search.package_migrations', 'search.schema_migrations', 'search.deletions', 'search.terms',
  'search.words', 'search.lists', 'search.long_terms'];
// The other relations the package builds in the search schema for itself: its tables' primary keys, and its indexes.
const PACKAGE_RELATIONS = RESERVED_TABLES.map(table => `${table.replace(/^search\./, '')}_pkey`)
  .concat(['terms_prefix_idx', 'deletions_table_name_deleted_at_idx']);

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

  if (name.length > LONGEST_NAME) {
    throw new Error(`Index name ${name}: use at most ${LONGEST_NAME} characters, so Postgres keeps its table's names whole`);
  }

  const mapping = options.mapping ? mappings.compile(options.mapping) : null;
  const singleValued = (options.singleValued || []).slice();

  singleValued.forEach(field => {
    const resolved = mappings.resolveField(mapping, field);

    if (resolved.kind !== 'keyword' || resolved.normalizer || resolved.source.length !== 1) {
      throw new Error(`${name}: singleValued ${field} must be a top-level keyword field without a normalizer`);
    }
  });

  const multiValuedDates = (options.multiValuedDates || []).slice();

  multiValuedDates.forEach(field => {
    if (mappings.resolveField(mapping, field).kind !== 'date') {
      throw new Error(`${name}: multiValuedDates ${field} must be a date field`);
    }
  });

  const declared = (options.columns || []).map(declaration => columns.declare({ name, mapping, singleValued, multiValuedDates },
    declaration));
  const derived = mappings.derivedFields(mapping);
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
    derived: { dates: derived.dates.map(date => Object.assign({ all: multiValuedDates.includes(date.field) }, date)),
      normalized: derived.normalized },
    singleValued,
    multiValuedDates,
    columns: declared,
    exprs,
    flags,
    arrayPrefix: options.arrayPrefix !== false,
    termLists: termListsOf(name, mapping, options.termLists),
    wordLists: wordListsOf(name, mapping, options.wordLists),
    indexedFlags: indexedFlagsOf(name, mapping, options.indexedFlags, flags),
    dateField: dateFieldOf({ name, mapping, multiValuedDates }, options.dateField),
    source: options.source || null
  };
}

/**
 * The fields whose terms an index lists in search.terms (lib/lists.js): top-level keyword fields without a normalizer.
 *
 * @param {string} name - the index
 * @param {Object|null} mapping - its compiled mapping
 * @param {string[]} [fields] - the site's `termLists`
 * @returns {string[]} the fields
 */
function termListsOf(name, mapping, fields = []) {
  fields.forEach(field => {
    const resolved = mappings.resolveField(mapping, field);

    if (resolved.kind !== 'keyword' || resolved.normalizer || resolved.source.length !== 1) {
      throw new Error(`${name}: termLists ${field} must be a top-level keyword field without a normalizer`);
    }
  });

  return fields.slice();
}

/**
 * The fields whose words an index lists in search.words (lib/lists.js), for multi_match: text or keyword fields.
 *
 * @param {string} name - the index
 * @param {Object|null} mapping - its compiled mapping
 * @param {string[]} [fields] - the site's `wordLists`
 * @returns {string[]} the fields
 */
function wordListsOf(name, mapping, fields = []) {
  fields.forEach(field => {
    const { kind } = mappings.resolveField(mapping, field);

    if (kind !== 'text' && kind !== 'keyword') {
      throw new Error(`${name}: wordLists ${field} must be a text or keyword field`);
    }
  });

  return fields.slice();
}

/**
 * The flag objects an index queries through a GIN index on their true keys rather than a stored column: top-level
 * objects without a flags column.
 *
 * @param {string} name - the index
 * @param {Object|null} mapping - its compiled mapping
 * @param {string[]} [fields] - the site's `indexedFlags`
 * @param {Object} stored - the flags columns declared, by field
 * @returns {string[]} the fields
 */
function indexedFlagsOf(name, mapping, fields = [], stored = {}) {
  fields.forEach(field => {
    const resolved = mappings.resolveField(mapping, field);

    if (!['object', 'dynamic'].includes(resolved.kind) || resolved.source.length !== 1 || stored[field]) {
      throw new Error(`${name}: indexedFlags ${field} must be a top-level object without a flags column`);
    }
  });

  return fields.slice();
}

/**
 * The date field that orders an index newest first: one date per document.
 *
 * @param {Object} index - `{ name, mapping, multiValuedDates }`
 * @param {string} [chosen] - the site's choice
 * @returns {string|null} the field, or null when there is none
 */
function dateFieldOf({ name, mapping, multiValuedDates }, chosen) {
  const field = chosen || 'date';
  const resolved = mappings.resolveField(mapping, field);
  const usable = resolved.kind === 'date' && !multiValuedDates.includes(field) && values.canReadFormat(resolved.format);

  if (chosen && !usable) {
    throw new Error(`${name}: dateField ${chosen} must be a date field holding one date, in a format the engine reads`);
  }

  return usable ? field : null;
}

/**
 * Refuses two indices whose names make the same table, which would mix their documents (`-` becomes `_`, so
 * `news-items` and `news_items` would both be `search.news_items`), and an index whose table the package keeps for
 * itself.
 *
 * @param {Map} entries - index name -> compiled index
 */
function refuseSharedTables(entries) {
  const owners = new Map();

  entries.forEach((entry, name) => {
    if (RESERVED_TABLES.includes(entry.table)) {
      throw new Error(`Index ${name} would use the table ${entry.table}, which the package keeps for itself; rename it`);
    }

    if (owners.has(entry.table)) {
      throw new Error(`Indices ${owners.get(entry.table)} and ${name} would share the table ${entry.table}; rename one`);
    }

    owners.set(entry.table, name);
  });
}

/**
 * The relations the package builds for an index besides its table, all in the search schema: the table's primary key
 * and `written_at` index, an index per declared column, one per indexed flag, and the trigram index of each
 * word-listed field.
 *
 * @param {Object} entry - a compiled index
 * @returns {string[]} their names
 */
function relationsOf(entry) {
  const base = entry.table.replace(/^search\./, '');

  return [`${base}_pkey`, `${base}_written_at_idx`]
    .concat(entry.columns.map(column => columns.indexName(entry.table, column)).filter(Boolean))
    .concat(entry.indexedFlags.map(field => columns.flagIndexName(entry.table, field)))
    .concat(entry.wordLists.map(field => lists.wordIndexName(entry, field)));
}

/**
 * Refuses two relations of one name in the search schema, where Postgres names tables and indexes from one set: an
 * index's table named like an index the package builds (`articles_written_at_idx`), two indexes it builds named alike
 * (a column `b_c` of `a` and `c` of `a_b`), or either named like one the package keeps for itself. Postgres would
 * build the first and skip the second, leaving the migration runner to fail or a query without its index.
 *
 * @param {Map} entries - index name -> compiled index
 */
function refuseSharedRelations(entries) {
  const owners = new Map(PACKAGE_RELATIONS.map(relation => [relation, 'the package itself']));

  entries.forEach((entry, name) => {
    const table = entry.table.replace(/^search\./, '');

    if (owners.has(table)) {
      throw new Error(`Index ${name} would use the table ${entry.table}, a name ${owners.get(table)} gives an index; rename it`);
    }

    owners.set(table, `the table of index ${name}`);
  });

  entries.forEach((entry, name) => relationsOf(entry).forEach(relation => {
    if (owners.has(relation)) {
      throw new Error(`Index ${name} would build ${relation}, a name ${owners.get(relation)} already has; rename one`);
    }

    owners.set(relation, `index ${name}`);
  }));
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

  refuseSharedTables(entries);
  refuseSharedRelations(entries);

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
   * Why Postgres can't answer reads on an index: it isn't copied, or its mapping turns off or filters the `_source`
   * Elasticsearch stores and answers with (mappings.js), where the copy keeps the whole document.
   *
   * @param {string} name - index or alias, prefixed or not
   * @returns {string|null} the refusal reason, or null when Postgres can answer
   */
  function unreadable(name) {
    const found = entry(name);

    if (!found) {
      return 'index not copied';
    }

    return found.mapping && found.mapping.sourceLimit ? `mapping _source ${found.mapping.sourceLimit}` : null;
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
   * Whether a date field is declared to hold several dates.
   *
   * @param {string} index - a logical index
   * @param {string} field - the date field's path, e.g. `date`
   * @returns {boolean} true when the writer keeps every date
   */
  function isMultiValuedDate(index, field) {
    const found = entries.get(index);

    return Boolean(found) && found.multiValuedDates.includes(field);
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

    if (!found) {
      return null;
    }

    return found.flags[name] || (found.indexedFlags.includes(name) ? sql.flags([name]) : null);
  }

  return {
    prefix,
    names: () => Array.from(entries.keys()),
    entries: () => Array.from(entries.values()),
    entry,
    logicalIndex,
    prefixed,
    unreadable,
    tableOf,
    resolveField,
    derivedFields,
    isSingleValued,
    isMultiValuedDate,
    column,
    flagColumn,
    arrayPrefix: index => !entries.has(index) || entries.get(index).arrayPrefix,
    termLists: index => entries.has(index) ? entries.get(index).termLists : [],
    isTermListed: (index, source) => source.length === 1 && entries.has(index) && entries.get(index).termLists.includes(source[0]),
    hasWordList: (index, field) => entries.has(index) && entries.get(index).wordLists.includes(field),
    dateField: index => entries.has(index) ? entries.get(index).dateField : null,
    source: index => entries.has(index) ? entries.get(index).source : null
  };
}

module.exports.create = create;
