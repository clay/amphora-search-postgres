'use strict';

/**
 * Stored columns, declared per index instead of written by hand. A declaration names a field; this module works
 * out the expression the translator computes for it, the column's name and type, the migration that adds it, and
 * checks a site's migrations against the declarations, so a column can only ever hold what the translator would
 * have computed.
 *
 * In an index's `columns`:
 *   'date'                                              the field's value, by its mapped kind
 *   { field: 'authors.normalized', column: 'f_authors' } the same, with a chosen column name
 *   { field: 'syndicatedUrl', as: 'exists' }            whether the field has a value
 *   { field: 'flags', as: 'flags' }                     the keys of a flag object that are true
 */

const sql = require('./sql');
const values = require('./values');
const { resolveField, ROUNDED_NUMBERS } = require('./mappings');

const IDENTIFIER = /^[a-z_][a-z0-9_]*$/;
// The columns every index's table has (migration 002), which no declared column may be named.
const BASE_COLUMNS = ['id', 'doc', 'norm', 'written_at'];
// The column types a generated migration indexes; a boolean column gets no index.
const INDEXED_TYPES = ['bigint', 'text', 'text[]', 'numeric[]', 'float8[]', 'tsvector'];
const EXISTS_KINDS = ['text', 'number', 'boolean', 'dynamic'];

/**
 * Turns a field name into the snake_case a column name uses.
 *
 * @param {string} field - e.g. `publishTime` or `authors.normalized`
 * @returns {string} e.g. `publish_time` or `authors_normalized`
 */
function snake(field) {
  return field.replace(/([a-z0-9])([A-Z])/g, '$1_$2').replace(/[^A-Za-z0-9]+/g, '_').toLowerCase();
}

/**
 * The value column of a field: the expression the translator compares, filters or sorts it by.
 *
 * @param {Object} resolved - from mappings.resolveField
 * @param {string} field - the declared field
 * @param {boolean|string} single - true when the field is declared single-valued, `several` for a multi-valued date
 * @returns {Object} `{ type, expr, name }`
 */
function valueColumn(resolved, field, single) {
  const { kind, source } = resolved;

  if (kind === 'date') {
    return dateColumn(resolved, field, single);
  }

  if (kind === 'keyword' && resolved.normalizer) {
    return { type: 'text[]', expr: sql.keywords('d.norm', [resolved.key]), name: snake(field) };
  }

  if (kind === 'keyword' && single) {
    return { type: 'text', expr: sql.text('d.doc', source, resolved.ignoreAbove), name: snake(field) };
  }

  if (kind === 'keyword') {
    return { type: 'text[]', expr: sql.keywords('d.doc', source, resolved.ignoreAbove), name: snake(field) };
  }

  if (kind === 'number') {
    return numberColumn(resolved, field);
  }

  if (kind === 'text') {
    return { type: 'tsvector', expr: sql.tsvector(source), name: `${snake(field)}_tsv` };
  }

  if (kind === 'unmapped' || kind === 'unknownIndex') {
    throw new Error(`${field} is not in the mapping`);
  }

  throw new Error(`${field}: the translator never reads ${kind} fields from a value column`);
}

/**
 * The value column of a date field: its epoch milliseconds, which the writer computes.
 *
 * @param {Object} resolved - the field, from resolveField
 * @param {string} field - its name
 * @param {boolean|string} single - `several` for a date field declared to hold several dates
 * @returns {Object} `{ type, expr, name }`
 */
function dateColumn(resolved, field, single) {
  if (single === 'several') {
    throw new Error(`${field} holds several dates, which no single-value column can store`);
  }

  if (!values.canReadFormat(resolved.format)) {
    throw new Error(`${field} has a date format the engine cannot read`);
  }

  return { type: 'bigint', expr: sql.date(resolved.key), name: snake(field) };
}

/**
 * The value column of a number field: its numbers, fractions truncated for an integer type, and a double's as the
 * doubles Elasticsearch keeps.
 *
 * @param {Object} resolved - the field, from resolveField
 * @param {string} field - its name
 * @returns {Object} `{ type, expr, name }`
 */
