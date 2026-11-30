'use strict';

// Runs the engine against a real Postgres (PGlite, Postgres compiled to WebAssembly): migrations, the copy, the
// translated queries with and without stored columns, query plans, and a backfill and repair from Clay's tables.
// Expected answers are written from Elasticsearch's semantics.

const expect = require('chai').expect;
const { PGlite } = require('@electric-sql/pglite');
const { pg_trgm: trigrams } = require('@electric-sql/pglite/contrib/pg_trgm');
const searchPostgres = require('..');
const translator = require('../lib/translator');
const values = require('../lib/values');
const writerModule = require('../lib/writer');
const listsModule = require('../lib/lists');
const fixtures = require('./fixtures/indices');

const NOW = Date.parse('2026-11-25T12:00:00Z');
const ARTICLES = [
  { id: 'a1', site: 'news', tags: ['tv', 'comedy'], date: '2026-11-25T08:00:00-05:00', canonicalUrl: 'http://www.example.com/article/a1.html',
    feeds: { rss: true }, featureTypes: { news: true }, authors: ['Jane Doé'], headline: 'Spider-Man returns to the big screen', wordCount: 7,
    section: 'NEWS', codes: ['ab', 'lengthy'], code: 'long-one', label: 'LONGER', hasAudio: true, edition: 'NEWS' },
  { id: 'a2', site: 'news', tags: ['tv'], date: '2026-11-24T10:00:00Z', canonicalUrl: 'http://www.example.com/press/a2.html',
    feeds: { rss: false }, authors: ['John Smith'], headline: 'Press release', modifiedAt: 1700000000, section: 'Néws',
    eventDates: ['2020-01-01', '2026-01-01'], wordCount: 5.7, codes: ['xyz', '😀😀😀'], code: 'abc', label: 'ÁBC', hasAudio: false },
  { id: 'a3', site: 'news', subsite: 'news-local', tags: ['tv'], date: '2026-11-25T09:00:00Z',
    canonicalUrl: 'http://local.example.com/article/a3.html', headline: 'Subsite story',
    contributors: [{ name: 'Ana', role: 'photo' }, { name: 'Ben', role: 'words', share: [40, 60] }], codes: ['toolong'],
    hasAudio: 'true' },
  { id: 'a4', site: 'style', tags: 'fashion', date: '2026-11-20T00:00:00Z', canonicalUrl: 'http://www.example.org/article/a4.html',
    crosspost: { news: true }, featureTypes: { feature: 'true' }, headline: 'Crossposted fashion',
    contributors: { name: 'Cy', role: 'photo', share: 100 }, eventDates: '2024-06-01', extra: { note: 'secret', at: '2026-01-01' },
    code: '2026-01-01' },
  { id: 'a5', site: 'news', tags: ['movies'], canonicalUrl: 'http://www.example.com/article/a5.html', headline: 'No date at all', teaser: '—',
    authors: ['Mary Jane', 'Smith Jones'], hasAudio: [true, false], feeds: { other: null } },
  { id: 'a6', site: 'news', tags: ['tv', 'drama'], date: '2026-11-25T08:00:00-05:00', canonicalUrl: 'http://www.example.com/article/a6.html',
    syndicatedUrl: '', headline: 'Same date as a1', slug: 'unmapped-slug', modifiedAt: '1700000500', wordCount: '5.0',
    contributors: { unknown: 'x' } },
  { id: 'a7', site: 'politics', tags: ['politics'], date: '2025-01-10', canonicalUrl: 'http://politics.example.com/a7.html',
    authors: 'JANE DOE', headline: 'Date only', teaser: '', featureTypes: [{ news: true }], hasAudio: '', normalizedTags: [['nested-tag']] },
  { id: 'a9', site: 'homes', tags: ['edge'], date: '2020-05-01T00:00:00Z', publishTime: '2020-05-02T00:00:00Z',
    canonicalUrl: 'http://www.example.net/a9.html', crosspost: { shopping: 'true' }, feeds: { newsfeed: [true], rss: 'false' },
    normalizedTags: ['edge-tag'], secondaryAttribution: ['Pat Lee'], headline: 'Edge cases', wordCount: [2, 10] }
];

/**
 * Waits a few milliseconds, so PGlite's clock moves on.
 *
 * @returns {Promise} resolves after the wait
 */
function later() {
  return new Promise(resolve => setTimeout(resolve, 5));
}

/**
 * A `pg`-shaped driver over one PGlite database.
 *
 * @param {PGlite} db - the database
 * @returns {Object} `{ Pool, Client }`
 */
function pgliteDriver(db) {
  /**
   * Runs SQL the way `pg` does: a file of several statements without parameters, or one statement with them.
   *
   * @param {string} sql - the SQL
   * @param {Array} [params] - its parameters
   * @returns {Promise<Object>} `{ rows, rowCount }`
   */
  function query(sql, params) {
    if (!params && /;\s*\S/.test(sql.trim().replace(/;\s*$/, ''))) {
      return db.exec(sql).then(results => results[results.length - 1] || { rows: [] });
    }

    return db.query(sql, params || []);
  }

  /**
   * A pool over the one connection.
   */
  function Pool() {
    this.query = query;
    this.on = () => {};
    this.end = () => Promise.resolve();
    this.connect = () => Promise.resolve({ query, release: () => {} });
  }

  /**
   * A client over the one connection.
   */
  function Client() {
    this.query = query;
    this.connect = () => Promise.resolve();
    this.end = () => Promise.resolve();
  }

  return { Pool, Client };
}

/**
 * An articles request whose query is one bool.
 *
 * @param {Object} clauses - the bool's sections
 * @param {Object} [rest] - the rest of the body
 * @returns {Object} the request
 */
function articleBool(clauses, rest = {}) {
  return { index: 'articles', type: '_doc', body: Object.assign({ query: { bool: clauses } }, rest) };
}

/**
 * Within one site, or cross-posted to it, as a site's list components ask.
 *
 * @param {string} site - the site
 * @returns {Object} the filter clause
 */
function siteOrCrosspost(site) {
  return { bool: { should: [{ term: { [`crosspost.${site}`]: true } }, { term: { site } }], minimum_should_match: 1 } };
}

const NO_SUBSITE = { exists: { field: 'subsite' } };
const NEWEST = { sort: [{ date: 'desc' }] };

/**
 * A search box's request, as a site's search page sends it: one multi_match over headlines, tags and author names,
 * typos corrected to the closest word.
 *
 * @param {string} text - what was typed
 * @param {Object} [options] - more multi_match options
 * @returns {Object} the request, sorted by id
 */
function searchBox(text, options = {}) {
  return { index: 'articles', body: { query: { multi_match: Object.assign({ query: text, fields: ['headline', 'tags', 'authors.normalized'],
    fuzziness: 'AUTO', max_expansions: 1 }, options) }, sort: [{ _id: 'asc' }] } };
}

