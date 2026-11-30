'use strict';

/**
 * What the reader looks up before Postgres runs a search, so the query carries values Postgres can plan with:
 *
 * - the listed terms each `prefix` on a term-listed field matches (search.terms), passed as an array Postgres can
 *   estimate from the column's statistics;
 * - the terms of each `more_like_this`, picked and weighed as Elasticsearch does, and a first pass that scores only
 *   the documents sharing a rarer term (Elasticsearch's MaxScore), kept when the page it finds is exact;
 * - the spelling of each `multi_match` term with fuzziness: the term when the field holds it, else the closest word
 *   it does (search.words, lib/spelling.js).
 */

const sql = require('./sql');
const translatorModule = require('./translator');
const spelling = require('./spelling');
const { LONGEST_LISTED } = require('./lists');

// A table's document count barely moves in an hour, and more_like_this needs it only roughly, as Elasticsearch counts
// per shard; Postgres's own estimate is instant where a count is not.
const DOCUMENT_COUNT_TTL_MS = 60 * 60 * 1000;
// A field without listed terms has its terms counted on the spot, which only a small table allows.
const MAX_COUNTED_DOCUMENTS = 50000;
// A term held by more than this share of documents adds little to a score but many documents to score.
const COMMON_TERM_SHARE = 0.005;
// Weights have six decimals, so two different scores differ by at least 1e-6; this only absorbs float rounding.
const SCORE_TOLERANCE = 1e-7;
// A term this long keeps most of its trigrams after one edit, so the words most similar by trigrams include the words
// one edit away; a shorter term looks up every word one edit away instead.
const LISTED_EDITS_MAX_LENGTH = 7;
// Words most similar to a misspelling, by trigrams, to measure.
const NEAREST_WORDS = 64;
// Trigrams an insertion, deletion or substitution changes at most; a swap of neighbors can change one more.
const TRIGRAMS_PER_EDIT = 3;

/**
 * The trigram similarity a word within the allowed edits of a term reaches at least, kept between 0.15 and 0.5: below
 * 0.15 too many words pass to measure, and above 0.5 a long phrase's index search stays quick. pg_trgm pads each word,
 * so a word of n letters has n + 1 trigrams, and an edit changes at most TRIGRAMS_PER_EDIT of them. pg_trgm's own
 * default, 0.3, drops real two-edit corrections of an eight-letter term.
 *
 * @param {string} term - the typed term
 * @param {number} edits - the edits allowed
 * @returns {number} the similarity floor for pg_trgm's `%`
 */
function similarityFloor(term, edits) {
  const trigrams = (term.toLowerCase().match(/[\p{L}\p{N}]+/gu) || []).reduce((sum, word) => sum + [...word].length + 1, 0);
  const shared = trigrams - TRIGRAMS_PER_EDIT * edits;

  return Math.min(0.5, Math.max(0.15, shared / (trigrams + edits + TRIGRAMS_PER_EDIT * edits)));
}

/**
 * A field and word, as one key.
 *
 * @param {string} field - dotted field
 * @param {string} word - a word
 * @returns {string} the key
 */
function pair(field, word) {
  return JSON.stringify([field, word]);
}

/**
 * Whether one more_like_this alone ranks a request: it is the whole query, or a bool's only should clause with no must
 * clause (filters and must_not only narrow), and results sort by score first, highest first: only then do documents
 * sharing no rarer term come after the page the first pass finds.
 *
 * @param {Object} query - the request
 * @param {Object} translation - its translation
 * @returns {boolean} true when a document's score is its more_like_this score
 */
function rankedBySimilarAlone(query, translation) {
  const clause = query.body && query.body.query || {};
  const bool = clause.bool;

  const [first] = translation.sorts;

  if (translation.moreLikeThis.length !== 1 || !first || first.kind !== 'score' || first.order !== 'desc') {
    return false;
  }

  if (clause.more_like_this) {
    return true;
  }

  return Boolean(bool) && ![].concat(bool.must || []).length && [].concat(bool.should || []).length === 1
    && Boolean([].concat(bool.should)[0].more_like_this);
}

/**
 * The lookups for one engine.
 *
 * @param {Object} deps - what lookups need
 * @param {Object} deps.catalog - the site's indices
 * @param {Object} deps.translator - from translator.create
 * @param {Function} deps.run - `(sql, params)`, the reader's statement runner
 * @param {Function} deps.inTransaction - `(work)`: runs `work(client)` in one read transaction, for SET LOCAL
 * @returns {Object} `{ translateWithLookups, searchSimilarFirst, resetDocumentCounts }`
 */