function numberColumn(resolved, field) {
  if (ROUNDED_NUMBERS.includes(resolved.type)) {
    throw new Error(`${field} is a ${resolved.type} field, which the translator refuses`);
  }

  return { type: `${sql.numberType(resolved.type)}[]`, expr: sql.numbers(resolved.source, resolved.type), name: snake(field) };
}

/**
 * The expression the translator reads `exists` on a field with: a dynamic field's value at any depth, a keyword's
 * indexed values, any other field's value.
 *
 * @param {Object} resolved - the field, from resolveField
 * @returns {string} an SQL expression of type boolean
 */
function existsExpression(resolved) {
  if (resolved.kind === 'dynamic') {
    return sql.hasValue(resolved.source);
  }

  if (resolved.kind === 'number') {
    return sql.numberExists(resolved.source, resolved.type);
  }

  return sql.exists(resolved.source, resolved.kind === 'keyword' ? resolved.ignoreAbove : undefined);
}

/**
 * Refuses a column on a field the translator refuses, which no query would read.
 *
 * @param {Object} resolved - the field, from resolveField
 * @param {string} field - its name
 */
function refuseUnread(resolved, field) {
  if (resolved.kind === 'copied') {
    throw new Error(`${field} is a copy_to target, which the translator refuses`);
  }

  if (resolved.kind === 'templated') {
    throw new Error(`${field} may be mapped by a dynamic template, which the translator refuses`);
  }

  if (resolved.nullValue !== undefined) {
    throw new Error(`${field} has a null_value, which the translator refuses`);
  }

  if (resolved.dropsUncoerced) {
    throw new Error(`${field} leaves out the values it would coerce, which the translator refuses`);
  }

  if (resolved.indexed === false) {
    throw new Error(`${field} is not indexed, so the translator refuses it`);
  }

  if (resolved.kind === 'text' && resolved.analyzers.length) {
    throw new Error(`${field} uses the ${resolved.analyzers[0]} analyzer, which the translator refuses`);
  }
}

/**
 * The column a declaration asks for.
 *
 * @param {Object} resolved - from mappings.resolveField
 * @param {string} field - the declared field
 * @param {string} as - `value`, `exists` or `flags`
 * @param {boolean|string} single - true when the field is declared single-valued, `several` for a multi-valued date
 * @returns {Object} `{ type, expr, name }`
 */
function columnFor(resolved, field, as, single) {
  const { kind, source } = resolved;

  refuseUnread(resolved, field);

  if (as === 'flags') {
    if ((kind === 'object' || kind === 'dynamic') && source.length === 1) {
      return { type: 'text[]', expr: sql.trueKeys(source), name: snake(field) };
    }

    throw new Error(`${field}: flags columns need a top-level object field`);
  }

  if (as === 'exists') {
    if (EXISTS_KINDS.includes(kind) || kind === 'keyword' && !resolved.normalizer && !single) {
      return { type: 'boolean', expr: existsExpression(resolved), name: `has_${snake(field)}` };
    }

    throw new Error(`${field}: the translator answers exists on ${kind} fields without an exists column`);
  }

  if (as === 'value') {
    return valueColumn(resolved, field, single);
  }

  throw new Error(`${field}: unknown column kind ${as}; use value, exists or flags`);
}

/**
 * Reads one declaration against an index's mapping.
 *
 * @param {Object} index - `{ name, mapping, singleValued, multiValuedDates }`: the index, its compiled mapping, and its
 *   single-valued fields and multi-valued dates
 * @param {string|Object} declaration - a field name, or `{ field, as, column }`
 * @returns {Object} `{ field, as, name, type, expr }`, `expr` as the translator writes it
 */