const CASES = [
  ['site, no subsite, date desc', articleBool({ filter: { term: { site: 'news' } }, must_not: [NO_SUBSITE] }, NEWEST), ['a1', 'a6', 'a2', 'a5']],
  ['site + crossposts', articleBool({ must_not: [NO_SUBSITE], filter: siteOrCrosspost('news') }, NEWEST), ['a1', 'a6', 'a2', 'a4', 'a5']],
  ['terms on tags, scalar tags too', articleBool({ filter: { terms: { tags: ['fashion', 'drama'] } } }, { sort: [{ date: 'asc' }] }), ['a4', 'a6']],
  ['must_not prefix keeps docs', articleBool({ filter: { term: { site: 'news' } },
    must_not: [{ prefix: { canonicalUrl: 'http://www.example.com/press' } }] }, NEWEST), ['a1', 'a6', 'a3', 'a5']],
  ['range now-2d', articleBool({ filter: { range: { date: { gte: 'now-2d' } } } }, NEWEST), ['a1', 'a6', 'a3', 'a2']],
  ['range now-1d/d rounds to day start', articleBool({ filter: { range: { date: { gte: 'now-1d/d', lte: 'now' } } } }, NEWEST), ['a3', 'a2']],
  ['range lte a date includes that whole day', articleBool({ filter: { range: { date: { lte: '2026-11-24' } } } }, NEWEST),
    ['a2', 'a4', 'a7', 'a9']],
  ['range gte a date-only bound in a time zone starts at its local midnight', articleBool({ filter: { range: { date: {
    gte: '2026-11-25', time_zone: '-10:00' } } } }, NEWEST), ['a1', 'a6']],
  ['boolean term matches "true" string', articleBool({ filter: { term: { 'featureTypes.feature': true } } }), ['a4']],
  ['dynamic boolean', articleBool({ filter: { term: { 'crosspost.news': true } } }), ['a4']],
  ['normalized author', articleBool({ filter: { match_phrase: { 'authors.normalized': 'Jane Doe' } } }, NEWEST), ['a1', 'a7']],
  ['unmapped field matches nothing', articleBool({ filter: { term: { slug: 'unmapped-slug' } } }), []],
  ['must_not on unmapped keeps all of site', articleBool({ filter: { term: { site: 'politics' } }, must_not: [{ term: { slug: 'x' } }] }), ['a7']],
  ['exists on empty string keyword', articleBool({ filter: { exists: { field: 'syndicatedUrl' } } }), ['a6']],
  ['match on text field', articleBool({ filter: { match: { headline: 'spider man' } } }), ['a1']],
  ['ids', articleBool({ filter: { ids: { values: ['a2', 'a7', 'nope'] } } }, NEWEST), ['a2', 'a7']],
  ['should clauses alone need one, even at minimum_should_match 0', articleBool({ should: [{ term: { tags: 'tv' } }],
    minimum_should_match: 0 }, NEWEST), ['a1', 'a6', 'a3', 'a2']],
  ['filter-context should clauses alone need one at 0% too', articleBool({ filter: { bool: { should: [{ term: { tags: 'movies' } },
    { term: { tags: 'politics' } }], minimum_should_match: '0%' } } }, { sort: [{ date: 'asc' }] }), ['a7', 'a5']],
  ['should with minimum_should_match 2', articleBool({ should: ['tv', 'comedy', 'drama'].map(tag => ({ term: { tags: tag } })),
    minimum_should_match: 2 }, NEWEST), ['a1', 'a6']],
  ['every should clause required', articleBool({ should: [{ match: { tags: 'tv' } }, { match: { tags: 'drama' } }],
    minimum_should_match: 2 }, NEWEST), ['a6']],
  ['must_not on a bool needing every should clause', articleBool({ filter: { term: { site: 'news' } }, must_not: [NO_SUBSITE,
    { bool: { should: [{ term: { tags: 'tv' } }, { term: { tags: 'comedy' } }], minimum_should_match: 2 } }] }, NEWEST), ['a6', 'a2', 'a5']],
  ['filter-context bool should needs one', articleBool({ filter: { bool: { should: [{ term: { tags: 'movies' } },
    { term: { tags: 'politics' } }] } } }, { sort: [{ date: 'asc' }] }), ['a7', 'a5']],
  ['crosspost "true" string', articleBool({ filter: { term: { 'crosspost.shopping': true } } }), ['a9']],
  ['feed flag true, including inside an array', articleBool({ filter: { term: { 'feeds.newsfeed': true } } }, NEWEST), ['a1', 'a9']],
  ['feed flag false keeps containment, "false" string too', articleBool({ filter: { term: { 'feeds.rss': false } } }, NEWEST), ['a2', 'a9']],
  ['normalizedTags match', articleBool({ filter: { match: { normalizedTags: 'edge-tag' } } }), ['a9']],
  ['a keyword inside an array inside an array matches, as Elasticsearch flattens it', articleBool({ filter: { term: {
    normalizedTags: 'nested-tag' } } }), ['a7']],
  ['secondary attribution, normalized', articleBool({ filter: { match_phrase: { 'secondaryAttribution.normalized': 'Pat Lee' } } }), ['a9']],
  ['sort by publishTime, missing last', articleBool({ filter: { ids: { values: ['a1', 'a9'] } } }, { sort: [{ publishTime: 'desc' }] }),
    ['a9', 'a1']],
  ['numeric range matches any one of several values', articleBool({ filter: { range: { wordCount: { gte: 5 } } } }, NEWEST),
    ['a1', 'a6', 'a2', 'a9']],
  ['numeric range needs one value within every bound', articleBool({ filter: { range: { wordCount: { gte: 3, lte: 5 } } } }), ['a2', 'a6']],
  ['numeric term matches a coerced string', articleBool({ filter: { term: { wordCount: 5 } } }), ['a2', 'a6']],
  ['an integer field truncates a fraction, as Elasticsearch indexes it', articleBool({ filter: { range: { wordCount: { gt: 5 } } } }),
    ['a1', 'a9']],
  ['a fraction never equals an integer field\'s value', articleBool({ filter: { term: { wordCount: 5.7 } } }), []],
  ['a fractional lower bound on an integer field rounds up, as Elasticsearch moves it', articleBool({ filter: { range: { wordCount: {
    gte: 5.5 } } } }), ['a1', 'a9']],
  ['a fractional upper bound on an integer field rounds down', articleBool({ filter: { range: { wordCount: { lte: 5.5 } } } }),
    ['a2', 'a6', 'a9']],
  ['ignore_above leaves a long keyword unindexed', articleBool({ filter: { terms: { codes: ['lengthy', 'toolong'] } } }), []],
  ['ignore_above counts UTF-16 units, as Java does', articleBool({ filter: { term: { codes: '😀😀😀' } } }), []],
  ['ignore_above keeps the short values of an array', articleBool({ filter: { term: { codes: 'ab' } } }), ['a1']],
  ['exists needs a value short enough to index', articleBool({ filter: { exists: { field: 'codes' } } }), ['a1', 'a2']],
  ['exists on a single-valued keyword past ignore_above', articleBool({ filter: { exists: { field: 'code' } } }), ['a2']],
  ['a normalized keyword past ignore_above stays unindexed', articleBool({ filter: { terms: { label: ['longer', 'abc'] } } }), ['a2']],
  ['a keyword past ignore_above sorts as missing', articleBool({ filter: { ids: { values: ['a1', 'a2'] } } }, { sort: [{ code: 'desc' }] }),
    ['a2', 'a1']],
  ['keyword with its own normalizer', articleBool({ filter: { term: { section: 'news' } } }), ['a1', 'a2']],
  ['path through an array of objects', articleBool({ filter: { term: { 'contributors.role': 'photo' } } }), ['a3', 'a4']],
  ['one object of an array names the term', articleBool({ filter: { term: { 'contributors.name': 'Ben' } } }), ['a3']],
  ['numbers through an array of objects', articleBool({ filter: { range: { 'contributors.share': { gte: 50 } } } }), ['a3', 'a4']],
  ['exists through an array of objects', articleBool({ filter: { exists: { field: 'contributors.share' } } }), ['a3', 'a4']],
  ['boolean inside an array of objects', articleBool({ filter: { term: { 'featureTypes.news': true } } }), ['a1', 'a7']],
  ['optional should next to a filter, counted', articleBool({ filter: { term: { site: 'news' } }, should: [{ term: { tags: 'comedy' } }] },
    NEWEST), ['a1', 'a6', 'a3', 'a2', 'a5']],
  ['phrase within one value of several', articleBool({ filter: { match_phrase: { authors: 'Mary Jane' } } }), ['a5']],
  ['phrase never spans two values', articleBool({ filter: { match_phrase: { authors: 'Jane Smith' } } }), []],
  ['range with no bounds needs a value', articleBool({ filter: { range: { date: { gte: null, lte: null } } } }, NEWEST),
    ['a1', 'a6', 'a3', 'a2', 'a4', 'a7', 'a9']],
  ['range over every date of a multi-valued date', articleBool({ filter: { range: { eventDates: { gte: '2025-01-01' } } } }), ['a2']],
  ['range needs one date within every bound', articleBool({ filter: { range: { eventDates: { gte: '2022-01-01', lte: '2023-01-01' } } } }),
    []],
  ['term on any date of a multi-valued date', articleBool({ filter: { term: { eventDates: '2026-01-01' } } }), ['a2']],
  ['sort by the largest of several dates, as the mode asks', articleBool({ filter: { ids: { values: ['a2', 'a4'] } } },
    { sort: [{ eventDates: { order: 'asc', mode: 'max' } }] }), ['a4', 'a2']],
  ['sort by the largest of several numbers', articleBool({ filter: { ids: { values: ['a1', 'a9'] } } }, { sort: [{ wordCount: 'desc' }] }),
    ['a9', 'a1']],
  ['date range reads the field\'s own format', articleBool({ filter: { range: { modifiedAt: { lte: '1700000000' } } } }), ['a2']],
  ['date range reads a number with the field\'s format too', articleBool({ filter: { range: { modifiedAt: { gt: 1700000000 } } } }), ['a6']],
  ['exists counts text with no words', articleBool({ filter: { exists: { field: 'teaser' } } }), ['a5', 'a7']],
  ['a date multi-field reads its parent\'s value, kept under its own name', articleBool({ filter: { exists: { field: 'code.day' } } }),
    ['a4']],
  ['exists on an object needs a value in a field mapped beneath it', articleBool({ filter: { exists: { field: 'contributors' } } }),
    ['a3', 'a4']],
  ['exists on a dynamic object counts any child holding a value', articleBool({ filter: { exists: { field: 'feeds' } } }),
    ['a1', 'a2', 'a9']],
  ['exists on a field under a dynamic object', articleBool({ filter: { exists: { field: 'crosspost.news' } } }), ['a4']],
  ['wildcard * needs a word in a text field', articleBool({ filter: { wildcard: { teaser: '*' } } }), []],
  ['wildcard * finds the text fields holding words', articleBool({ filter: { wildcard: { headline: '*' } } }, { sort: [{ _id: 'asc' }] }),
    ['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a9']],
  ['sort by the smallest of several tags', articleBool({ filter: { ids: { values: ['a1', 'a4', 'a7'] } } }, { sort: [{ tags: 'asc' }] }),
    ['a1', 'a4', 'a7']],
  ['sort by the largest of several tags, as the mode asks', articleBool({ filter: { ids: { values: ['a1', 'a4', 'a7'] } } },
    { sort: [{ tags: { order: 'asc', mode: 'max' } }] }), ['a4', 'a7', 'a1']],
  ['a date term matches its whole day', articleBool({ filter: { term: { date: '2026-11-25' } } }), ['a1', 'a3', 'a6']],
  ['date terms read date math over its precision', articleBool({ filter: { terms: { date: ['2026-11-24', 'now/d'] } } }),
    ['a1', 'a2', 'a3', 'a6']],
  ['a boolean false matches an empty string, which Elasticsearch reads as false', articleBool({ filter: { term: { hasAudio: false } } }),
    ['a2', 'a5', 'a7']],
  ['a boolean true matches true and "true"', articleBool({ filter: { terms: { hasAudio: [true] } } }), ['a1', 'a3', 'a5']],
  ['a prefix on a listed field expands through its listed terms', articleBool({ filter: { prefix: { tags: 'co' } } }), ['a1']],
  ['more like this: documents sharing the like document\'s terms, the document itself left out', { index: 'articles', body: {
    query: { more_like_this: { fields: ['tags'], like: [{ _index: 'articles', _id: 'a1' }], min_term_freq: 1, min_doc_freq: 1 } } } },
  ['a2', 'a3', 'a6']],
  ['more like this needs terms in enough documents', { index: 'articles', body: {
    query: { more_like_this: { fields: ['tags'], like: [{ _id: 'a1' }], min_term_freq: 1, min_doc_freq: 5 } } } }, []],
  ['a search box finds a word in any of its fields', searchBox('screen'), ['a1']],
  ['a search box corrects a typo to the closest word a field holds', searchBox('screan'), ['a1']],
  ['a search box matches a keyword field\'s whole value, typo and all', searchBox('comedi'), ['a1']],
  ['a search box matches a normalized name, one typo away', searchBox('Jane Dee'), ['a1', 'a7']],
  ['a search box finds a long word two typos away through its trigrams', searchBox('crosspsted'), ['a4']],
  ['a search box lowers the trigram floor for a word two typos away sharing few trigrams', searchBox('polticis'), ['a7']],
  ['a search box needing every word finds them in one field', searchBox('press release', { minimum_should_match: '100%' }), ['a2']],
  ['a search box needing every word in one field finds none split across fields', searchBox('press comedy', { minimum_should_match: '100%' }),
    []],
  ['a keyword with the built-in lowercase normalizer matches any case', articleBool({ filter: { term: { edition: 'News' } } }), ['a1']],
  ['a disabled object keeps its contents unindexed', articleBool({ filter: { term: { 'extra.note': 'secret' } } }), []],
  ['exists on a disabled object matches nothing', articleBool({ filter: { exists: { field: 'extra' } } }), []],
  ['must_not clauses alone match the rest', articleBool({ must_not: [{ term: { tags: 'tv' } }] }), ['a4', 'a5', 'a7', 'a9']],
  ['must_not clauses alone match nothing with adjust_pure_negative false', articleBool({ must_not: [{ term: { tags: 'tv' } }],
    adjust_pure_negative: false }), []],
  ['a boolean cursor of 0 pages past false', articleBool({ filter: { ids: { values: ['a1', 'a2', 'a3', 'a5', 'a6'] } } },
    { sort: [{ hasAudio: 'asc' }, { _id: 'asc' }], search_after: [0, 'a2'] }), ['a5', 'a1', 'a3', 'a6']],
  ['a boolean cursor may be "true"', articleBool({ filter: { ids: { values: ['a1', 'a2', 'a3', 'a5', 'a6'] } } },
    { sort: [{ hasAudio: 'asc' }, { _id: 'asc' }], search_after: ['true', 'a1'] }), ['a3', 'a6']],
  ['site or crosspost, newsfeed, no subsite', articleBool({ must_not: [NO_SUBSITE],
    filter: [siteOrCrosspost('shopping'), { term: { 'feeds.newsfeed': true } }] }, NEWEST), ['a9']]
];

