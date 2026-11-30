'use strict';

/**
 * The lists the engine keeps beside an index's table, for questions its own indexes can't answer quickly:
 *
 * - terms (`search.terms`): every term of an index's `termLists` fields, with how many documents hold it. A `prefix`
 *   on such a field expands to the listed terms it matches, which the field's own index then finds, and
 *   `more_like_this` weighs a term by how rare it is.
 * - words (`search.words`): every word of an index's `wordLists` fields (a text field's words, a keyword field's
 *   values), so `multi_match` with fuzziness can correct a typo to the closest word a field holds (lib/spelling.js).
 *   pg_trgm, installed in the search schema, finds the words nearest a misspelling through one trigram index per field.
 *
 * One trigger function per index lists what each write adds, once per statement, whichever path writes. A statement
 * lists its terms and words in one order, so two single-statement writes listing the same new ones never deadlock: one
 * waits for the other to commit. A transaction of several statements (a bulk, a backfill page) lists each statement's
 * in turn, so two of them can deadlock over new ones; Postgres aborts one, and the writer runs it again (writer.js).
 * The migration runner (re)defines the function when an index's lists change and fills a newly listed field from the
 * rows already copied. A term or word no document holds any more stays listed and matches nothing, so answers don't
 * change; the repair job recounts terms. A term or word over LONGEST_LISTED bytes isn't listed, as no B-tree holds it
 * whole: the field is noted in search.long_terms, and the queries that would need it listed are refused (lookups.js,
 * translator.js).
 */

const sql = require('./sql');
const { resolveField } = require('./mappings');

// The longest term or word the lists hold, in bytes: a B-tree entry can't be much over 2,700, and the key holds the
// index's and the field's names too (migration 016).
const LONGEST_LISTED = 2000;

// The search schema's pg_trgm, which word lists need; one installed elsewhere stops the runner with a clear error.
const TRGM_CHECK = `DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_extension AS e JOIN pg_namespace AS n ON n.oid = e.extnamespace
    WHERE e.extname = 'pg_trgm' AND n.nspname = 'search') THEN
    RAISE EXCEPTION 'pg_trgm is installed in another schema; the engine expects it in search';
  END IF;
END;
$$`;

/**
 * The table's base name, for naming its trigger function and indexes.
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
 * The SQL for the words of a word-listed field, on the row aliased `d`: a text field's words as Postgres indexes them,
 * leaving out the compound forms a typed word never is (hyphenated words, URLs, decimals); a keyword field's values,
 * normalized when it has a normalizer.
 *
 * @param {Object} entry - a compiled index
 * @param {string} field - a field from its wordLists
 * @returns {Object} `{ expr, keep }`: an SQL expression of type text[], and the condition a word `w` must meet
 */
function wordsOf(entry, field) {
  const resolved = resolveField(entry.mapping, field);

  if (resolved.kind === 'text') {
    return { expr: `tsvector_to_array(${sql.tsvector(resolved.source)})`, keep: `w !~ '[-./@:_]' AND octet_length(w) <= ${LONGEST_LISTED}` };
  }

  return {
    expr: resolved.normalizer ? sql.keywords('d.norm', [resolved.key]) : sql.keywords('d.doc', resolved.source, resolved.ignoreAbove),
    keep: `w <> '' AND octet_length(w) <= ${LONGEST_LISTED}`
  };
}

/**
 * The statement a trigger runs to list a write's terms, or nothing without term lists.
 *
 * @param {Object} entry - a compiled index
 * @returns {string} SQL
 */
function listTerms(entry) {
  if (!entry.termLists.length) {
    return '';
  }

  const terms = entry.termLists.map(field => `SELECT ${sql.literal(field)} AS field, t AS term FROM unnest(${termsOf(entry, field)}) AS t`);
  const written = `FROM written AS d, LATERAL (${terms.join(' UNION ALL ')}) AS l`;

  return `INSERT INTO search.terms (index_name, field, term)
  SELECT DISTINCT ${sql.literal(entry.name)}, l.field, l.term ${written} WHERE octet_length(l.term) <= ${LONGEST_LISTED}
  ORDER BY l.field, l.term
  ON CONFLICT DO NOTHING;

  INSERT INTO search.long_terms (index_name, field)
  SELECT DISTINCT ${sql.literal(entry.name)}, l.field ${written} WHERE octet_length(l.term) > ${LONGEST_LISTED}
  ORDER BY l.field
  ON CONFLICT DO NOTHING;`;
}