function declare(index, declaration) {
  const spec = typeof declaration === 'string' ? { field: declaration } : Object.assign({}, declaration);
  const as = spec.as || 'value';

  if (!spec.field || typeof spec.field !== 'string') {
    throw new Error(`${index.name}: a column declaration needs a field`);
  }

  const resolved = resolveField(index.mapping, spec.field);
  let column;

  try {
    const several = (index.multiValuedDates || []).includes(spec.field) && 'several';

    column = columnFor(resolved, spec.field, as, several || index.singleValued.includes(spec.field));
  } catch (err) {
    throw new Error(`${index.name}: ${err.message}`);
  }

  const name = spec.column || `f_${column.name}`;

  if (!IDENTIFIER.test(name)) {
    throw new Error(`${index.name}: column name ${name} must be lowercase letters, digits and _`);
  }

  // ADD COLUMN IF NOT EXISTS would skip it, and the field's queries would read the table's own column.
  if (BASE_COLUMNS.includes(name)) {
    throw new Error(`${index.name}: column name ${name} is one every index's table has; choose another with column`);
  }

  // Postgres would cut a longer name short, and two columns beginning alike would be one.
  if (name.length > sql.NAME_BYTES) {
    throw new Error(`${index.name}: column name ${name} is longer than the ${sql.NAME_BYTES} bytes Postgres keeps; choose a shorter one with column`);
  }

  return { field: spec.field, as, name, type: column.type, expr: column.expr };
}

/**
 * The index a generated migration builds for a column: newest first for dates, GIN for arrays and full text.
 *
 * @param {string} table - e.g. `search.articles`
 * @param {Object} column - from declare()
 * @returns {string|null} the statement, or null for boolean columns
 */
function indexSql(table, column) {
  const name = indexName(table, column);

  if (!name) {
    return null;
  }

  if (column.type === 'bigint') {
    return `CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${column.name} DESC NULLS LAST, id);`;
  }

  if (column.type === 'text') {
    return `CREATE INDEX IF NOT EXISTS ${name} ON ${table} (${column.name});`;
  }

  // A small pending list (see the package's migration 007) bounds what every search through the index reads.
  return `CREATE INDEX IF NOT EXISTS ${name} ON ${table} USING gin (${column.name}) WITH (gin_pending_list_limit = 64);`;
}

/**
 * The name of the index a generated migration builds for a column, or null for a boolean column, which gets none.
 *
 * @param {string} table - e.g. `search.articles`
 * @param {Object} column - from declare()
 * @returns {string|null} the index's name
 */
function indexName(table, column) {
  return INDEXED_TYPES.includes(column.type) ? sql.identifier(`${table.replace(/^search\./, '')}_${column.name}_idx`) : null;
}

/**
 * The name of the GIN index an indexed flag object is queried through.
 *
 * @param {string} table - e.g. `search.articles`
 * @param {string} field - the flag object
 * @returns {string} the index's name
 */
function flagIndexName(table, field) {
  return sql.identifier(`${table.replace(/^search\./, '')}_${snake(field)}_flags_idx`);
}

/**
 * The migration that adds an index's declared columns, with an index for each, and the indexes of its indexed flags,
 * to save in the site's migrations.
 *
 * @param {string} table - e.g. `search.articles`
 * @param {Object[]} columns - from declare()
 * @param {string[]} [indexedFlags] - the index's indexed flag objects
 * @returns {string} the SQL file's contents
 */
function migrationSql(table, columns, indexedFlags = []) {
  if (!columns.length && !indexedFlags.length) {
    return '';
  }

  const adds = columns.map(column => `  ADD COLUMN IF NOT EXISTS ${column.name} ${column.type} GENERATED ALWAYS AS (${sql.unaliased(column.expr)}) STORED`);
  const altered = columns.length ? [
    `-- Stored columns of ${table}, generated from the index's column declarations. Each holds exactly the`,
    '-- expression the translator would otherwise compute, so answers stay the same. Adding a stored column rewrites',
    '-- the table once, under a lock that blocks writes until it is done.',
    '',
    `ALTER TABLE ${table}`,
    `${adds.join(',\n')};`,
    '',
    ...columns.map(column => indexSql(table, column)).filter(Boolean)
  ] : [];
  const flagged = indexedFlags.length ? [
    ...altered.length ? [''] : [],
    `-- Indexed flags of ${table}: GIN indexes on the expression the translator emits for their true keys.`,
    ...indexedFlags.map(field => flagIndexSql(table, field))
  ] : [];

  return altered.concat(flagged, '', `ANALYZE ${table};`, '').join('\n');
}