function create({ catalog, translator, run, inTransaction }) {
  const documentCounts = new Map();

  /**
   * About how many documents a table holds: Postgres's estimate, or a count while it has none. Kept for an hour.
   *
   * @param {string} table - e.g. `search.articles`
   * @returns {Promise<number>} the document count
   */
  async function documentCount(table) {
    const cached = documentCounts.get(table);

    if (cached && Date.now() - cached.at < DOCUMENT_COUNT_TTL_MS) {
      return cached.count;
    }

    const estimate = Number((await run('SELECT reltuples::bigint AS n FROM pg_class WHERE oid = $1::regclass', [table])).rows[0].n);
    const count = estimate >= 0 ? estimate : Number((await run(`SELECT count(*)::bigint AS n FROM ${table}`, [])).rows[0].n);

    documentCounts.set(table, { at: Date.now(), count });

    return count;
  }

  /**
   * The SQL for a keyword field's terms on the row aliased `d`: its stored column, or the expression.
   *
   * @param {string} index - logical index
   * @param {string} field - the keyword field
   * @returns {string} an SQL expression of type text[]
   */
  function termsOf(index, field) {
    const resolved = catalog.resolveField(index, field);

    return catalog.column(index, sql.keywords('d.doc', resolved.source, resolved.ignoreAbove));
  }

  /**
   * How many documents hold each term: from search.terms for a listed field, else counted on the spot.
   *
   * @param {Object} first - the first translation (`index`, `table`)
   * @param {string} field - the keyword field
   * @param {string[]} terms - the terms
   * @returns {Promise<Map>} document count by term
   */
  async function termCounts(first, field, terms) {
    if (!terms.length) {
      return new Map();
    }

    // A list holds its own field's values; field is the dotted name, a multi-field's included. It leaves out a term too
    // long for a B-tree, whose count it can't give.
    if (catalog.isTermListed(first.index, [field])) {
      if (terms.some(term => Buffer.byteLength(term) > LONGEST_LISTED)) {
        throw new translatorModule.Refusal('more_like_this term too long to list');
      }

      const { rows } = await run('SELECT term, documents FROM search.terms WHERE index_name = $1 AND field = $2 AND term = ANY($3::text[])',
        [first.index, field, terms]);

      return new Map(rows.map(row => [row.term, Number(row.documents)]));
    }

    if (await documentCount(first.table) > MAX_COUNTED_DOCUMENTS) {
      throw new translatorModule.Refusal('more_like_this would count terms on a large table');
    }

    const { rows } = await run(`SELECT x.term, count(*)::integer AS documents FROM ${first.table} AS d, `
      + `LATERAL (SELECT DISTINCT unnest(${termsOf(first.index, field)}) AS term) AS x WHERE x.term = ANY($1::text[]) GROUP BY x.term`, [terms]);

    return new Map(rows.map(row => [row.term, Number(row.documents)]));
  }

  /**
   * Picks the terms of one more_like_this as Elasticsearch does: the like documents' and texts' terms that occur at
   * least `minTermFreq` times and in at least `minDocFreq` documents, ranked by tf-idf (rarest first, then by name),
   * the first `maxQueryTerms`. Each gets its BM25 idf as weight, six decimals as the SQL is written, and
   * `minimum_should_match` sets how many must match (at least one, as for any bool of should clauses alone).
   *
   * @param {Object} first - the first translation
   * @param {Object} request - one entry of its `moreLikeThis`
   * @returns {Promise<Object>} `{ terms, counts, weights, minimum }`
   */
  async function pickSimilarTerms(first, request) {
    const frequencies = new Map();

    /**
     * Counts one more occurrence of a term.
     *
     * @param {string} term - the term
     */
    function add(term) {
      frequencies.set(term, (frequencies.get(term) || 0) + 1);
    }

    if (request.likeIds.length) {
      const { rows } = await run(`SELECT ${termsOf(first.index, request.field)} AS terms FROM ${first.table} AS d WHERE d.id = ANY($1::text[])`,
        [request.likeIds]);

      rows.forEach(row => (row.terms || []).forEach(add));
    }
    request.likeTexts.forEach(add);

    const candidates = [...frequencies.keys()].filter(term => frequencies.get(term) >= request.minTermFreq);
    const counts = await termCounts(first, request.field, candidates);
    const documents = await documentCount(first.table);
    const ranked = candidates
      .map(term => ({ term, tf: frequencies.get(term), df: counts.get(term) || 0 }))
      .filter(entry => entry.df > 0 && entry.df >= request.minDocFreq)
      .map(entry => Object.assign(entry, { rank: entry.tf * (1 + Math.log((documents + 1) / (entry.df + 1))) }))
      .sort((a, b) => b.rank - a.rank || (a.term < b.term ? -1 : Number(a.term > b.term)))
      .slice(0, request.maxQueryTerms);

    return {
      terms: ranked.map(entry => entry.term),
      counts: ranked.map(entry => entry.df),
      weights: ranked.map(entry => Number(Math.log(1 + (Math.max(documents, entry.df) - entry.df + 0.5) / (entry.df + 0.5)).toFixed(6))),
      minimum: Math.min(ranked.length, Math.max(1, translatorModule.minimumShould(request.minimumShouldMatch, ranked.length)))
    };
  }

  /**
   * Which of these field and word pairs search.words lists.
   *
   * @param {string} index - logical index
   * @param {Array[]} pairs - `[field, word]`
   * @returns {Promise<Set>} the listed pairs, each as pair()
   */
  async function listedWords(index, pairs) {
    if (!pairs.length) {
      return new Set();
    }

    const { rows } = await run('SELECT w.field, w.word FROM search.words AS w JOIN unnest($2::text[], $3::text[]) AS q (field, word) '
      + 'ON w.field = q.field AND w.word = q.word WHERE w.index_name = $1', [index, pairs.map(item => item[0]), pairs.map(item => item[1])]);

    return new Set(rows.map(row => pair(row.field, row.word)));
  }

  /**
   * The words of a field one edit from a term (spelling.oneEditAway): its deletions and swaps by value, and every word
   * one character replaced or put in, whatever the character, by LIKE patterns, which the field's trigram index serves
   * (its predicate is written out, so Postgres can use it).
   *
   * @param {string} index - logical index
   * @param {string} field - dotted field
   * @param {string} term - the typed term
   * @returns {Promise<string[]>} the words
   */
  async function oneEditWords(index, field, term) {
    const { strings, patterns } = spelling.oneEditAway(term);
    const likes = patterns.map((pattern, at) => `word LIKE $${at + 2}::text`);
    const { rows } = await run(`SELECT word FROM search.words WHERE index_name = ${sql.literal(index)} AND field = ${sql.literal(field)} `
      + `AND (word = ANY($1::text[]) OR ${likes.join(' OR ')})`, [strings, ...patterns]);

    return rows.map(row => row.word);
  }

  /**
   * The words of a field most similar to a term by trigrams, through the field's trigram index (its predicate is
   * written out, so Postgres can use it). pg_trgm reads `%`'s floor from a setting, so the lookup sets it for its own
   * transaction.
   *
   * @param {string} index - logical index
   * @param {string} field - dotted field
   * @param {Object} request - `{ term, edits }`
   * @returns {Promise<string[]>} up to NEAREST_WORDS words
   */
  function nearestWords(index, field, { term, edits }) {
    return inTransaction(async client => {
      await client.query(`SET LOCAL pg_trgm.similarity_threshold = ${similarityFloor(term, edits).toFixed(3)}`);

      const { rows } = await client.query(`SELECT word FROM search.words WHERE index_name = ${sql.literal(index)} `
        + `AND field = ${sql.literal(field)} AND word OPERATOR(search.%) $1::text `
        + `ORDER BY search.similarity(word, $1::text) DESC, word LIMIT ${NEAREST_WORDS}`, [term]);

      return rows.map(row => row.word);
    });
  }

  /**
   * Looks up the spelling of each multi_match term the way fuzziness AUTO with max_expansions 1 picks one: the term
   * when the field holds it; else the best word one edit away, which beats any word two away; else, where two edits
   * are allowed, the best of the words most similar by trigrams.
   *
   * @param {string} index - logical index
   * @param {Object[]} requests - `{ key, field, term, edits }` from the translation
   * @returns {Promise<Map>} the word to match by request key, null when the field holds none close enough
   */
  async function resolveSpellings(index, requests) {
    const spelled = new Map();
    const exact = await listedWords(index, requests.map(request => [request.field, request.term]));
    const typos = requests.filter(request => request.edits && !exact.has(pair(request.field, request.term)));
    const near = new Map(await Promise.all(typos.filter(request => [...request.term].length <= LISTED_EDITS_MAX_LENGTH)
      .map(async request => [request.key, await oneEditWords(index, request.field, request.term)])));
    const far = [];

    requests.forEach(request => {
      const close = near.get(request.key) || [];

      if (exact.has(pair(request.field, request.term))) {
        spelled.set(request.key, request.term);
      } else if (close.length || request.edits < 2) {
        spelled.set(request.key, spelling.choose(request.term, close));
      } else {
        far.push(request);
      }
    });

    const nearest = await Promise.all(far.map(request => nearestWords(index, request.field, request)));

    far.forEach((request, at) => spelled.set(request.key, spelling.choose(request.term, nearest[at])));

    return spelled;
  }

  /**
   * Translates a request after looking up what it needs as values: the listed terms each prefix on a listed field
   * matches, the terms of each more_like_this and the spelling of each multi_match term.
   *
   * @param {Function} translate - translator.translate or translator.translateCount
   * @param {Object} query - the request
   * @param {Object} options - translation options
   * @returns {Promise<Object>} the translation, with `lookups` for a later pass
   */
  async function translateWithLookups(translate, query, options) {
    const first = translate(query, options);
    const expansions = new Map();
    const similar = new Map();

    if (!first.prefixes.length && !first.moreLikeThis.length && !first.spellings.length) {
      return Object.assign(first, { lookups: { expansions, similar, spelled: null } });
    }

    for (const { field, pattern } of first.prefixes) {
      const key = translatorModule.expansionKey(field, pattern);

      if (!expansions.has(key)) {
        const { rows } = await run('SELECT ARRAY(SELECT term FROM search.terms WHERE index_name = $1 AND field = $2 AND term LIKE $3) AS terms, '
          + 'EXISTS (SELECT 1 FROM search.long_terms WHERE index_name = $1 AND field = $2) AS long', [first.index, field, pattern]);

        // Its listed terms may not be all it holds.
        if (rows[0].long) {
          throw new translatorModule.Refusal('prefix on a field holding a term too long to list');
        }

        expansions.set(key, rows[0].terms);
      }
    }

    for (const request of first.moreLikeThis) {
      if (!similar.has(request.key)) {
        similar.set(request.key, await pickSimilarTerms(first, request));
      }
    }

    const spelled = first.spellings.length ? await resolveSpellings(first.index, first.spellings) : null;
    const lookups = { expansions, similar, spelled };

    return Object.assign(translate(query, Object.assign({}, options, lookups)), { lookups });
  }

  /**
   * Elasticsearch's MaxScore for more_like_this: scores only the documents sharing a rarer term first. A document
   * without one scores at most the common terms' summed weights, so when the page's last score beats that, the page
   * is exact; otherwise the full query runs. Common terms would otherwise have Postgres score every document holding
   * them. Only for callers that skip the count.
   *
   * @param {Object} query - the request
   * @param {Object} translation - its translation, from translateWithLookups
   * @param {Object} options - translation options
   * @returns {Promise<Object|null>} the first pass as `{ translation, rows, exact }`, or null when it doesn't apply
   */
  async function searchSimilarFirst(query, translation, options) {
    if (options.total || !translation.size || !rankedBySimilarAlone(query, translation)) {
      return null;
    }

    const request = translation.moreLikeThis[0];
    const found = translation.lookups.similar.get(request.key);
    const documents = await documentCount(translation.table);
    const common = found.terms.map((term, at) => found.counts[at] > documents * COMMON_TERM_SHARE);

    if (!common.includes(true) || !common.includes(false)) {
      return null;
    }

    const bound = found.weights.reduce((sum, weight, at) => common[at] ? sum + weight : sum, 0);
    const essential = found.terms.filter((term, at) => !common[at]);
    const similar = new Map(translation.lookups.similar).set(request.key, Object.assign({}, found, { essential }));
    const first = translator.translate(query, Object.assign({}, options, translation.lookups, { similar }));
    const { rows } = await run(first.sql, first.params);
    const exact = rows.length === first.size && Number(rows[rows.length - 1]._score) > bound + SCORE_TOLERANCE;

    return { translation: first, rows, exact };
  }

  return { translateWithLookups, searchSimilarFirst, resetDocumentCounts: () => documentCounts.clear() };
}

module.exports.create = create;
module.exports.rankedBySimilarAlone = rankedBySimilarAlone;
module.exports.similarityFloor = similarityFloor;