/**
 * The statement a trigger runs to list a write's words, or nothing without word lists.
 *
 * @param {Object} entry - a compiled index
 * @returns {string} SQL
 */
function listWords(entry) {
  if (!entry.wordLists.length) {
    return '';
  }

  const words = entry.wordLists.map(field => {
    const { expr, keep } = wordsOf(entry, field);

    return `SELECT ${sql.literal(field)} AS field, w AS word FROM unnest(${expr}) AS w WHERE ${keep}`;
  });

  return `INSERT INTO search.words (index_name, field, word)
  SELECT DISTINCT ${sql.literal(entry.name)}, l.field, l.word FROM written AS d, LATERAL (${words.join(' UNION ALL ')}) AS l
  ORDER BY l.field, l.word
  ON CONFLICT DO NOTHING;`;
}

/**
 * The trigger function and triggers that keep an index's lists current, or nothing when it lists nothing.
 *
 * @param {Object} entry - a compiled index
 * @returns {string} SQL, empty without lists
 */
function definition(entry) {
  const inserts = [listTerms(entry), listWords(entry)].filter(Boolean);

  if (!inserts.length) {
    return '';
  }

  const name = baseName(entry);

  return `CREATE OR REPLACE FUNCTION search.list_${name}() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  ${inserts.join('\n\n  ')}

  RETURN NULL;
END;
$$;
CREATE OR REPLACE TRIGGER ${name}_lists_insert AFTER INSERT ON ${entry.table}
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION search.list_${name}();
CREATE OR REPLACE TRIGGER ${name}_lists_update AFTER UPDATE ON ${entry.table}
  REFERENCING NEW TABLE AS written FOR EACH STATEMENT EXECUTE FUNCTION search.list_${name}();`;
}

/**
 * Lists a field's terms from the rows already copied, with how many documents hold each, and notes the field when one
 * is too long to list.
 *
 * @param {Object} client - a pg client
 * @param {Object} entry - a compiled index
 * @param {string} field - the newly listed field
 * @returns {Promise} resolves once filled
 */
async function fillTerms(client, entry, field) {
  await client.query(`INSERT INTO search.terms (index_name, field, term, documents)
    SELECT $1, $2, x.term, count(*)::integer FROM ${entry.table} AS d, LATERAL (SELECT DISTINCT unnest(${termsOf(entry, field)}) AS term) AS x
    WHERE octet_length(x.term) <= ${LONGEST_LISTED}
    GROUP BY x.term
    ON CONFLICT (index_name, field, term) DO UPDATE SET documents = EXCLUDED.documents`, [entry.name, field]);
  await client.query(`INSERT INTO search.long_terms (index_name, field)
    SELECT $1, $2 WHERE EXISTS (SELECT 1 FROM ${entry.table} AS d, unnest(${termsOf(entry, field)}) AS t WHERE octet_length(t) > ${LONGEST_LISTED})
    ON CONFLICT DO NOTHING`, [entry.name, field]);
}

/**
 * The name of a word-listed field's trigram index on search.words.
 *
 * @param {Object} entry - a compiled index
 * @param {string} field - a field from its wordLists
 * @returns {string} the index's name
 */
function wordIndexName(entry, field) {
  return sql.identifier(`words_${baseName(entry)}_${field.toLowerCase().replace(/[^a-z0-9]+/g, '_')}_trgm_idx`);
}

/**
 * Gives a newly word-listed field its trigram index, before its words go in so the index grows with them, then lists
 * its words from the rows already copied.
 *
 * @param {Object} client - a pg client
 * @param {Object} entry - a compiled index
 * @param {string} field - the newly listed field
 * @returns {Promise} resolves once filled
 */