describe('postgres', function () {
  this.timeout(120000);

  let db;
  let engine;
  let plain;
  let first;
  let second;

  /**
   * The ids one engine answers a search with.
   *
   * @param {Object} which - an engine
   * @param {Object} query - the request
   * @returns {Promise<string[]>} ids, in order
   */
  async function ids(which, query) {
    return (await which.reader.search(query, { now: NOW })).hits.hits.map(hit => hit._id);
  }

  /**
   * The plan Postgres picks for a translated search.
   *
   * @param {Object} query - the request
   * @returns {Promise<string>} EXPLAIN's output
   */
  async function plan(query) {
    const translation = engine.translate(query, { now: NOW });

    return (await db.query(`EXPLAIN ${translation.sql}`, translation.params)).rows.map(row => row['QUERY PLAN']).join('\n');
  }

  before(async () => {
    const driver = pgliteDriver(db = new PGlite({ extensions: { pg_trgm: trigrams } }));
    const elastic = { put: () => Promise.resolve(), update: () => Promise.resolve(), batch: () => Promise.resolve(), del: () => Promise.resolve() };

    engine = searchPostgres.create({ indices: fixtures.indices(), migrations: fixtures.MIGRATIONS, pg: { driver }, settings: { write: true } });
    plain = searchPostgres.create({ indices: fixtures.withoutColumns(), pg: { driver }, settings: { write: true } });
    first = await engine.migrate();
    second = await engine.migrate();

    engine.install(elastic);
    await engine.settings.refresh();
    for (const { id, ...doc } of ARTICLES) {
      await elastic.put('articles', id, doc);
    }
    await elastic.update('articles', 'a1', { feeds: { newsfeed: true }, hasAudio: true }, false, false);
    await elastic.update('articles', 'missing', { x: 1 }, false, false);
    await elastic.update('articles', 'a8', { site: 'homes', canonicalUrl: 'http://www.example.net/a8.html', date: '2026-01-01' }, false, true);
    await elastic.del('articles', 'a8');
    await elastic.batch([{ index: { _index: 'authors', _id: 'jane-doe' } }, { name: 'Jane Doé', bio: 'Writer' },
      { update: { _index: 'authors', _id: 'john' } }, { doc: { name: 'John', photoUrl: 'x' }, doc_as_upsert: true }]);
  });

  after(() => db && db.close());

  describe('migrations', () => {
    it('apply the package\'s, make every index\'s table, then apply the site\'s, once', async () => {
      const tables = await db.query('SELECT table_name FROM information_schema.tables WHERE table_schema = \'search\' ORDER BY table_name');

      expect(first.applied).to.eql({ package: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17], site: [1, 2, 3] });
      expect(second.applied).to.eql({ package: [], site: [] });
      expect(tables.rows.map(row => row.table_name)).to.eql(['articles', 'authors', 'deletions', 'lists', 'long_terms', 'package_migrations', 'products',
        'schema_migrations', 'terms', 'words']);
    });

    it('read arrays inside arrays and numbers in scientific notation, as Elasticsearch flattens and coerces them', async () => {
      const { rows } = await db.query(`SELECT search.es_keywords('[["news", ["deep"]], "top"]'::jsonb) AS keywords,
        search.es_numbers('[" 1e3 ", "+5", ".5", [7]]'::jsonb) AS numbers, search.es_exists('[[null]]'::jsonb) AS present,
        search.es_numbers(to_jsonb('0.' || repeat('0', 20000) || '1')) AS overlong,
        search.es_flags('[[{"b": [[true]]}], {"a": "true", "c": false, "d": [false]}]'::jsonb) AS flags,
        search.es_true_keys('{"x": [[true]], "y": [false], "z": "true"}'::jsonb) AS keys`);

      expect(rows[0]).to.eql({ keywords: ['news', 'deep', 'top'], numbers: ['1000', '5', '0.5', '7'], present: false, overlong: [],
        flags: ['a', 'b'], keys: ['x', 'z'] });
    });

    it('give a flags column the true keys of an array of objects too, as Elasticsearch flattens it', async () => {
      const { rows } = await db.query('SELECT search.es_true_keys(\'[{"news": true}, [{"x": "true", "y": false}]]\'::jsonb) AS keys, '
        + 'search.es_true_keys(\'{"b": true, "a": [true], "c": false}\'::jsonb) AS object');

      expect(rows[0]).to.eql({ keys: ['news', 'x'], object: ['a', 'b'] });
    });

    it('read a negative zero as Java does, from a string or a negative value too small for a double', async () => {
      const { rows } = await db.query('SELECT search.es_doubles(\'["-0.0", " -0 ", "0", 0, -1e-400, "-1e-400", 1e-400, "x", -2.5]\'::jsonb) AS doubles');

      expect(rows[0].doubles.map(value => Object.is(value, -0) ? '-0' : value)).to.eql(['-0', '-0', 0, 0, '-0', '-0', 0, -2.5]);
    });

    it('read an integer type\'s numbers within its bounds, truncated as Elasticsearch reads each', async () => {
      const { rows } = await db.query(`SELECT search.es_integers('[127.9, 128, -128.5, -129, "300", " 5 "]'::jsonb, 'byte') AS bytes,
        search.es_integers('[2147483647, 2147483647.5, -2147483648, "-2147483649"]'::jsonb, 'integer') AS integers,
        search.es_integers('["9223372036854775807.9", 9223372036854775808, -9223372036854775808]'::jsonb, 'long') AS longs`);

      expect(rows[0]).to.eql({ bytes: ['127', '-128', '5'], integers: ['2147483647', '-2147483648'],
        longs: ['9223372036854775807', '-9223372036854775808'] });
    });

    it('read a double field\'s numbers as the doubles Elasticsearch keeps, leaving out what Java reads as infinite', async () => {
      const { rows } = await db.query(`SELECT search.es_doubles('["9007199254740993", 9007199254740993, 0.1, " 1e3 ", [-2.5]]'::jsonb) AS doubles,
        search.es_doubles(to_jsonb(2::numeric ^ 1024 - 2::numeric ^ 970 - 1)) AS largest,
        search.es_doubles(jsonb_build_array(2::numeric ^ 1024 - 2::numeric ^ 970, '1e400'::jsonb, '"1e9999"'::jsonb)) AS infinite,
        search.es_doubles(jsonb_build_array(5::numeric ^ 1075 * 1e-1075, 1e-400, 5::numeric ^ 1075 * 1e-1075 + 1e-1100)) AS tiny,
        search.es_doubles('"9007199254740993"'::jsonb) && ARRAY[9007199254740992]::float8[] AS matched`);

      expect(rows[0]).to.eql({ doubles: [9007199254740992, 9007199254740992, 0.1, 1000, -2.5], largest: [Number.MAX_VALUE], infinite: [],
        tiny: [0, 0, Number.MIN_VALUE], matched: true });
    });

    it('keep every GIN index\'s pending list at 64 kB', async () => {
      const { rows } = await db.query(`SELECT c.relname, c.reloptions FROM pg_class AS c JOIN pg_am AS a ON a.oid = c.relam
        JOIN pg_namespace AS n ON n.oid = c.relnamespace WHERE n.nspname = 'search' AND a.amname = 'gin'`);

      expect(rows.length).to.be.above(5);
      rows.forEach(row => expect(row.reloptions, row.relname).to.include('gin_pending_list_limit=64'));
    });

    it('add each declared column as a stored column', async () => {
      const columns = await db.query(`SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'search' AND table_name = 'articles' AND is_generated = 'ALWAYS' ORDER BY column_name`);

      expect(columns.rows.map(row => row.column_name)).to.have.length(18);
      expect(engine.checkColumns()).to.eql([]);
    });
  });

  describe('the copy', () => {
    it('writes what Elasticsearch stores, merges updates and precomputes dates and normalized names', async () => {
      const a1 = (await db.query('SELECT doc, norm FROM search.articles WHERE id = $1', ['a1'])).rows[0];
      const count = (await db.query('SELECT count(*)::int AS n FROM search.articles')).rows[0].n;

      expect(a1.doc.feeds).to.eql({ rss: true, newsfeed: true });
      expect(a1.norm.date).to.equal(values.parseDate('2026-11-25T08:00:00-05:00'));
      expect(a1.norm['authors.normalized']).to.eql(['jane doe']);
      expect(count).to.equal(8);
      expect(engine.writer.stats).to.include({ put: 9, update: 4, delete: 1, failed: 0 });
    });
  });

  describe('queries', () => {
    CASES.forEach(([name, query, expected]) => {
      it(`${name}, with and without stored columns`, async () => {
        expect(await ids(engine, query)).to.eql(expected);
        expect(await ids(plain, query)).to.eql(expected);
      });
    });

    it('read stored columns wherever the query touches a declared field', async () => {
      for (const [name, query] of CASES) {
        // The SQL the reader ran, with what it looked up first.
        const sql = (await engine.reader.search(query, { now: NOW }))._readModel.sql;
        // exists on a flag object reads its values, which its flags column (true keys only) doesn't hold.
        const body = JSON.stringify(query.body).replace(/"exists":\{"field":"(crosspost|feeds)[^"]*"\}/g, '');
        const touched = /site|tags|date|crosspost|feeds|canonicalUrl|authors\.normalized|secondaryAttribution|normalizedTags|syndicatedUrl|publishTime/
          .test(body);

        // A query that can match nothing reads no field at all.
        expect(sql.includes('d.f_') || !touched || / WHERE (FALSE|\(FALSE( OR FALSE)*\)) /.test(sql), name).to.equal(true);
      }
    });

    it('rank a filter-weight function_score\'s primary matches first, then the secondary ones', async () => {
      const query = { index: 'articles', body: {
        query: { function_score: { functions: [
          { filter: { bool: { filter: { term: { tags: 'comedy' } } } }, weight: 20 },
          { filter: { bool: { filter: { term: { site: 'news' } } } }, weight: 10 }
        ], score_mode: 'max', min_score: 10 } },
        sort: [{ _score: 'desc' }, { date: 'desc' }]
      } };

      expect(await ids(engine, query)).to.eql(['a1', 'a6', 'a3', 'a2', 'a5']);
    });

    it('apply a function_score\'s boost_mode before its min_score', async () => {
      /**
       * A match_all function_score weighting every document 2, with a minimum score.
       *
       * @param {number} minScore - the minimum
       * @returns {Object} the request
       */
      function summed(minScore) {
        return { index: 'articles', body: { query: { function_score: { query: { match_all: {} }, functions: [{ weight: 2 }],
          score_mode: 'max', boost_mode: 'sum', min_score: minScore } } } };
      }

      expect(await ids(engine, summed(3))).to.eql(['a1', 'a2', 'a3', 'a4', 'a5', 'a6', 'a7', 'a9']);
      expect(await ids(engine, summed(3.5))).to.eql([]);
    });

    it('apply a function_score\'s own boost to its query\'s score, never its functions\'', async () => {
      /**
       * A function_score weighting every document 2, with a boost of 2 and a minimum score of 3.
       *
       * @param {string} boostMode - how the functions combine with the query's score
       * @returns {Object} the request
       */
      function boosted(boostMode) {
        return { index: 'articles', body: { query: { function_score: { functions: [{ weight: 2 }], score_mode: 'max', boost: 2,
          boost_mode: boostMode, min_score: 3 } } } };
      }

      expect(await ids(engine, boosted('multiply'))).to.have.length(8);
      expect(await ids(engine, boosted('replace'))).to.eql([]);
    });

    it('page with search_after strictly after the cursor, skipping ties as Elasticsearch does', async () => {
      const page = articleBool({ filter: { term: { site: 'news' } } }, { sort: [{ date: 'desc' }], size: 1 });
      const result = await engine.reader.search(page, { now: NOW });
      const next = articleBool({ filter: { term: { site: 'news' } } }, { sort: [{ date: 'desc' }], size: 1, search_after: result.hits.hits[0].sort });

      expect(result.hits.hits.map(hit => hit._id)).to.eql(['a1']);
      expect(result.hits.total).to.equal(5);
      expect(await ids(engine, next)).to.eql(['a3']);
    });

    it('sort missing dates last, with Elasticsearch\'s stand-in sort value', async () => {
      const result = await engine.reader.search(articleBool({ filter: { term: { site: 'news' } } }, { sort: [{ date: 'asc' }] }), { now: NOW });
      const last = result.hits.hits[result.hits.hits.length - 1];

      expect(last._id).to.equal('a5');
      expect(last.sort[0]).to.equal(translator.MISSING_LAST_ASC);
    });

    it('sort booleans by Elasticsearch\'s numbers, 1 for true and 0 for false', async () => {
      const result = await engine.reader.search(articleBool({ filter: { ids: { values: ['a1', 'a2', 'a3', 'a5', 'a6'] } } },
        { sort: [{ hasAudio: 'desc' }, { _id: 'asc' }] }), { now: NOW });

      expect(result.hits.hits.map(hit => hit.sort)).to.eql([[1, 'a1'], [1, 'a3'], [1, 'a5'], [0, 'a2'],
        [translator.MISSING_LAST_DESC, 'a6']]);
    });

    it('list every term of a listed field, recounting how many documents hold each', async () => {
      await listsModule.refreshCounts(db, engine.catalog);

      const { rows } = await db.query('SELECT term, documents FROM search.terms WHERE index_name = $1 AND field = $2 ORDER BY term',
        ['articles', 'tags']);

      expect(rows.map(row => [row.term, row.documents])).to.eql([['comedy', 1], ['drama', 1], ['edge', 1], ['fashion', 1], ['movies', 1],
        ['politics', 1], ['tv', 4]]);
    });

    it('match a double field\'s value as the double Elasticsearch keeps, in the document as in the query', async () => {
      /**
       * A products search sorted by price.
       *
       * @param {Object} clause - the query
       * @returns {Object} the request
       */
      function products(clause) {
        return { index: 'products', body: { query: clause, sort: [{ price: 'asc' }, { _id: 'asc' }] } };
      }

      await engine.writer.put('products', 'exact', { title: 'Exact', price: '9007199254740993' });
      await engine.writer.put('products', 'next', { title: 'Next', price: [9007199254740994, 1] });
      await engine.writer.put('products', 'malformed', { title: 'Malformed', price: 'foo' });
      await engine.writer.put('products', 'huge', { title: 'Huge', price: 2 ** 63 });
      await engine.writer.put('products', 'bigger', { title: 'Bigger', price: 1e20 });
      await engine.writer.put('products', 'negative-zero', { title: 'Negative zero', price: '-0.0' });
      await engine.writer.put('products', 'zero', { title: 'Zero', price: 0 });
      await engine.writer.put('products', 'infinite', { title: 'Infinite', price: ['1e400', 1] });
      await engine.writer.put('products', 'two', { title: 'Two', price: 2 });

      try {
        expect(await ids(engine, products({ term: { price: '9007199254740993' } }))).to.eql(['exact']);
        expect(await ids(engine, products({ term: { price: 9007199254740992 } }))).to.eql(['exact']);
        expect(await ids(engine, products({ range: { price: { gt: '9007199254740993' } } }))).to.eql(['next', 'huge', 'bigger']);
        expect((await engine.reader.search(products({ ids: { values: ['exact', 'next'] } }), { now: NOW })).hits.hits.map(hit => hit.sort))
          .to.eql([[1, 'next'], [9007199254740992, 'exact']]);
        // A value no number reads from, which Elasticsearch leaves out under ignore_malformed, isn't there.
        expect(await ids(engine, products({ exists: { field: 'price' } })))
          .to.have.members(['next', 'exact', 'huge', 'bigger', 'negative-zero', 'zero', 'infinite', 'two']);
        // Elasticsearch leaves 1e400 out, so the sum is 1, ahead of 2.
        expect(await ids(engine, { index: 'products', body: { query: { ids: { values: ['infinite', 'two'] } },
          sort: [{ price: { order: 'asc', mode: 'sum' } }] } })).to.eql(['infinite', 'two']);

        // Elasticsearch tells -0.0 from 0, ordering it just below.
        const zeros = { ids: { values: ['negative-zero', 'zero', 'next'] } };

        expect(await ids(engine, products({ bool: { filter: [zeros, { term: { price: 0 } }] } }))).to.eql(['zero']);
        expect(await ids(engine, products({ bool: { filter: [zeros, { term: { price: '-0.0' } }] } }))).to.eql(['negative-zero']);
        expect(await ids(engine, products({ bool: { filter: [zeros, { range: { price: { gte: 0, lt: 2 } } }] } }))).to.eql(['zero', 'next']);
        expect(await ids(engine, products({ bool: { filter: [zeros, { range: { price: { lt: 0 } } }] } }))).to.eql(['negative-zero']);
        expect(await ids(engine, products({ bool: { filter: [zeros, { range: { price: { gt: '-0', lte: 0 } } }] } }))).to.eql(['zero']);

        // A price of 2^63 is a real cursor, not Long.MAX standing in for a missing price; a missing one sorts at infinity.
        const page = { index: 'products', body: { query: { ids: { values: ['huge', 'bigger', 'malformed'] } }, sort: [{ price: 'asc' }], size: 1 } };
        const first = await engine.reader.search(page, { now: NOW });
        const second = await engine.reader.search(Object.assign({}, page, { body: Object.assign({}, page.body, { search_after: first.hits.hits[0].sort }) }),
          { now: NOW });
        const all = await engine.reader.search(Object.assign({}, page, { body: Object.assign({}, page.body, { size: 3 }) }), { now: NOW });

        expect(first.hits.hits.map(hit => [hit._id, hit.sort])).to.eql([['huge', [2 ** 63]]]);
        expect(second.hits.hits.map(hit => hit._id)).to.eql(['bigger']);
        expect(all.hits.hits.map(hit => hit.sort[0])).to.eql([2 ** 63, 1e20, 'Infinity']);
      } finally {
        await db.query('DELETE FROM search.products WHERE id IN (\'exact\', \'next\', \'malformed\', \'huge\', \'bigger\', '
          + '\'negative-zero\', \'zero\', \'infinite\', \'two\')');
      }
    });

    it('correct a typo to a keyword value one character away, whatever the character', async () => {
      await db.query('INSERT INTO search.words (index_name, field, word) VALUES ($1, $2, $3)', ['articles', 'tags', 'CAT']);

      try {
        const spelled = (await engine.reader.search(searchBox('BAT'), { now: NOW }))._readModel.params;

        expect(JSON.stringify(spelled)).to.include('"CAT"');
      } finally {
        await db.query('DELETE FROM search.words WHERE index_name = $1 AND field = $2 AND word = $3', ['articles', 'tags', 'CAT']);
      }
    });

    it('read a decimal or scientific epoch date as Elasticsearch does, truncated to the millisecond', async () => {
      await engine.writer.put('products', 'decimal-epoch', { title: 'Decimal epoch', date: '1700000000000.5' });
      await engine.writer.put('products', 'scientific-epoch', { title: 'Scientific epoch', date: '1.7000000000019e12' });

      try {
        const query = { index: 'products', body: { query: { bool: { filter: [{ exists: { field: 'date' } },
          { range: { date: { gte: 1700000000000, lte: 1700000000001 } } }] } }, sort: [{ _id: 'asc' }] } };

        expect(await ids(engine, query)).to.eql(['decimal-epoch', 'scientific-epoch']);
        expect((await db.query('SELECT norm->\'date\' AS date FROM search.products WHERE id = $1', ['scientific-epoch'])).rows[0].date)
          .to.equal(1700000000001);
      } finally {
        await db.query('DELETE FROM search.products WHERE id IN (\'decimal-epoch\', \'scientific-epoch\')');
      }
    });

    it('copy a keyword too long for a B-tree in a listed field, refusing a prefix its list may not answer', async () => {
      const notes = searchPostgres.create({ indices: { notes: { mapping: { _doc: { properties: { tags: { type: 'keyword' } } } },
        termLists: ['tags'], wordLists: ['tags'] } }, pg: { driver: pgliteDriver(db) }, settings: { write: true } });
      let seed = 12345;
      // Pseudo-random letters, which Postgres can't compress below a B-tree entry's limit of 2,704 bytes.
      const long = Array.from({ length: 3000 }, () => {
        seed = (seed * 1103515245 + 12345) % 2147483648;

        return 'abcdefghijklmnopqrstuvwxyz'[Math.floor(seed / 65536) % 26];
      }).join('');

      await notes.migrate();
      expect(await notes.writer.put('notes', 'n1', { tags: [long, 'short'] })).to.equal(true);

      const listed = await db.query('SELECT term FROM search.terms WHERE index_name = $1 ORDER BY term', ['notes']);
      const noted = await db.query('SELECT field FROM search.long_terms WHERE index_name = $1', ['notes']);
      const refused = await notes.reader.search({ index: 'notes', body: { query: { prefix: { tags: 'ab' } } } }, { now: NOW }).catch(err => err);

      expect(listed.rows.map(row => row.term)).to.eql(['short']);
      expect(noted.rows).to.eql([{ field: 'tags' }]);
      expect(refused).to.include({ refused: true, reason: 'prefix on a field holding a term too long to list' });
      expect(await ids(notes, { index: 'notes', body: { query: { term: { tags: long } } } })).to.eql(['n1']);
    });

    it('filter _source and answer counts and mget', async () => {
      const sourced = await engine.reader.search(articleBool({ filter: { ids: { values: ['a1'] } } },
        { _source: { include: ['canonicalUrl', 'feeds.rss'] } }), { now: NOW });
      const docs = await engine.reader.mget('authors', ['jane-doe', 'nobody'], ['name']);

      expect(sourced.hits.hits[0]._source).to.eql({ canonicalUrl: 'http://www.example.com/article/a1.html', feeds: { rss: true } });
      expect(await engine.reader.count({ index: 'articles', body: { query: { term: { tags: 'tv' } } } })).to.equal(4);
      expect(docs.docs.map(doc => doc.found)).to.eql([true, false]);
      expect(docs.docs[0]._source).to.eql({ name: 'Jane Doé' });
    });
  });

  describe('author lookups', () => {
    before(async () => {
      const people = [['ana', 'Ana Lima-Torres'], ['theo', 'Theo Park-Ellison'], ['rosa', 'Rosa-Maria Quint'], ['zz-sam', 'Sam Rivera'],
        ['aa-alex', 'Alex Kim, Sam Rivera'], ['zz-morgan', 'Morgan'], ['aa-casey', 'Casey Morgan'], ['ab-riley', 'Riley Morgan']];

      for (const [id, name] of people) {
        await engine.writer.put('authors', id, { name });
      }
    });

    /**
     * A byline lookup: the author whose name matches a phrase.
     *
     * @param {string} name - the phrase
     * @returns {Object} the request
     */
    function byline(name) {
      return { index: 'authors', body: { query: { bool: { must: [{ match_phrase: { name: { query: name } } }] } } } };
    }

    it('match a normalized name exactly', async () => {
      expect(await ids(engine, { index: 'authors', body: { query: { term: { 'name.normalized': 'jane doe' } } } })).to.eql(['jane-doe']);
    });

    it('match a name phrase through the stored column, as without it', async () => {
      expect(engine.translate(byline('Jane Doé')).sql).to.include('d.f_name_tsv');
      expect(await ids(engine, byline('Jane Doé'))).to.eql(['jane-doe']);
      expect(await ids(plain, byline('Jane Doé'))).to.eql(['jane-doe']);
    });

    it('find hyphenated names, which Postgres indexes whole as well as in parts', async () => {
      for (const [name, id] of [['Ana Lima-Torres', 'ana'], ['Theo Park-Ellison', 'theo'], ['Rosa-Maria Quint', 'rosa'], ['Park-Ellison', 'theo']]) {
        expect(await ids(engine, byline(name)), name).to.eql([id]);
        expect(await ids(plain, byline(name)), `${name} without the column`).to.eql([id]);
      }
    });

    it('rank the shorter, exact name first, as Elasticsearch\'s relevance does', async () => {
      expect((await ids(engine, byline('Sam Rivera')))[0]).to.equal('zz-sam');
      expect((await ids(engine, byline('Morgan')))[0]).to.equal('zz-morgan');
    });
  });

  describe('plans on a filled table', () => {
    before(async () => {
      await db.exec(`INSERT INTO search.articles (id, doc, norm)
        SELECT 'gen' || g, jsonb_build_object('site', CASE WHEN g % 20 = 0 THEN 'shopping' WHEN g % 4 = 0 THEN 'news' ELSE 'politics' END,
            'tags', jsonb_build_array('t' || (g % 500)), 'feeds', jsonb_build_object('newsfeed', g % 100 <> 0),
            'crosspost', CASE WHEN g % 50 = 0 THEN jsonb_build_object('shopping', true) ELSE '{}'::jsonb END,
            'canonicalUrl', 'http://www.example.com/' || g || '.html'),
          jsonb_build_object('date', 1700000000000 + g * 1000, 'authors.normalized', jsonb_build_array('author ' || (g % 3000)))
        FROM generate_series(1, 60000) AS g; ANALYZE search.articles;`);
    });

    it('use indexes for a site\'s newsfeed and an author\'s page', async () => {
      const newsfeed = await plan(articleBool({ must_not: [NO_SUBSITE], filter: [siteOrCrosspost('shopping'), { term: { 'feeds.newsfeed': true } }] },
        { sort: [{ date: 'desc' }], size: 10 }));
      const author = await plan(articleBool({ filter: { match_phrase: { 'authors.normalized': 'Author 7' } } }, NEWEST));

      expect(newsfeed).not.to.include('Seq Scan');
      expect(author).to.include('articles_f_authors_normalized_idx');
    });

    it('answer a list needing every one of its tags from the tag index', async () => {
      const text = await plan(articleBool({ should: [{ match: { tags: 't7' } }, { match: { tags: 't8' } }], minimum_should_match: 2 },
        { sort: [{ date: 'desc' }], size: 10 }));

      expect(text).to.include('articles_f_tags_idx');
      expect(text).not.to.include('Seq Scan');
    });

    it('walk the date index when many tags are excluded', async () => {
      const excluded = [];

      for (let n = 1; n <= 19; n++) {
        excluded.push({ match: { tags: `t${n}` } });
      }

      const text = await plan(articleBool({ must_not: [NO_SUBSITE].concat(excluded), filter: siteOrCrosspost('news') },
        { sort: [{ date: 'desc' }], size: 10 }));

      expect(text).to.include('articles_f_date_idx');
      expect(text).not.to.include('Seq Scan');
    });
  });

  describe('backfill and repair from Clay\'s tables', () => {
    /**
     * Publishes or unpublishes a page with one product on it.
     *
     * @param {string} page - the page's draft id
     * @param {string} product - the product's instance id
     * @param {boolean} published - whether the draft row says published
     * @returns {Promise} resolves once stored
     */
    async function page(page, product, published) {
      await db.query(`INSERT INTO public.pages (id, data, meta) VALUES ($1, '{}', $2), ($3, $4, '{}')
        ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, meta = EXCLUDED.meta`, [
        page, JSON.stringify({ published, publishTime: new Date().toISOString() }),
        `${page}@published`, JSON.stringify({ main: [`example.com/_components/product/instances/${product}@published`] })
      ]);
    }

    /**
     * Builds product documents from published pages, two pages at a time.
     *
     * @param {Object} params - `{ client, after, since, until }`
     * @returns {Promise<Object>} `{ items, next, read }`
     */
    async function documents({ client, after, since, until }) {
      const pages = await searchPostgres.clay.publishedPages(client, { after, since, until, limit: 2 });
      const refs = pages.flatMap(published => searchPostgres.clay.pageRefs(published.data).map(ref => ({ ref, pageUri: published.id })));
      const rows = refs.length ? await searchPostgres.clay.componentRows(client, 'product', refs.map(item => item.ref)) : [];
      const data = new Map(rows.map(row => [row.id, row.data]));

      return {
        items: refs.map(({ ref, pageUri }) => data.has(ref) ? { id: ref, doc: Object.assign({ pageUri }, data.get(ref)) } : { id: ref, error: 'missing' }),
        next: pages.length < 2 ? null : pages[pages.length - 1].draftId,
        read: pages.length
      };
    }

    let products;

    before(async () => {
      const indices = fixtures.indices();

      indices.products.source = Object.assign({ documents }, searchPostgres.clay.unpublishedSweep('pageUri'));
      products = searchPostgres.create({ indices, migrations: fixtures.MIGRATIONS, pg: { driver: pgliteDriver(db) }, settings: { reconcile: true } });

      await db.exec(`CREATE TABLE public.pages (id text PRIMARY KEY, data jsonb, meta jsonb);
        CREATE SCHEMA components; CREATE TABLE components."product" (id text PRIMARY KEY, data jsonb);`);
      await db.query(`INSERT INTO components."product" (id, data) VALUES
        ('example.com/_components/product/instances/x1@published', '{"title": "Kettle", "tags": ["kitchen"]}'),
        ('example.com/_components/product/instances/x2@published', '{"title": "Lamp", "tags": ["home"]}'),
        ('example.com/_components/product/instances/x3@published', '{"title": "Chair", "tags": ["home"]}')`);
      await page('example.com/_pages/p1', 'x1', true);
      await page('example.com/_pages/p2', 'x2', true);
      await page('example.com/_pages/p3', 'x3', false);
      await page('example.com/_pages/p4', 'x4', true);
    });

    it('fills an index from the site\'s source, page by page', async () => {
      const job = await products.backfill('products');
      const stored = await db.query('SELECT id FROM search.products ORDER BY id');

      expect(job).to.include({ read: 3, written: 2, failed: 1, cursor: null });
      expect(stored.rows.map(row => row.id)).to.eql([
        'example.com/_components/product/instances/x1@published',
        'example.com/_components/product/instances/x2@published'
      ]);
      expect(await ids(products, { index: 'products', body: { query: { term: { tags: 'kitchen' } } } }))
        .to.eql(['example.com/_components/product/instances/x1@published']);
    });

    it('rewrites what changed and deletes what is no longer published', async () => {
      await db.query('UPDATE components."product" SET data = \'{"title": "Kettle", "tags": ["kitchen", "sale"]}\' WHERE id LIKE \'%x1@published\'');
      await page('example.com/_pages/p2', 'x2', false);
      await products.writer.put('products', 'stale', { pageUri: 'example.com/_pages/p9@published' });

      const run = await products.repair.runOnce({ lookbackHours: 1 });
      const stored = await db.query('SELECT id, doc FROM search.products ORDER BY id');

      expect(run).to.include({ rewritten: 1, added: 0, deleted: 2, failed: 1 });
      expect(stored.rows.map(row => row.id)).to.eql(['example.com/_components/product/instances/x1@published']);
      expect(stored.rows[0].doc.tags).to.eql(['kitchen', 'sale']);
    });

    it('copy an index without a source from Elasticsearch, then remove what Elasticsearch doesn\'t have', async () => {
      const copied = 'example.com/_components/product/instances/es1@published';
      const pages = [[{ _id: copied, _source: { title: 'Copied one', tags: ['es'] }, sort: [copied] }], []];
      const es = { indices: { refresh: async () => ({ _shards: { total: 2, successful: 1, failed: 0 } }) }, search: async ({ body }) => ({ hits: { hits: pages[body.search_after ? 1 : 0] } }) };
      const indices = fixtures.indices();

      delete indices.products.source;

      const copier = searchPostgres.create({ indices, pg: { driver: pgliteDriver(db) }, elasticsearch: () => es });

      await later();

      const job = await copier.backfill('products', { limit: 10 });
      const stored = await db.query('SELECT id FROM search.products ORDER BY id');

      expect(job).to.include({ source: 'elasticsearch', read: 1, written: 1, failed: 0 });
      expect(job.removed).to.be.above(0);
      expect(stored.rows.map(row => row.id)).to.eql([copied]);
      expect((await db.query('SELECT count(*)::int AS n FROM search.deletions WHERE table_name = $1', ['search.products'])).rows[0].n)
        .to.be.at.least(job.removed);
    });

    it('never replace a copy written, or bring back one deleted, after they read their source', async () => {
      const id = 'example.com/_components/product/instances/live@published';
      const readAt = await writerModule.readTime(db);

      await products.writer.put('products', id, { title: 'Live' });
      await products.writer.put('products', `${id}-gone`, { title: 'Gone' });
      await products.writer.del('products', `${id}-gone`);

      expect(await products.writer.putFromSource('products', id, { title: 'Stale' }, readAt)).to.equal('newer');
      expect(await products.writer.putFromSource('products', `${id}-gone`, { title: 'Gone' }, readAt)).to.equal('newer');
      expect(await products.writer.deleteFromSource('products', id, readAt)).to.equal('newer');
      expect((await db.query('SELECT doc FROM search.products WHERE id = $1', [id])).rows[0].doc).to.eql({ title: 'Live' });
      expect((await db.query('SELECT id FROM search.products WHERE id = $1', [`${id}-gone`])).rows).to.eql([]);

      // PGlite's clock counts milliseconds, so a read in the same millisecond as a write would count as no later.
      await later();
      expect(await products.writer.putFromSource('products', id, { title: 'Rebuilt' }, await writerModule.readTime(db))).to.equal('written');
      expect((await db.query('SELECT doc FROM search.products WHERE id = $1', [id])).rows[0].doc).to.eql({ title: 'Rebuilt' });
      await later();
      expect(await products.writer.deleteFromSource('products', id, await writerModule.readTime(db))).to.equal('deleted');
    });
  });
});