/**
 * The GIN index an indexed flag object is queried through.
 *
 * @param {string} table - e.g. `search.articles`
 * @param {string} field - the flag object
 * @returns {string} SQL
 */
function flagIndexSql(table, field) {
  return `CREATE INDEX IF NOT EXISTS ${flagIndexName(table, field)} ON ${table} `
    + `USING gin (${sql.unaliased(sql.flags([field]))}) WITH (gin_pending_list_limit = 64);`;
}

/**
 * The stored columns a set of migration files adds, by table, after any later file drops or re-adds them.
 *
 * @param {string[]} files - the SQL of each migration, in order
 * @returns {Object} table -> column -> `{ type, expr }`
 */
function generatedColumns(files) {
  const tables = {};

  files.forEach(text => {
    const flat = text.split('\n').map(line => line.replace(/--.*$/, '')).join(' ').replace(/\s+/g, ' ');

    flat.split(';').filter(part => /ALTER TABLE/i.test(part)).forEach(statement => {
      const table = statement.match(/ALTER TABLE (?:IF EXISTS )?(?:ONLY )?([\w.]+)/i)[1];
      const columns = tables[table] || (tables[table] = {});

      for (const match of statement.matchAll(/DROP COLUMN (?:IF EXISTS )?(\w+)/gi)) {
        delete columns[match[1]];
      }

      for (const match of statement.matchAll(/ADD COLUMN (?:IF NOT EXISTS )?(\w+) ([a-z0-9[\]]+) GENERATED ALWAYS AS \((.+?)\) STORED/gi)) {
        columns[match[1]] = { type: match[2], expr: match[3] };
      }
    });
  });

  return tables;
}

/**
 * Compares the declared columns with the ones a site's migrations add.
 *
 * @param {Object[]} indices - `{ table, columns }` for every index, `columns` from declare()
 * @param {string[]} files - the SQL of each migration, in order
 * @returns {string[]} one line per problem; empty when every declaration matches its migration
 */
function check(indices, files) {
  const found = generatedColumns(files);
  const problems = [];
  const text = files.join('\n').replace(/\s+/g, ' ');

  indices.forEach(({ table, columns, indexedFlags = [] }) => {
    indexedFlags
      .filter(field => !text.includes(`USING gin (${sql.unaliased(sql.flags([field]))})`))
      .forEach(field => problems.push(`${table}: indexed flag ${field}: no migration indexes ${sql.unaliased(sql.flags([field]))}`));

    const present = found[table] || {};

    columns.forEach(column => {
      const expected = sql.unaliased(column.expr);
      const actual = present[column.name];

      if (!actual) {
        problems.push(`${table}.${column.name}: declared, but no migration adds it`);
      } else if (actual.expr !== expected) {
        problems.push(`${table}.${column.name}: a migration computes ${actual.expr}, the declaration ${expected}`);
      } else if (actual.type !== column.type) {
        problems.push(`${table}.${column.name}: a migration makes it ${actual.type}, the declaration ${column.type}`);
      }
    });

    Object.keys(present)
      .filter(name => !columns.some(column => column.name === name))
      .forEach(name => problems.push(`${table}.${name}: a migration adds it, but nothing declares it, so no query reads it`));
  });

  return problems;
}

module.exports.declare = declare;
module.exports.migrationSql = migrationSql;
module.exports.generatedColumns = generatedColumns;
module.exports.check = check;
module.exports.snake = snake;
module.exports.indexName = indexName;
module.exports.flagIndexName = flagIndexName;