async function fillWords(client, entry, field) {
  const { expr, keep } = wordsOf(entry, field);
  const index = wordIndexName(entry, field);

  // Its predicate is the one the reader's lookup writes out, so Postgres reads only this field's words.
  await client.query(`CREATE INDEX IF NOT EXISTS ${index} ON search.words USING gin (word search.gin_trgm_ops)
    WITH (gin_pending_list_limit = 64) WHERE index_name = ${sql.literal(entry.name)} AND field = ${sql.literal(field)}`);
  await client.query(`INSERT INTO search.words (index_name, field, word)
    SELECT DISTINCT $1, $2, w FROM ${entry.table} AS d, unnest(${expr}) AS w WHERE ${keep}
    ON CONFLICT DO NOTHING`, [entry.name, field]);
}

/**
 * Brings one index's lists in step with the catalog, when they changed.
 *
 * @param {Object} client - a pg client holding the migration lock
 * @param {Object} entry - a compiled index
 * @param {Object} before - what the runner last set up: `{ terms, words, definition }`
 * @returns {Promise<string[]|null>} the fields it filled, or null when nothing changed
 */
async function syncOne(client, entry, before) {
  const wanted = definition(entry);
  const terms = entry.termLists.filter(field => !before.terms.includes(field));
  const words = entry.wordLists.filter(field => !before.words.includes(field));

  if (wanted === before.definition && !terms.length && !words.length) {
    return null;
  }

  if (wanted) {
    await client.query(wanted);
  } else {
    await client.query(`DROP TRIGGER IF EXISTS ${baseName(entry)}_lists_insert ON ${entry.table};
      DROP TRIGGER IF EXISTS ${baseName(entry)}_lists_update ON ${entry.table}`);
  }

  for (const field of terms) {
    await fillTerms(client, entry, field);
  }
  for (const field of words) {
    await fillWords(client, entry, field);
  }

  await client.query(`INSERT INTO search.lists (index_name, terms, words, definition) VALUES ($1, $2, $3, $4)
    ON CONFLICT (index_name) DO UPDATE SET terms = EXCLUDED.terms, words = EXCLUDED.words, definition = EXCLUDED.definition`,
  [entry.name, entry.termLists, entry.wordLists, wanted]);

  return terms.concat(words);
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
  const entries = catalog.entries();
  const { rows } = await client.query('SELECT index_name, terms, words, definition FROM search.lists');
  const stored = new Map(rows.map(row => [row.index_name, row]));

  if (entries.some(entry => entry.wordLists.length)) {
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA search');
    await client.query(TRGM_CHECK);
  }

  for (const entry of entries) {
    const filled = await syncOne(client, entry, stored.get(entry.name) || { terms: [], words: [], definition: '' });

    if (filled) {
      log('info', `[SEARCH][READ_MODEL][LISTS] index=${entry.name} terms=${entry.termLists.join(',')} `
        + `words=${entry.wordLists.join(',')} filled=${filled.join(',')}`);
    }
  }
}

/**
 * Recounts how many documents hold each listed term, touching only counts that changed; a term no document holds any
 * more counts 0. A field that no longer holds a term too long to list stops being noted for one.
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
      // A field no longer holding a term too long to list answers prefixes from its listed terms again.
      await client.query(`DELETE FROM search.long_terms AS l WHERE l.index_name = $1 AND l.field = $2 AND NOT EXISTS (
        SELECT 1 FROM ${entry.table} AS d, unnest(${termsOf(entry, field)}) AS t WHERE octet_length(t) > ${LONGEST_LISTED})`, [entry.name, field]);
    }
  }

  return changed;
}

module.exports.definition = definition;
module.exports.sync = sync;
module.exports.refreshCounts = refreshCounts;
module.exports.wordIndexName = wordIndexName;
module.exports.LONGEST_LISTED = LONGEST_LISTED;
