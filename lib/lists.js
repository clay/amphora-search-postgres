'use strict';

/**
 * The lists the engine keeps beside an index's table, for questions its own indexes can't answer quickly:
 *
 * - terms (`search.terms`): every term of an index's `termLists` fields, with how many documents hold it. A `prefix`
 *   on such a field expands to the listed terms it matches, which the field's own index then finds, and
 *   `more_like_this` weighs a term by how rare it is.
 *
 * One trigger function per index lists what each write adds, once per statement, whichever path writes. The migration
 * runner (re)defines it when an index's lists change and fills a newly listed field from the rows already copied. A
 * term no document holds any more stays listed and matches nothing, so answers don't change; the repair job recounts.
 */

const sql = require('./sql');
const { resolveField } = require('./mappings');

/**
 * The table's base name, for naming its trigger function.
 *
 * @param {Object} entry - a compiled index (catalog.js)
 * @returns {string} e.g. `articles`
 */
function baseName(entry) {
  return entry.table.replace(/^search\./, '');
}

/**
 * The SQL for the terms of a listed field, on the row aliased `d`: the keywords Elasticsearch indexes for it.
 *
 * @param {Object} entry - a compiled index
 * @param {string} field - a field from its termLists
 * @returns {string} an SQL expression of type text[]
 */
function termsOf(entry, field) {
  const resolved = resolveField(entry.mapping, field);

  return sql.keywords('d.doc', resolved.source, resolved.ignoreAbove);
}

/**
 * The trigger function and triggers that keep an index's lists current, or nothing when it lists nothing.
 *
 * @param {Object} entry - a compiled index
 * @returns {string} SQL, empty without lists
 */
function definition(entry) {
  if (!entry.termLists.length) {
    return '';
  }

  const name = baseName(entry);
  const terms = entry.termLists.map(field => `SELECT ${sql.literal(field)} AS field, t AS term FROM unnest(${termsOf(entry, field)}) AS t`);

  return `CREATE OR REPLACE FUNCTION search.list_${name}() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  INSERT INTO search.terms (index_name, field, term)
  SELECT DISTINCT ${sql.literal(entry.name)}, l.field, l.term FROM written AS d, LATERAL (${terms.join(' UNION ALL ')}) AS l
  ON CONFLICT DO NOTHING;

  RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER ${name}_lists_insert AFTER INSERT ON ${entry.table}
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION search.list_${name}();
CREATE OR REPLACE TRIGGER ${name}_lists_update AFTER UPDATE ON ${entry.table}
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION search.list_${name}();`;
}

/**
 * Lists a field's terms from the rows already copied, with how many documents hold each.
 *
 * @param {Object} client - a pg client
 * @param {Object} entry - a compiled index
 * @param {string} field - the newly listed field
 * @returns {Promise} resolves once filled
 */
function fillTerms(client, entry, field) {
  return client.query(`INSERT INTO search.terms (index_name, field, term, documents)
    SELECT $1, $2, x.term, count(*)::integer FROM ${entry.table} AS d, LATERAL (SELECT DISTINCT unnest(${termsOf(entry, field)}) AS term) AS x
    GROUP BY x.term
    ON CONFLICT (index_name, field, term) DO UPDATE SET documents = EXCLUDED.documents`, [entry.name, field]);
}

/**
 * Brings every index's lists in step with the catalog: (re)defines the triggers of an index whose lists changed,
 * fills the fields it newly lists, and removes the triggers of an index that lists nothing now. Runs under the
 * migration lock, after the index tables exist.
 *
 * @param {Object} client - a pg client holding the migration lock
 * @param {Object} catalog - the site's indices
 * @param {Function} log - `(level, message, data)`
 * @returns {Promise} resolves once in step
 */
async function sync(client, catalog, log) {
  const { rows } = await client.query('SELECT index_name, terms, definition FROM search.lists');
  const stored = new Map(rows.map(row => [row.index_name, row]));

  for (const entry of catalog.entries()) {
    const before = stored.get(entry.name) || { terms: [], definition: '' };
    const wanted = definition(entry);
    const added = entry.termLists.filter(field => !before.terms.includes(field));

    if (wanted === before.definition && !added.length) {
      continue;
    }

    if (wanted) {
      await client.query(wanted);
    } else {
      await client.query(`DROP TRIGGER IF EXISTS ${baseName(entry)}_lists_insert ON ${entry.table};
        DROP TRIGGER IF EXISTS ${baseName(entry)}_lists_update ON ${entry.table}`);
    }

    for (const field of added) {
      await fillTerms(client, entry, field);
    }

    await client.query(`INSERT INTO search.lists (index_name, terms, definition) VALUES ($1, $2, $3)
      ON CONFLICT (index_name) DO UPDATE SET terms = EXCLUDED.terms, definition = EXCLUDED.definition`,
    [entry.name, entry.termLists, wanted]);
    log('info', `[SEARCH][READ_MODEL][LISTS] index=${entry.name} terms=${entry.termLists.join(',')} filled=${added.join(',')}`);
  }
}

/**
 * Recounts how many documents hold each listed term, touching only counts that changed; a term no document holds any
 * more counts 0.
 *
 * @param {Object} client - a pg client
 * @param {Object} catalog - the site's indices
 * @returns {Promise<number>} how many counts changed
 */
async function refreshCounts(client, catalog) {
  let changed = 0;

  for (const entry of catalog.entries()) {
    for (const field of entry.termLists) {
      const { rowCount } = await client.query(`WITH counts AS (
          SELECT x.term, count(*)::integer AS n FROM ${entry.table} AS d, LATERAL (SELECT DISTINCT unnest(${termsOf(entry, field)}) AS term) AS x
          GROUP BY x.term
        ), fresh AS (
          SELECT s.term, coalesce(c.n, 0) AS n FROM search.terms AS s LEFT JOIN counts AS c ON c.term = s.term
          WHERE s.index_name = $1 AND s.field = $2
        )
        UPDATE search.terms AS t SET documents = f.n FROM fresh AS f
        WHERE t.index_name = $1 AND t.field = $2 AND t.term = f.term AND t.documents <> f.n`, [entry.name, field]);

      changed += rowCount || 0;
    }
  }

  return changed;
}

module.exports.definition = definition;
module.exports.sync = sync;
module.exports.refreshCounts = refreshCounts;
