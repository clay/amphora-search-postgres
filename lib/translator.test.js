'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const fixtures = require('../test/fixtures/indices');

const NOW = Date.parse('2026-11-25T12:00:00Z');
const translator = lib.create(catalogModule.create({ indices: fixtures.indices() }));

/**
 * An articles request.
 *
 * @param {Object} body - the request body
 * @returns {Object} the request
 */
function articles(body) {
  return { index: 'articles', type: '_doc', body };
}

/**
 * An articles request whose query is one bool.
 *
 * @param {Object} clauses - the bool's sections
 * @param {Object} [rest] - the rest of the body
 * @returns {Object} the request
 */
function articleBool(clauses, rest = {}) {
  return articles(Object.assign({ query: { bool: clauses } }, rest));
}

/**
 * The WHERE clause of a translated search.
 *
 * @param {Object} result - from translate
 * @returns {string} the SQL between WHERE and ORDER BY
 */
function where(result) {
  return result.sql.slice(result.sql.indexOf(' WHERE '), result.sql.indexOf(' ORDER BY '));
}

describe(dirname, () => {
  describe(filename, () => {
    describe('translate', () => {
      it('reads the stored columns for site, subsite and the date sort', () => {
        const result = translator.translate(articleBool({
          filter: { term: { site: 'news' } },
          must_not: [{ exists: { field: 'subsite' } }]
        }, { sort: [{ date: 'desc' }], size: 20 }), { now: NOW });

        expect(result.sql).to.include('d.f_site = ANY($1::text[])');
        expect(result.sql).to.include('(d.f_subsite IS NOT NULL) IS NOT TRUE');
        expect(result.sql).to.include('ORDER BY d.f_date DESC NULLS LAST, d.id ASC');
        expect(result.params).to.eql([['news'], 20, 0]);
        expect(result.explicitSort).to.equal(true);
      });

      it('matches tags through es_keywords so scalar and array values both match', () => {
        const result = translator.translate(articleBool({ filter: { terms: { tags: ['tv', 'film'] } } }));
        const products = translator.translate({ index: 'products', body: { query: { terms: { tags: ['tv'] } } } });

        expect(result.sql).to.include('d.f_tags && $1::text[]');
        expect(products.sql).to.include('search.es_keywords(d.doc->\'tags\') && $1::text[]');
        expect(result.params[0]).to.eql(['tv', 'film']);
      });

      it('wraps must_not clauses so a missing field keeps the document', () => {
        const result = translator.translate(articleBool({ must_not: [{ prefix: { canonicalUrl: 'http://www.example.com/press' } }] }));

        expect(result.sql).to.include('(d.f_canonical_url LIKE $1) IS NOT TRUE');
        expect(result.params[0]).to.equal('http://www.example.com/press%');
      });

      it('writes must_not without COALESCE, which Postgres can only guess at, so many excluded tags still plan well', () => {
        const result = translator.translate(articleBool({
          must_not: ['review', 'reviews', 'criticism'].map(tag => ({ match: { tags: tag } }))
        }));

        expect(where(result)).to.include('(d.f_tags && $1::text[]) IS NOT TRUE AND (d.f_tags && $2::text[]) IS NOT TRUE');
        expect(where(result)).not.to.include('COALESCE');
      });

      it('escapes LIKE wildcards in a prefix', () => {
        const result = translator.translate(articleBool({ filter: { prefix: { canonicalUrl: 'http://a.com/50%_off' } } }));

        expect(result.params[0]).to.equal('http://a.com/50\\%\\_off%');
      });

      it('evaluates date math against the given now, rounding gte down', () => {
        const result = translator.translate(articleBool({ filter: { range: { date: { gte: 'now-1d/d', lte: 'now' } } } }), { now: NOW });

        expect(result.params.slice(0, 2)).to.eql([Date.parse('2026-11-24T00:00:00Z'), NOW]);
      });

      it('matches nothing for a field the mapping leaves out', () => {
        const result = translator.translate(articleBool({ filter: { term: { slug: 'x' } } }));

        expect(result.sql).to.include('WHERE (FALSE)');
      });

      it('matches a boolean field as a JSON boolean or the string, at any level also inside an array', () => {
        const indices = fixtures.indices();

        indices.articles.indexedFlags = [];

        const result = lib.create(catalogModule.create({ indices })).translate(articleBool({ filter: { term: { 'featureTypes.news': true } } }));

        expect(result.params.slice(0, 8)).to.eql([
          '{"featureTypes":{"news":true}}', '{"featureTypes":[{"news":true}]}', '{"featureTypes":{"news":[true]}}',
          '{"featureTypes":[{"news":[true]}]}', '{"featureTypes":{"news":"true"}}', '{"featureTypes":[{"news":"true"}]}',
          '{"featureTypes":{"news":["true"]}}', '{"featureTypes":[{"news":["true"]}]}'
        ]);
        expect(result.sql.match(/d\.doc @> \$\d+::jsonb/g)).to.have.length(8);
      });

      it('normalizes values for a normalized keyword subfield', () => {
        const result = translator.translate(articleBool({ filter: { term: { 'authors.normalized': 'Zoë Ånd' } } }));

        expect(result.sql).to.include('d.f_authors_normalized && $1::text[]');
        expect(result.params[0]).to.eql(['zoe and']);
      });

      it('requires one should clause in filter context, as Elasticsearch 6 does', () => {
        const result = translator.translate(articleBool({
          filter: { bool: { should: [{ term: { tags: 'a' } }, { term: { tags: 'b' } }] } }
        }));

        expect(result.sql).to.include('(d.f_tags && $1::text[] OR d.f_tags && $2::text[])');
      });

      it('treats should as optional next to a filter in query context', () => {
        const result = translator.translate(articleBool({ filter: { term: { site: 'news' } }, should: [{ term: { tags: 'a' } }] }));

        expect(result.sql).to.not.include(' OR ');
      });

      it('matches everything for a bool with no clauses, whatever its minimum_should_match', () => {
        const result = translator.translate({ index: 'products', body: { query: { bool: { minimum_should_match: 1 } }, size: 1000 } });

        expect(result.sql).to.include('WHERE TRUE');
      });

      it('matches nothing when more should clauses are required than given', () => {
        const result = translator.translate(articleBool({ filter: { term: { site: 'news' } }, minimum_should_match: 1 }));

        expect(result.sql).to.include('AND FALSE');
      });

      it('needs one should clause of a bool with no must or filter, even at minimum_should_match 0', () => {
        const pure = translator.translate(articleBool({ should: [{ term: { tags: 'tv' } }], minimum_should_match: 0 }));
        const filtered = translator.translate(articleBool({ filter: { bool: { should: [{ term: { tags: 'tv' } }, { term: { tags: 'a' } }],
          minimum_should_match: '0%' } } }));
        const optional = translator.translate(articleBool({ filter: { term: { site: 'news' } }, should: [{ term: { tags: 'tv' } }],
          minimum_should_match: 0 }));

        expect(where(pure)).to.include('(d.f_tags && $1::text[])');
        expect(where(filtered)).to.include('(d.f_tags && $1::text[] OR d.f_tags && $2::text[])');
        expect(where(optional)).not.to.include('d.f_tags');
      });

      it('matches nothing for must_not clauses alone when adjust_pure_negative is false, as Elasticsearch adds no match-all', () => {
        const strict = translator.translate(articleBool({ must_not: [{ term: { tags: 'tv' } }], adjust_pure_negative: false }));
        const adjusted = translator.translate(articleBool({ must_not: [{ term: { tags: 'tv' } }], adjust_pure_negative: 'true' }));

        expect(where(strict)).to.equal(' WHERE FALSE');
        expect(strict.params).to.eql([10, 0]);
        expect(where(adjusted)).to.include('(d.f_tags && $1::text[]) IS NOT TRUE');
        expect(where(translator.translate(articleBool({ adjust_pure_negative: 'false' })))).to.equal(' WHERE TRUE');
      });

      it('matches nothing inside a disabled object', () => {
        expect(where(translator.translate(articleBool({ filter: { term: { 'extra.note': 'secret' } } })))).to.equal(' WHERE (FALSE)');
        expect(where(translator.translate(articleBool({ filter: { exists: { field: 'extra' } } })))).to.equal(' WHERE (FALSE)');
      });

      it('adds a should clause\'s own score times its boost, and computes no score under a field sort', () => {
        const scored = translator.translate(articleBool({ filter: { term: { site: 'news' } },
          should: [{ match: { headline: 'spider' } }, { term: { tags: { value: 'tv', boost: 2 } } }] }));
        const sorted = translator.translate(articleBool({ should: [{ match: { headline: 'spider' } }] }, { sort: [{ date: 'desc' }] }));

        expect(scored.sql).to.match(/CASE WHEN .*@@.* THEN \(ts_rank/);
        expect(scored.sql).to.include('THEN 2 ELSE 0 END');
        expect(sorted.sql).to.include('NULL::numeric AS _score');
        expect(sorted.scored).to.equal(false);
      });

      it('counts should clauses for minimum_should_match above one', () => {
        const result = translator.translate(articleBool({
          should: ['a', 'b', 'c'].map(tag => ({ term: { tags: tag } })),
          minimum_should_match: 2
        }));

        expect(result.sql).to.include(') >= 2)');
      });

      it('requires every should clause with AND when minimum_should_match is their count', () => {
        const result = translator.translate(articleBool({
          should: [{ match: { tags: 'tv' } }, { match: { tags: 'camping' } }],
          minimum_should_match: 2
        }));

        expect(where(result)).to.include('(d.f_tags && $1::text[] AND d.f_tags && $2::text[])');
        expect(where(result)).not.to.include('CASE WHEN');
        expect(result.params.slice(0, 2)).to.eql([['tv'], ['camping']]);
      });

      it('flags _score ordering by should clauses as approximate', () => {
        const result = translator.translate(articleBool({
          should: [{ term: { tags: 'a' } }, { term: { tags: 'b' } }],
          minimum_should_match: 1
        }, { sort: [{ _score: 'desc' }] }));

        expect(result.approximate).to.equal(true);
      });

      it('runs filter-weight function_score exactly: primary matches first, then secondary', () => {
        const result = translator.translate(articles({
          query: { function_score: {
            functions: [
              { filter: { bool: { filter: { term: { tags: 'a' } } } }, weight: 20 },
              { filter: { bool: { filter: { term: { site: 'news' } } } }, weight: 10 }
            ],
            score_mode: 'max',
            min_score: 10
          } },
          sort: [{ _score: 'desc' }, { date: 'desc' }]
        }));

        expect(result.sql).to.include('COALESCE(GREATEST(CASE WHEN');
        expect(result.sql).to.include('THEN 20 END, CASE WHEN');
        expect(result.approximate).to.equal(false);
      });

      it('combines a function_score\'s functions with its query\'s score as boost_mode says, before min_score', () => {
        /**
         * A function_score request.
         *
         * @param {Object} options - the function_score's own options
         * @returns {Object} the request
         */
        function scored(options) {
          return articles({ query: { function_score: Object.assign({ functions: [{ weight: 2 }], score_mode: 'max' }, options) } });
        }

        const sum = translator.translate(scored({ query: { match_all: {} }, boost_mode: 'sum', min_score: 3 }));

        expect(sum.sql).to.include('(1 + COALESCE(GREATEST(CASE WHEN TRUE THEN 2 END), 1)) >= $1::numeric');
        expect(sum.params[0]).to.equal(3);
        expect(translator.translate(scored({ boost_mode: 'max' })).sql).to.include('GREATEST(1, COALESCE(');
        expect(translator.translate(scored({ query: { term: { tags: 'a' } }, boost_mode: 'replace' })).approximate).to.equal(false);
      });

      it('applies a function_score\'s own boost to its query\'s score, never its functions\', as Elasticsearch does', () => {
        /**
         * A function_score request.
         *
         * @param {Object} options - the function_score's own options
         * @returns {Object} the request
         */
        function scored(options) {
          return articles({ query: { function_score: Object.assign({ functions: [{ weight: 2 }], score_mode: 'max' }, options) } });
        }

        expect(translator.translate(scored({ boost: 2, min_score: 3 })).sql)
          .to.include('(2 * COALESCE(GREATEST(CASE WHEN TRUE THEN 2 END), 1)) >= $1::numeric');
        expect(translator.translate(scored({ query: { match_all: { boost: 3 } }, boost: '2', boost_mode: 'sum' })).sql).to.include('(6 + COALESCE(');
        expect(translator.translate(scored({ boost: 2, boost_mode: 'replace', min_score: 3 })).sql)
          .to.include('WHERE (COALESCE(GREATEST(CASE WHEN TRUE THEN 2 END), 1) >= $1::numeric)');
        expect(translator.check(scored({ boost: 'lots' })).reason).to.equal('function_score boost');
      });

      it('refuses a boost_mode it cannot combine exactly', () => {
        expect(translator.check(articles({ query: { function_score: { query: { term: { tags: 'a' } }, functions: [{ weight: 2 }],
          score_mode: 'max' } } })).reason).to.equal('function_score boost_mode multiply with a scoring query');
        expect(translator.check(articles({ query: { function_score: { functions: [{ weight: 2 }], score_mode: 'max',
          boost_mode: 'pow' } } })).reason).to.equal('function_score boost_mode pow');
      });

      it('never orders by a bare integer, which Postgres reads as a column number', () => {
        const result = translator.translate(articleBool({ filter: { term: { site: 'news' } } }));

        expect(result.sql).to.include('ORDER BY 1::numeric DESC');
        expect(result.unordered).to.equal(true);
      });

      it('builds search_after as strictly after the cursor, missing values last', () => {
        const result = translator.translate(articles({ query: {}, sort: [{ date: 'desc' }], search_after: [1700000000000] }));

        expect(result.sql).to.include('(d.f_date < $1::bigint OR d.f_date IS NULL)');
        expect(result.params[0]).to.equal(1700000000000);
      });

      it('reads _source include lists', () => {
        const result = translator.translate(articles({ query: {}, _source: { include: ['canonicalUrl', 'feeds.rss'] } }));

        expect(result.source).to.eql({ enabled: true, includes: ['canonicalUrl', 'feeds.rss'], excludes: [] });
      });

      it('binds only the parameters each statement uses, leaving out what only the score reads', () => {
        const optional = translator.translate(articleBool({ filter: { term: { site: 'news' } }, should: [{ term: { tags: 'tv' } }] }));
        const scored = articles({ query: { function_score: { query: { term: { site: 'news' } },
          functions: [{ filter: { term: { tags: 'a' } }, weight: 2 }], score_mode: 'max', boost_mode: 'replace' } } });
        const weighted = translator.translate(scored);
        const unused = translator.translate(articleBool({ filter: { bool: { filter: { term: { site: 'news' } },
          should: [{ term: { tags: 'a' } }], minimum_should_match: 0 } } }));
        const count = translator.translateCount(scored);

        expect(optional.countSql).to.equal('SELECT count(*)::bigint AS total FROM search.articles AS d WHERE (d.f_site = ANY($1::text[]))');
        expect(optional.countParams).to.eql([['news']]);
        expect(optional.params.slice(0, 2)).to.eql([['news'], ['tv']]);
        expect(weighted.countSql).to.include('WHERE (d.f_site = ANY($1::text[]))');
        expect(weighted.countParams).to.eql([['news']]);
        expect(count).to.include({ sql: 'SELECT count(*)::bigint AS total FROM search.articles AS d WHERE (d.f_site = ANY($1::text[]))' });
        expect(count.params).to.eql([['news']]);
        expect(unused.params).to.eql([['news'], 10, 0]);
        expect(unused.sql).to.include('LIMIT $2 OFFSET $3');
      });

      it('leaves a quoted field name holding $1 as it is', () => {
        const mapping = { _doc: { properties: { cost$1: { type: 'keyword' } } } };
        const quoted = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));
        const result = quoted.translate({ index: 'odd', body: { query: { bool: { filter: { term: { cost$1: 'x' } }, should: [{ term: { cost$1: 'y' } }] } } } });

        expect(result.countSql).to.include('search.es_keywords(d.doc->\'cost$1\') && $1::text[]');
        expect(result.countParams).to.eql([['x']]);
      });

      it('builds the count from the query alone', () => {
        const result = translator.translate(articleBool({ filter: { term: { site: 'news' } } },
          { sort: [{ date: 'desc' }], search_after: [5] }));

        expect(result.countSql).to.equal('SELECT count(*)::bigint AS total FROM search.articles AS d WHERE (d.f_site = ANY($1::text[]))');
        expect(result.countParams).to.eql([['news']]);
      });

      it('strips the index prefix', () => {
        const prefixed = lib.create(catalogModule.create({ indices: fixtures.indices(), prefix: 'branch' }));

        expect(prefixed.translate({ index: 'branch_authors', body: {} }).table).to.equal('search.authors');
      });

      it('reads plain expressions where no column is declared, which a site\'s own expression indexes can serve', () => {
        const result = translator.translate({ index: 'products', body: {
          query: { bool: { filter: [{ term: { pageUri: 'b' } }] } },
          sort: [{ date: 'desc' }]
        } });

        expect(result.sql).to.include('(d.doc->>\'pageUri\') = ANY($1::text[])');
        expect(result.sql).to.include('ORDER BY ((d.norm->>\'date\')::bigint) DESC NULLS LAST');
      });
    });

    describe('dates, numbers and text as Elasticsearch reads them', () => {
      it('reads a date with the field\'s mapping format unless the query names one', () => {
        const ranged = translator.translate(articleBool({ filter: { range: { modifiedAt: { lte: '1700000000' } } } }));
        const termed = translator.translate(articleBool({ filter: { term: { modifiedAt: 1700000000 } } }));
        const overridden = translator.translate(articleBool({ filter: { range: { modifiedAt: { lte: '2026-11-24', format: 'yyyy-MM-dd' } } } }));

        expect(ranged.sql).to.include('((d.norm->>\'modifiedAt\')::bigint) <= $1::bigint');
        expect(ranged.params[0]).to.equal(1700000000000);
        expect(termed.params[0]).to.eql([1700000000000]);
        expect(overridden.params[0]).to.equal(Date.parse('2026-11-24T23:59:59.999Z'));
      });

      it('refuses an epoch bound with a time zone other than UTC, which Elasticsearch rejects', () => {
        expect(translator.check(articleBool({ filter: { range: { date: { gte: '1700000000000', time_zone: '+05:00' } } } })).reason)
          .to.equal('range date value or time zone');
      });

      it('ranges over each of a number field\'s values, one value within every bound', () => {
        const result = translator.translate(articleBool({ filter: { range: { wordCount: { gte: 3, lte: '5' } } } }));

        expect(result.sql).to.include('EXISTS (SELECT 1 FROM unnest(search.es_integers(d.doc->\'wordCount\', \'integer\')) AS n '
          + 'WHERE n >= $1::numeric AND n <= $2::numeric)');
        expect(result.params.slice(0, 2)).to.eql([3, '5']);
        expect(translator.check(articleBool({ filter: { range: { wordCount: { gte: 'many' } } } })).reason).to.equal('number value');
      });

      it('compares numeric terms as numbers, so a stored "5.0" matches 5', () => {
        const result = translator.translate(articleBool({ filter: { terms: { wordCount: [5, '7.5'] } } }));

        expect(result.sql).to.include('search.es_integers(d.doc->\'wordCount\', \'integer\') && $1::numeric[]');
        expect(result.params[0]).to.eql([5, 7.5]);
        expect(translator.check(articleBool({ filter: { term: { wordCount: 'five' } } })).reason).to.equal('number value');
      });

      it('refuses a float field, whose values Elasticsearch keeps at single precision, and a normalizer nothing defines', () => {
        const mapping = { _doc: { properties: { price: { type: 'float' }, odd: { type: 'keyword', normalizer: 'mine' } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        expect(odd.check({ index: 'odd', body: { query: { term: { price: 16777216 } } } }).reason).to.equal('float field');
        expect(odd.check({ index: 'odd', body: { query: { term: { odd: 'x' } } } }).reason).to.equal('normalizer the engine cannot apply');
        expect(translator.translate(articleBool({ filter: { term: { edition: 'NEWS' } } })).params[0]).to.eql(['news']);
      });

      it('binds a whole-number string for an integer type exactly, past where a JavaScript number rounds', () => {
        const longs = lib.create(catalogModule.create({ indices: { odd: { mapping: { _doc: { properties: { count: { type: 'long' } } } } } } }));
        const termed = longs.translate({ index: 'odd', body: { query: { term: { count: '9007199254740993' } } } });
        const ranged = longs.translate({ index: 'odd', body: { query: { range: { count: { gt: '9007199254740993' } } } } });
        const double = translator.translate({ index: 'products', body: { query: { term: { price: '0.5' } } } });

        expect(termed.params[0]).to.eql(['9007199254740993']);
        expect(ranged.params[0]).to.equal('9007199254740993');
        expect(double.params[0]).to.eql([0.5]);
        expect(translator.translate({ index: 'products', body: { query: { term: { price: ' 1e3 ' } } } }).params[0]).to.eql([1000]);
        expect(translator.translate(articleBool({ filter: { term: { wordCount: '+5' } } })).params[0]).to.eql(['+5']);
      });

      it('truncates an integer field\'s fractions as Elasticsearch indexes them, and refuses number types it rounds', () => {
        const integer = translator.translate(articleBool({ filter: { range: { 'contributors.share': { gt: 5 } } } }));
        const double = translator.translate({ index: 'products', body: { query: { term: { price: 5.5 } } } });

        expect(integer.sql).to.include('unnest(search.es_integers(search.es_values(d.doc, ARRAY[\'contributors\', \'share\']), \'integer\')) AS n '
          + 'WHERE n > $1::numeric');
        expect(double.sql).to.include('search.es_doubles(d.doc->\'price\') && $1::float8[]');
        expect(translator.check({ index: 'products', body: { query: { term: { rating: 4.5 } } } }).reason).to.equal('half_float field');
        expect(translator.check({ index: 'products', body: { query: {}, sort: [{ cost: 'asc' }] } }).reason).to.equal('scaled_float field');
      });

      it('reads an integer type within its bounds, and refuses a query value Elasticsearch answers with an error', () => {
        const mapping = { _doc: { properties: { small: { type: 'byte' }, big: { type: 'long' } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        /**
         * Whether a term on a field is taken, or why not.
         *
         * @param {string} field - the field
         * @param {*} value - the term
         * @returns {string|null} the reason, or null when taken
         */
        function termOn(field, value) {
          return odd.check({ index: 'odd', body: { query: { term: { [field]: value } } } }).reason;
        }

        expect(odd.translate({ index: 'odd', body: { query: { term: { small: 1 } } } }).sql)
          .to.include('search.es_integers(d.doc->\'small\', \'byte\') && $1::numeric[]');
        // Elasticsearch parses a byte's query value as an integer: 200 matches nothing, 2^31 is an error.
        expect([termOn('small', 200), termOn('small', 2 ** 31), termOn('small', '-2147483648')]).to.eql([null, 'number out of range', null]);
        expect([termOn('big', '9223372036854775807'), termOn('big', '9223372036854775808'), termOn('big', 2 ** 63), termOn('big', -(2 ** 63))])
          .to.eql([null, 'number out of range', 'number out of range', null]);
        expect(translator.check(articleBool({ filter: { range: { wordCount: { gte: 2147483647.5 } } } })).reason).to.equal('number out of range');
      });

      it('refuses a number that leaves out what it would coerce, which the engine would read, beneath an object too', () => {
        const mapping = { _doc: { properties: { count: { type: 'integer', coerce: false, ignore_malformed: true }, plain: { type: 'integer', coerce: false },
          info: { properties: { count: { type: 'integer', coerce: false, ignore_malformed: true } } } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        /**
         * Why a query on the odd index is refused.
         *
         * @param {Object} query - the query
         * @returns {string|null} the reason, or null when taken
         */
        function refused(query) {
          return odd.check({ index: 'odd', body: { query } }).reason;
        }

        // `{ "count": 5.7 }` or `{ "count": "5" }` keeps the document, without a count Elasticsearch indexed.
        expect(refused({ term: { count: 5 } })).to.equal('number ignoring uncoerced values');
        expect(refused({ exists: { field: 'count' } })).to.equal('number ignoring uncoerced values');
        expect(refused({ exists: { field: 'info' } })).to.equal('ignore_malformed field');
        expect(refused({ range: { plain: { gte: 5 } } })).to.equal(null);
      });

      it('refuses a phrase on a text field whose values sit another gap apart, and answers its other matches', () => {
        const mapping = { _doc: { properties: { joined: { type: 'text', position_increment_gap: 0 }, spaced: { type: 'text', position_increment_gap: '100' } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        /**
         * Why a query on the odd index is refused.
         *
         * @param {Object} query - the query
         * @returns {string|null} the reason, or null when taken
         */
        function refused(query) {
          return odd.check({ index: 'odd', body: { query } }).reason;
        }

        // With no gap, `["hello", "world"]` holds the phrase "hello world"; the search form keeps 100 positions apart.
        expect(refused({ match_phrase: { joined: 'hello world' } })).to.equal('phrase on a position_increment_gap other than 100');
        expect(refused({ match: { joined: { query: 'hello world', operator: 'and' } } })).to.equal(null);
        expect(refused({ match_phrase: { spaced: 'hello world' } })).to.equal(null);
      });

      it('compares a double\'s zero by sign, -0.0 from a string, as Elasticsearch tells it from 0, and only there', () => {
        /**
         * The translation of a products query.
         *
         * @param {Object} query - the query
         * @returns {Object} the translation
         */
        function products(query) {
          return translator.translate({ index: 'products', body: { query } });
        }

        expect(products({ term: { price: 0 } }).sql).to.include('EXISTS (SELECT 1 FROM unnest(search.es_doubles(d.doc->\'price\')) AS n WHERE '
          + '(n <> 0 AND n = 0 OR n = 0 AND (CASE WHEN n::text = \'-0\' THEN 0 ELSE 1 END) = 1))');
        expect(products({ term: { price: '-0.0' } }).sql).to.include('(CASE WHEN n::text = \'-0\' THEN 0 ELSE 1 END) = 0)');
        // A JavaScript -0 reaches Elasticsearch as JSON's 0.
        expect(products({ term: { price: -0 } }).sql).to.equal(products({ term: { price: 0 } }).sql);
        expect(products({ terms: { price: [5, '-0'] } }).sql).to.include('(search.es_doubles(d.doc->\'price\') && $1::float8[] OR EXISTS');
        expect(products({ range: { price: { gte: 0, lt: 5 } } }).sql).to.include('WHERE (n <> 0 AND n >= 0 OR n = 0 AND (CASE WHEN n::text '
          + '= \'-0\' THEN 0 ELSE 1 END) >= 1) AND n < $1::float8)');
        expect(translator.translate(articleBool({ filter: { term: { wordCount: 0 } } })).sql).to.include('&& $1::numeric[]');
      });

      it('refuses a multi_match term too long for the word list, which can\'t say whether the field holds it', () => {
        const query = { index: 'articles', body: { query: { multi_match: { query: 'x'.repeat(2001), fields: ['tags'] } } } };

        expect(translator.check(query).reason).to.equal('multi_match term too long to list');
      });

      it('lowers a normalized keyword\'s term and a text query one code point at a time, as Lucene does', () => {
        expect(translator.translate(articleBool({ filter: { term: { 'authors.normalized': 'ΟΣ' } } })).params[0]).to.eql(['οσ']);
        expect(translator.translate(articleBool({ must: { match: { teaser: 'ΣΟΦΟΣ' } } })).params).to.include('\'σοφοσ\'');
      });

      it('reads a double cursor as a real value, missing only at infinity, where integer types use Long.MAX and MIN', () => {
        /**
         * The search_after condition for a products search sorted by price, ascending.
         *
         * @param {*} value - the cursor's value
         * @returns {Object} the translation
         */
        function after(value) {
          return translator.translate({ index: 'products', body: { query: { match_all: {} }, sort: [{ price: 'asc' }], search_after: [value] } });
        }

        // 2^63 is Long.MAX as JavaScript reads it, and a price a document can hold.
        expect(after(9223372036854775808).sql).to.include('> $1::float8');
        expect(after(9223372036854775808).params[0]).to.equal(9223372036854775808);
        expect(after('Infinity').sql).to.include('WHERE TRUE AND ((FALSE))');
        expect(after(Infinity).sql).to.include('WHERE TRUE AND ((FALSE))');
        expect(translator.translate(articles({ query: {}, sort: [{ wordCount: 'asc' }], search_after: [lib.MISSING_LAST_ASC] })).sql)
          .to.include('(FALSE)');
      });

      it('compares a double field as the doubles Elasticsearch keeps, a query\'s value rounded as a document\'s is', () => {
        const termed = translator.translate({ index: 'products', body: { query: { term: { price: '9007199254740993' } } } });
        const ranged = translator.translate({ index: 'products', body: { query: { range: { price: { gt: '9007199254740993' } } } } });
        /**
         * The SQL of a products search sorted one way, from after a price of 1.
         *
         * @param {Object} sort - the sort key
         * @returns {string} SQL
         */
        function sorted(sort) {
          return translator.translate({ index: 'products', body: { query: { match_all: {} }, sort: [sort], search_after: [1] } }).sql;
        }


        expect(termed.params[0]).to.eql([9007199254740992]);
        expect(ranged.sql).to.include('unnest(search.es_doubles(d.doc->\'price\')) AS n WHERE n > $1::float8)');
        expect(ranged.params[0]).to.equal(9007199254740992);
        expect(sorted({ price: 'asc' })).to.include('(SELECT min(n) FROM unnest(search.es_doubles(d.doc->\'price\')) AS n) > $1::float8');
        // A sum or average adds the exact values: adding doubles, Postgres raises where the sum overflows.
        expect(sorted({ price: { order: 'asc', mode: 'avg' } }))
          .to.include('(SELECT avg(n) FROM unnest(ARRAY(SELECT n FROM unnest(search.es_numbers(d.doc->\'price\')) AS n WHERE abs(n) < 2::numeric ^ 1024 - 2::numeric ^ 970)) AS n) > $1::numeric');
      });

      it('leaves out keywords longer than the field\'s ignore_above, as Elasticsearch leaves them unindexed', () => {
        const plain = lib.create(catalogModule.create({ indices: fixtures.withoutColumns() }));
        const termed = plain.translate(articleBool({ filter: { term: { codes: 'ab' } } }));
        const single = plain.translate(articleBool({ filter: { term: { code: 'ab' } } }));
        const found = plain.translate(articleBool({ filter: { exists: { field: 'codes' } } }));
        const sorted = plain.translate(articles({ query: {}, sort: [{ codes: 'desc' }] }));
        const stored = translator.translate(articleBool({ filter: [{ term: { codes: 'ab' } }, { exists: { field: 'codes' } },
          { term: { code: 'ab' } }] }));

        expect(termed.sql).to.include('search.es_keywords_up_to(d.doc->\'codes\', 4) && $1::text[]');
        expect(single.sql).to.include('search.es_keyword_up_to((d.doc->>\'code\'), 4) = ANY($1::text[])');
        expect(found.sql).to.include('(cardinality(search.es_keywords_up_to(d.doc->\'codes\', 4)) > 0)');
        expect(sorted.sql).to.include('ORDER BY (SELECT max(k COLLATE "C") FROM unnest(search.es_keywords_up_to(d.doc->\'codes\', 4)) AS k) DESC');
        expect(where(stored)).to.include('d.f_codes && $1::text[]').and.include('d.f_has_codes').and.include('d.f_code = ANY($2::text[])');
      });

      it('refuses a date in a format the engine cannot read, from the mapping or the query', () => {
        const mapping = { _doc: { properties: { day: { type: 'date', format: 'yyyy/MM/dd' } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        expect(odd.check({ index: 'odd', body: { query: { exists: { field: 'day' } } } }).reason).to.equal('date format');
        expect(odd.check({ index: 'odd', body: { query: {}, sort: [{ day: 'desc' }] } }).reason).to.equal('date format');
        expect(translator.check(articleBool({ filter: { range: { date: { gte: '2026/11/25', format: 'yyyy/MM/dd' } } } })).reason)
          .to.equal('date format');
      });

      it('refuses a field Elasticsearch does not index, and a sort on one without doc values', () => {
        const mapping = { _doc: { properties: { hidden: { type: 'keyword', index: false }, plain: { type: 'keyword', doc_values: false } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        expect(odd.check({ index: 'odd', body: { query: { exists: { field: 'hidden' } } } }).reason).to.equal('unindexed field');
        expect(odd.check({ index: 'odd', body: { query: {}, sort: [{ plain: 'asc' }] } }).reason).to.equal('sort on a field without doc values');
        expect(odd.check({ index: 'odd', body: { query: { term: { plain: 'x' } } } }).supported).to.equal(true);
      });

      it('matches a date term over the precision its value gives, as Elasticsearch runs it as a range', () => {
        const day = translator.translate(articleBool({ filter: { term: { date: '2026-11-25' } } }), { now: NOW });
        const mixed = translator.translate(articleBool({ filter: { terms: { date: ['now/d', 1700000000000] } } }), { now: NOW });

        expect(where(day)).to.include('(d.f_date >= $1::bigint AND d.f_date <= $2::bigint)');
        expect(day.params.slice(0, 2)).to.eql([Date.parse('2026-11-25'), Date.parse('2026-11-25T23:59:59.999Z')]);
        expect(where(mixed)).to.include('(d.f_date = ANY($1::bigint[]) OR (d.f_date >= $2::bigint AND d.f_date <= $3::bigint))');
        expect(mixed.params.slice(0, 3)).to.eql([[1700000000000], Date.parse('2026-11-25'), Date.parse('2026-11-25T23:59:59.999Z')]);
        expect(translator.check(articleBool({ filter: { term: { date: 'soon' } } })).reason).to.equal('unparseable date value');
      });

      it('refuses a text field whose analyzer Postgres cannot reproduce', () => {
        const mapping = { _doc: { properties: { body: { type: 'text', analyzer: 'english' } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        expect(odd.check({ index: 'odd', body: { query: { match: { body: 'run' } } } }).reason).to.equal('text analyzer');
      });

      it('refuses a field with a null_value, which Elasticsearch indexes for an explicit null', () => {
        const mapping = { _doc: { properties: { status: { type: 'keyword', null_value: 'NONE' } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        expect(odd.check({ index: 'odd', body: { query: { term: { status: 'NONE' } } } }).reason).to.equal('null_value field');
        expect(odd.check({ index: 'odd', body: { query: { exists: { field: 'status' } } } }).reason).to.equal('null_value field');
      });

      it('matches a boolean false on an empty string too, as Elasticsearch indexes it, and refuses other values', () => {
        const result = translator.translate(articleBool({ filter: { term: { hasAudio: false } } }));

        expect(result.params.slice(0, 6)).to.eql(['{"hasAudio":false}', '{"hasAudio":[false]}', '{"hasAudio":"false"}',
          '{"hasAudio":["false"]}', '{"hasAudio":""}', '{"hasAudio":[""]}']);
        expect(translator.check(articleBool({ filter: { term: { hasAudio: '' } } })).reason).to.equal('boolean value');
        expect(translator.check(articleBool({ filter: { match: { hasAudio: 'yes' } } })).reason).to.equal('boolean value');
      });

      it('reads a path through arrays of objects, as Elasticsearch flattens them', () => {
        const result = translator.translate(articleBool({ filter: { term: { 'contributors.role': 'photo' } } }));

        expect(result.sql).to.include('search.es_keywords(search.es_values(d.doc, ARRAY[\'contributors\', \'role\'])) && $1::text[]');
      });

      it('normalizes a keyword field with its own normalizer, and refuses one it cannot apply', () => {
        const result = translator.translate(articleBool({ filter: { term: { section: 'NÉWS' } } }));
        const mapping = JSON.parse(JSON.stringify(fixtures.MAPPINGS.articles));

        mapping.settings.analysis.normalizer.folded.filter.push('trim');

        const trimmed = lib.create(catalogModule.create({ indices: { articles: { mapping } } }));

        expect(result.sql).to.include('search.es_keywords(d.norm->\'section\') && $1::text[]');
        expect(result.params[0]).to.eql(['news']);
        expect(trimmed.check(articleBool({ filter: { term: { section: 'news' } } })).reason).to.equal('normalizer the engine cannot apply');
      });

      it('sorts a number field by its values as the mode says', () => {
        expect(translator.translate(articles({ query: {}, sort: [{ wordCount: 'asc' }] })).sql).to.include('ORDER BY (SELECT min(');
        expect(translator.translate(articles({ query: {}, sort: [{ wordCount: { order: 'asc', mode: 'avg' } }] })).sql)
          .to.include('ORDER BY (SELECT floor(avg(n) + 0.5) FROM unnest(search.es_integers(d.doc->\'wordCount\', \'integer\')) AS n) ASC');
        expect(translator.translate({ index: 'products', body: { query: {}, sort: [{ price: { order: 'asc', mode: 'avg' } }] } }).sql)
          .to.include('ORDER BY (SELECT avg(n) FROM unnest(ARRAY(SELECT n FROM unnest(search.es_numbers(d.doc->\'price\')) AS n WHERE abs(n) < 2::numeric ^ 1024 - 2::numeric ^ 970)) AS n) ASC');
        expect(translator.check(articles({ query: {}, sort: [{ wordCount: { order: 'asc', mode: 'median' } }] })).reason)
          .to.equal('sort mode median');
      });

      it('reads every date of a field declared to hold several', () => {
        const ranged = translator.translate(articleBool({ filter: { range: { eventDates: { gte: '2025-01-01', lt: '2026-06-01' } } } }));
        const termed = translator.translate(articleBool({ filter: { term: { eventDates: '2026-01-01' } } }));
        const sorted = translator.translate(articles({ query: {}, sort: [{ eventDates: { order: 'asc', mode: 'max' } }] }));

        expect(ranged.sql).to.include('EXISTS (SELECT 1 FROM jsonb_array_elements_text(CASE jsonb_typeof(d.norm->\'eventDates\') '
          + 'WHEN \'array\' THEN d.norm->\'eventDates\' ELSE jsonb_build_array(d.norm->\'eventDates\') END) AS t '
          + 'WHERE t::bigint >= $1::bigint AND t::bigint < $2::bigint)');
        expect(termed.sql).to.include('WHERE (t::bigint >= $1::bigint AND t::bigint <= $2::bigint))');
        expect(termed.params.slice(0, 2)).to.eql([Date.parse('2026-01-01'), Date.parse('2026-01-01T23:59:59.999Z')]);
        expect(sorted.sql).to.include('ORDER BY (SELECT max(t::bigint) FROM jsonb_array_elements_text(');
        expect(translator.check(articles({ query: {}, sort: [{ eventDates: { order: 'asc', mode: 'avg' } }] })).reason)
          .to.equal('sort mode avg');
      });

      it('reads a range with no bounds as the field existing, as Elasticsearch does', () => {
        expect(translator.translate(articleBool({ filter: { range: { date: {} } } })).sql).to.include('WHERE (d.f_date IS NOT NULL)');
        expect(translator.translate(articleBool({ filter: { range: { wordCount: { gte: null, lte: null } } } })).sql)
          .to.include('(cardinality(search.es_integers(d.doc->\'wordCount\', \'integer\')) > 0)');
      });

      it('finds a text field that holds any value, even one with no words', () => {
        const where = translator.translate(articleBool({ filter: { exists: { field: 'teaser' } } })).sql;

        expect(where).to.include('search.es_exists(d.doc->\'teaser\')');
        expect(where).not.to.include('alnum');
      });
    });

    describe('sort modes', () => {
      it('sorts a boolean field by the numbers Elasticsearch indexes, and reads its cursor in either form', () => {
        const sorted = translator.translate(articles({ query: {}, sort: [{ hasAudio: 'desc' }] }));
        const after = translator.translate(articles({ query: {}, sort: [{ hasAudio: 'asc' }, { _id: 'asc' }], search_after: ['true', 'a1'] }));
        const counted = translator.translate(articles({ query: {}, sort: [{ hasAudio: 'asc' }], search_after: [false] }));

        expect(sorted.sql).to.include('ORDER BY (SELECT max((k = \'true\')::int) FROM unnest(search.es_keywords(d.doc->\'hasAudio\')) AS k) DESC');
        expect(sorted.sorts[0].kind).to.equal('boolean');
        expect(after.params.slice(0, 2)).to.eql([1, 'a1']);
        expect(counted.params[0]).to.equal(0);
        expect(translator.check(articles({ query: {}, sort: [{ hasAudio: 'asc' }], search_after: ['yes'] })).reason)
          .to.equal('search_after value');
        expect(translator.check(articles({ query: {}, sort: [{ hasAudio: { order: 'asc', mode: 'median' } }] })).reason)
          .to.equal('sort mode median');
      });

      it('sorts a multi-valued keyword by the value its mode names, the smallest or largest by default', () => {
        const largest = translator.translate(articles({ query: {}, sort: [{ tags: { order: 'asc', mode: 'max' } }] }));
        const smallest = translator.translate(articles({ query: {}, sort: [{ tags: 'asc' }] }));
        const descending = translator.translate(articles({ query: {}, sort: [{ tags: 'desc' }] }));

        expect(largest.sql).to.include('ORDER BY (SELECT max(k COLLATE "C") FROM unnest(d.f_tags) AS k) ASC');
        expect(smallest.sql).to.include('ORDER BY (SELECT min(k COLLATE "C") FROM unnest(d.f_tags) AS k) ASC');
        expect(descending.sql).to.include('ORDER BY (SELECT max(k COLLATE "C") FROM unnest(d.f_tags) AS k) DESC');
      });

      it('refuses a mode it cannot honor, and allows any on a single-valued keyword', () => {
        expect(translator.check(articles({ query: {}, sort: [{ tags: { order: 'asc', mode: 'avg' } }] })).reason).to.equal('sort mode avg');
        expect(translator.check(articles({ query: {}, sort: [{ date: { order: 'asc', mode: 'max' } }] })).reason).to.equal('sort mode max');
        expect(translator.check(articles({ query: {}, sort: [{ date: { order: 'desc', mode: 'max' } }] })).supported).to.equal(true);
        expect(translator.check(articles({ query: {}, sort: [{ site: { order: 'asc', mode: 'max' } }] })).supported).to.equal(true);
      });
    });

    describe('check', () => {
      const refusals = [
        [{ multi_match: { query: 'x', fields: ['site'] } }, 'multi_match field site'],
        [{ multi_match: { query: 'x', fields: ['tags'], fuzziness: 'AUTO' } }, 'multi_match fuzzy max_expansions other than 1'],
        [{ multi_match: { query: 'x', fields: ['tags'], type: 'phrase' } }, 'multi_match type phrase'],
        [{ more_like_this: { fields: ['normalizedTags'] } }, 'more_like_this on a field without listed terms'],
        [{ nested: { path: 'x', query: {} } }, 'query type nested'],
        [{ match: { tags: { query: 'x', fuzziness: 'AUTO' } } }, 'match option fuzziness'],
        [{ wildcard: { tags: 'a*' } }, 'wildcard pattern other than *'],
        [{ match_phrase_prefix: { headline: 'x' } }, 'query type match_phrase_prefix']
      ];

      refusals.forEach(([query, reason]) => {
        it(`refuses ${reason}`, () => {
          expect(translator.check({ index: 'articles', body: { query } })).to.eql({ supported: false, reason });
        });
      });

      it('refuses aggregations, index lists and indices the site does not copy', () => {
        expect(translator.check({ index: 'articles', body: { aggs: {} } }).reason).to.equal('body key aggs');
        expect(translator.check({ index: 'a,b', body: {} }).reason).to.equal('index list or pattern');
        expect(translator.check({ index: 'cities', body: {} }).reason).to.equal('index not copied');
      });

      it('refuses an index whose mapping turns off or filters the _source Elasticsearch answers with, as the copy keeps it whole', () => {
        const limited = lib.create(catalogModule.create({ indices: {
          notes: { mapping: { _doc: { _source: { excludes: ['privateNote'] }, properties: { title: { type: 'keyword' } } } } },
          blobs: { mapping: { _doc: { _source: { enabled: false }, properties: {} } } }
        } }));

        expect(limited.check({ index: 'notes', body: { query: { match_all: {} } } })).to.eql({ supported: false, reason: 'mapping _source filtered' });
        expect(limited.check({ index: 'blobs', body: {} }, 'count')).to.eql({ supported: false, reason: 'mapping _source disabled' });
      });

      it('answers a field alias as the field its path names, as Elasticsearch runs it, exists on an object included', () => {
        const mapping = { _doc: { properties: {
          canonical: { type: 'keyword', normalizer: 'lowercase' },
          alternate: { type: 'alias', path: 'canonical' },
          meta: { properties: { alt: { type: 'alias', path: 'canonical' } } }
        } } };
        const aliased = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        /**
         * The WHERE clause a query on the odd index translates to.
         *
         * @param {Object} query - the query
         * @returns {string} SQL
         */
        function where(query) {
          return aliased.translate({ index: 'odd', body: { query } }).sql;
        }

        expect(where({ exists: { field: 'alternate' } })).to.include('search.es_exists(d.norm->\'canonical\')');
        expect(where({ term: { alternate: 'News' } })).to.include('search.es_keywords(d.norm->\'canonical\') && $1::text[]');
        // Elasticsearch expands exists on an object to `meta.*`, which takes in the alias, and so its field.
        expect(where({ exists: { field: 'meta' } })).to.include('search.es_exists(d.norm->\'canonical\')');
      });

      it('counts a number as existing by the values read as numbers, and refuses what ignore_malformed hides from it', () => {
        const mapping = { settings: { index: { mapping: { ignore_malformed: true } } }, _doc: { properties: {
          price: { type: 'integer' }, address: { type: 'ip' },
          info: { properties: { price: { type: 'float' }, blob: { type: 'binary', index: false }, quiet: { type: 'ip', index: false,
            doc_values: false } } },
          stamped: { properties: { at: { type: 'date', format: 'dd.MM.yyyy' } } }
        } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        /**
         * What exists on a field translates to, or why it is refused.
         *
         * @param {string} field - the field
         * @returns {string} the SQL's WHERE clause, or the reason
         */
        function existsOn(field) {
          const query = { index: 'odd', body: { query: { exists: { field } } } };

          return odd.check(query).supported ? odd.translate(query).sql.split(' WHERE ')[1].split(' ORDER BY ')[0] : odd.check(query).reason;
        }

        // `{ "price": "foo" }` is kept in _source, but Elasticsearch indexes no number for it.
        expect(existsOn('price')).to.equal('(cardinality(search.es_integers(d.doc->\'price\', \'integer\')) > 0)');
        // Beneath an object, a field Elasticsearch never notes counts for nothing, whatever its own index setting says.
        expect(existsOn('info')).to.include('(cardinality(search.es_doubles(search.es_values(d.doc, ARRAY[\'info\', \'price\']))) > 0) '
          + 'OR FALSE OR FALSE');
        expect(existsOn('address')).to.equal('exists on ip field');
        expect(existsOn('stamped')).to.equal('ignore_malformed field');
      });

      it('answers exists on other types as Elasticsearch notes their values, and refuses a type nobody checked', () => {
        const mapping = { _doc: { properties: {
          address: { type: 'ip' }, span: { type: 'date_range' }, suggest: { type: 'completion' },
          blob: { type: 'binary' }, kept: { type: 'binary', store: true }, words: { type: 'token_count', analyzer: 'standard', doc_values: false },
          meta: { properties: { address: { type: 'ip' }, blob: { type: 'binary' } } },
          family: { type: 'join', relations: { question: 'answer' } }, mixed: { properties: { tag: { type: 'keyword' }, family: { type: 'join' } } },
          looped: { type: 'alias', path: 'looped' }
        } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        /**
         * What exists on a field translates to, or why it is refused.
         *
         * @param {string} field - the field
         * @returns {string} the SQL's WHERE clause, or the reason
         */
        function existsOn(field) {
          const query = { index: 'odd', body: { query: { exists: { field } } } };

          return odd.check(query).supported ? odd.translate(query).sql.split(' WHERE ')[1].split(' ORDER BY ')[0] : odd.check(query).reason;
        }

        expect(existsOn('address')).to.equal('search.es_exists(d.doc->\'address\')');
        expect(existsOn('span')).to.equal('search.es_exists(d.doc->\'span\')');
        expect(existsOn('suggest')).to.equal('search.es_exists(d.doc->\'suggest\')');
        // A binary is neither stored nor kept as doc values by default, and a token_count without doc values isn't noted.
        expect(existsOn('blob')).to.equal('FALSE');
        expect(existsOn('kept')).to.equal('search.es_exists(d.doc->\'kept\')');
        expect(existsOn('words')).to.equal('FALSE');
        expect(existsOn('meta')).to.include('(search.es_exists(search.es_values(d.doc, ARRAY[\'meta\', \'address\'])) OR FALSE OR ');
        expect(existsOn('family')).to.equal('exists on join field');
        expect(existsOn('mixed')).to.equal('exists on join field');
        expect(existsOn('looped')).to.equal('exists on alias field');
      });

      it('refuses nested and geo fields, and a request parameter it does not know', () => {
        expect(translator.check({ index: 'products', body: { query: { term: { snapshots: 'x' } } } }).reason).to.equal('nested field');
        expect(translator.check({ index: 'products', body: { query: { term: { 'snapshots.price': 5 } } } }).reason).to.equal('nested field');
        expect(translator.check({ index: 'products', body: { query: { exists: { field: 'location' } } } }).reason).to.equal('geo field');
        expect(translator.check({ index: 'articles', body: {}, routing: 'x' }).reason).to.equal('request parameter routing');
      });

      it('supports counts', () => {
        expect(translator.check({ index: 'articles', body: { query: { term: { tags: 'x' } } } }, 'count').supported).to.equal(true);
      });
    });

    describe('minimumShould', () => {
      it('reads counts, percentages and negative forms', () => {
        expect(lib.minimumShould(2, 3)).to.equal(2);
        expect(lib.minimumShould('100%', 3)).to.equal(3);
        expect(lib.minimumShould('-1', 3)).to.equal(2);
        expect(lib.minimumShould('50%', 3)).to.equal(1);
      });
    });

    describe('stored columns', () => {
      it('matches an author name phrase through its stored text-search column', () => {
        const result = translator.translate({ index: 'authors', body: { query: { match_phrase: { name: { query: 'Jane Doe' } } } } });

        expect(result.sql).to.include('(d.f_name_tsv @@ to_tsquery(\'simple\', $1))');
        expect(result.params[0]).to.equal('\'jane\' <-> \'doe\'');
      });

      it('ranks a full-text match by Postgres\'s text rank in query context, shorter fields first, and flags it', () => {
        const ranked = translator.translate({ index: 'authors', body: { query: { bool: { must: [{ match_phrase: { name: { query: 'Sam Rivera' } } }] } } } });
        const filtered = translator.translate({ index: 'authors', body: { query: { bool: { filter: [{ match_phrase: { name: { query: 'Sam Rivera' } } }] } } } });

        expect(ranked.sql).to.include('ORDER BY (ts_rank(d.f_name_tsv, to_tsquery(\'simple\', $1), 2)) DESC NULLS LAST, d.id ASC');
        expect(ranked.approximate).to.equal(true);
        expect(filtered.sql).to.include('ORDER BY 1::numeric DESC NULLS LAST, d.id ASC');
        expect(filtered.approximate).to.equal(false);
      });

      it('also reads a phrase with punctuation the way Postgres parsed the name, so hyphenated names find themselves', () => {
        const result = translator.translate({ index: 'authors', body: { query: { match_phrase: { name: { query: 'Ana Lima-Torres' } } } } });

        expect(result.sql).to.include('(d.f_name_tsv @@ to_tsquery(\'simple\', $1) OR d.f_name_tsv @@ phraseto_tsquery(\'simple\', $2))');
        expect(result.params.slice(0, 2)).to.eql(['\'ana\' <-> \'lima\' <-> \'torres\'', 'Ana Lima-Torres']);
      });

      it('refuses a prefix on many-valued keywords where the index says no index serves it, and keeps it elsewhere', () => {
        expect(translator.check(articleBool({ filter: { prefix: { normalizedTags: 'package-' } } }))).to.eql({
          supported: false, reason: 'prefix on a multi-valued field without an index'
        });
        expect(translator.check({ index: 'products', body: { query: { prefix: { tags: 'package-' } } } }).supported).to.equal(true);
        expect(translator.check(articleBool({ filter: { prefix: { canonicalUrl: 'http://a.com/' } } })).supported).to.equal(true);
      });

      it('expands a prefix on a field whose terms are listed, through the list or the terms looked up', () => {
        const inside = translator.translate(articleBool({ filter: { prefix: { tags: 'pack_' } } }));
        const key = lib.expansionKey('tags', 'pack\\_%');
        const expanded = translator.translate(articleBool({ filter: { prefix: { tags: 'pack_' } } }), { expansions: new Map([[key, ['pack_a']]]) });

        expect(where(inside)).to.include('d.f_tags && ARRAY(SELECT t.term FROM search.terms AS t WHERE t.index_name = \'articles\' '
          + 'AND t.field = \'tags\' AND t.term LIKE $1)');
        expect(inside.params[0]).to.equal('pack\\_%');
        expect(inside.prefixes).to.eql([{ field: 'tags', pattern: 'pack\\_%' }]);
        expect(where(expanded)).to.include('d.f_tags && $1::text[]');
        expect(expanded.params[0]).to.eql(['pack_a']);
      });

      it('expands through a term list only for the listed field itself, not a multi-field reading its source', () => {
        const mapping = { _doc: { properties: { tag: { type: 'keyword', fields: { lower: { type: 'keyword', normalizer: 'lowercase' },
          raw: { type: 'keyword', ignore_above: 4 } } } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping, termLists: ['tag'] } } }));
        const lower = odd.translate({ index: 'odd', body: { query: { prefix: { 'tag.lower': 'NE' } } } });
        const raw = odd.translate({ index: 'odd', body: { query: { prefix: { 'tag.raw': 'ne' } } } });

        expect(lower.prefixes).to.eql([]);
        expect(lower.sql).to.include('unnest(search.es_keywords(d.norm->\'tag.lower\')) AS k WHERE k LIKE $1');
        expect(lower.params[0]).to.equal('ne%');
        expect(raw.prefixes).to.eql([]);
        expect(raw.sql).to.include('search.es_keywords_up_to(d.doc->\'tag\', 4)');
        expect(odd.translate({ index: 'odd', body: { query: { prefix: { tag: 'ne' } } } }).prefixes).to.eql([{ field: 'tag', pattern: 'ne%' }]);
      });

      it('runs more_like_this on a listed keyword with the terms the reader looked up, and nothing before', () => {
        const request = articles({ query: { more_like_this: { fields: ['tags'], like: [{ _index: 'articles', _id: 'a1' }, 'drama'],
          min_term_freq: 1 } } });
        const before = translator.translate(request);
        const key = before.moreLikeThis[0].key;
        const found = { terms: ['comedy', 'tv'], counts: [1, 4], weights: [1.5, 0.25], minimum: 2 };
        const after = translator.translate(request, { similar: new Map([[key, found]]) });

        expect(where(before)).to.equal(' WHERE FALSE');
        expect(before.moreLikeThis[0]).to.include({ field: 'tags', maxQueryTerms: 25, minTermFreq: 1, minDocFreq: 5, include: false });
        expect(before.moreLikeThis[0].likeIds).to.eql(['a1']);
        expect(before.moreLikeThis[0].likeTexts).to.eql(['drama']);
        expect(before.approximate).to.equal(true);
        expect(where(after)).to.include('(d.f_tags && $1::text[] AND (SELECT count(*) FROM unnest($1::text[]) AS m(t) WHERE m.t = ANY(d.f_tags)) >= $2 '
          + 'AND d.id <> ALL($3::text[]))');
        expect(after.sql).to.include('unnest($1::text[], ARRAY[1.500000,0.250000]::float8[]) AS m(t, w)');
        expect(after.params.slice(0, 3)).to.eql([['comedy', 'tv'], 2, ['a1']]);
      });

      it('refuses more_like_this options and fields it cannot run', () => {
        /**
         * Why the translator refuses a more_like_this.
         *
         * @param {Object} body - the clause body
         * @returns {string} the reason
         */
        function check(body) {
          return translator.check(articles({ query: { more_like_this: body } })).reason;
        }

        expect(check({ fields: ['tags'], like: 'x', boost_terms: 1 })).to.equal('more_like_this boost_terms');
        expect(check({ fields: ['tags', 'site'], like: 'x' })).to.equal('more_like_this needs exactly one field');
        expect(check({ fields: ['headline'], like: 'x' })).to.equal('more_like_this on a text field');
        expect(check({ fields: ['section'], like: 'x' })).to.equal('more_like_this on a normalized field');
        expect(check({ fields: ['tags'], like: [{ _index: 'products', _id: 'p' }] })).to.equal('more_like_this like item');
        expect(check({ fields: ['tags'], like: 'x', minimum_should_match: 'most' })).to.equal('minimum_should_match form');
      });

      it('runs multi_match over word-listed fields with the spellings the reader looked up, and nothing before', () => {
        const query = articles({ query: { multi_match: { query: 'Spidr screen', fields: ['headline^2', 'tags'], fuzziness: 'AUTO',
          max_expansions: 1 } } });
        const before = translator.translate(query);
        const spelled = new Map(before.spellings.map(request => [request.key, { spidr: 'spider', screen: 'screen' }[request.term] || null]));
        const after = translator.translate(query, { spelled });

        expect(where(before)).to.equal(' WHERE (FALSE OR FALSE)');
        expect(before.spellings.map(request => [request.field, request.term, request.edits])).to.eql([
          ['headline', 'spidr', 1], ['headline', 'screen', 2], ['tags', 'Spidr screen', 2]
        ]);
        expect(where(after)).to.equal(' WHERE (d.f_headline_tsv @@ to_tsquery(\'simple\', $1) OR FALSE)');
        expect(after.params[0]).to.equal('\'spider\' | \'screen\'');
        expect(after.approximate).to.equal(true);
      });

      it('needs every word in one field at minimum_should_match 100%, and a word with an apostrophe as a phrase of its parts', () => {
        const query = articles({ query: { multi_match: { query: 'O\'Neil cups', fields: ['headline'], minimum_should_match: '100%' } } });
        const before = translator.translate(query);
        const spelled = new Map(before.spellings.map(request => [request.key, request.term]));
        const after = translator.translate(query, { spelled });

        expect(after.params[0]).to.equal('(\'o\' <-> \'neil\') & \'cups\'');
        expect(where(translator.translate(query, { spelled: new Map([[before.spellings[0].key, 'o']]) }))).to.equal(' WHERE (FALSE)');
      });

      it('answers exists on an object through the fields mapped beneath it, and a dynamic object\'s other children', () => {
        const fixed = translator.translate(articleBool({ filter: { exists: { field: 'contributors' } } }));
        const dynamic = translator.translate(articleBool({ filter: { exists: { field: 'crosspost' } } }));

        expect(where(fixed)).to.include('search.es_values(d.doc, ARRAY[\'contributors\', \'name\'])');
        expect(where(fixed)).to.include(' OR ');
        expect(where(fixed)).to.include('search.es_values(d.doc, ARRAY[\'contributors\', \'share\'])');
        expect(where(fixed)).to.not.include('jsonb_each');
        expect(where(dynamic)).to.include('FROM jsonb_array_elements(search.es_items(d.doc->\'crosspost\')) AS o, '
          + 'jsonb_each(CASE jsonb_typeof(o) WHEN \'object\' THEN o ELSE \'{}\'::jsonb END) AS e '
          + 'WHERE e.key <> ALL($1::text[]) AND search.es_has_value(e.value)');
        expect(dynamic.params[0]).to.eql(['site']);
        expect(where(translator.translate(articleBool({ filter: { exists: { field: 'crosspost.news' } } }))))
          .to.equal(' WHERE (search.es_has_value(search.es_values(d.doc, ARRAY[\'crosspost\', \'news\'])))');
      });

      it('answers exists on an untyped object, and counts a child\'s multi-field beneath an object', () => {
        const mapping = { _doc: { properties: { meta: {}, info: { properties: { code: { type: 'keyword', ignore_above: 2,
          fields: { day: { type: 'date' } } } } } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        expect(odd.translate({ index: 'odd', body: { query: { exists: { field: 'meta' } } } }).sql).to.include('search.es_has_value(e.value)');
        expect(odd.translate({ index: 'odd', body: { query: { exists: { field: 'info' } } } }).sql).to.include('(d.norm->>\'info.code.day\') IS NOT NULL');
      });

      it('refuses a copy_to target, and checks an object\'s children for existence alone', () => {
        const mapping = { _doc: { properties: { first: { type: 'keyword', copy_to: 'all' }, all: { type: 'keyword' },
          info: { properties: { price: { type: 'float' }, body: { type: 'text', analyzer: 'english' }, hidden: { type: 'keyword', index: false,
            doc_values: false }, parts: { type: 'nested', properties: { x: { type: 'keyword' } } }, tag: { type: 'keyword' } } },
          copied: { properties: { all: { type: 'keyword' }, from: { type: 'keyword', copy_to: 'copied.all' } } } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));
        const info = odd.translate({ index: 'odd', body: { query: { exists: { field: 'info' } } } });

        expect(odd.check({ index: 'odd', body: { query: { term: { all: 'news' } } } }).reason).to.equal('copy_to target field');
        expect(info.sql).to.include('(cardinality(search.es_doubles(search.es_values(d.doc, ARRAY[\'info\', \'price\']))) > 0)');
        expect(info.sql).to.include('search.es_exists(search.es_values(d.doc, ARRAY[\'info\', \'body\']))');
        expect(info.sql).to.include('FALSE OR FALSE');
        expect(info.sql).to.include('OR search.es_exists(search.es_values(d.doc, ARRAY[\'info\', \'tag\']))');
        expect(odd.check({ index: 'odd', body: { query: { exists: { field: 'copied' } } } }).reason).to.equal('copy_to target field');

        const geo = lib.create(catalogModule.create({ indices: { geo: { mapping: { _doc: { properties: { place: { properties: {
          at: { type: 'geo_point' }, name: { type: 'keyword' } } } } } } } } }));

        expect(geo.translate({ index: 'geo', body: { query: { exists: { field: 'place' } } } }).sql)
          .to.include('search.es_exists(search.es_values(d.doc, ARRAY[\'place\', \'at\']))');

        const spots = lib.create(catalogModule.create({ indices: { spots: { mapping: { _doc: { properties: { place: { properties: {
          at: { type: 'geo_point', null_value: [0, 0] } } } } } } } } }));

        expect(spots.check({ index: 'spots', body: { query: { exists: { field: 'place' } } } }).reason).to.equal('geo field');
      });

      it('refuses a field a dynamic template may map, and exists on a dynamic object beside templates', () => {
        const mapping = { _doc: { dynamic_templates: [{ labels: { match: 'label_*', mapping: { type: 'keyword', normalizer: 'lowercase' } } }],
          properties: { tag: { type: 'keyword' }, flags: { dynamic: true, properties: { news: { type: 'boolean' } } } } } };
        const odd = lib.create(catalogModule.create({ indices: { odd: { mapping } } }));

        expect(odd.check({ index: 'odd', body: { query: { term: { label_category: 'news' } } } }).reason).to.equal('dynamic template field');
        expect(odd.check({ index: 'odd', body: { query: { exists: { field: 'flags' } } } }).reason).to.equal('dynamic template field');
        expect(odd.check({ index: 'odd', body: { query: { term: { other: true } } } })).to.eql({ supported: true, reason: null });
        expect(odd.check({ index: 'odd', body: { query: { term: { 'flags.news': true } } } })).to.eql({ supported: true, reason: null });
      });

      it('reads a date multi-field by its own name, which the writer keeps its parent\'s date under', () => {
        const result = translator.translate(articleBool({ filter: { range: { 'code.day': { gte: '2026-01-01' } } } }));

        expect(where(result)).to.equal(' WHERE ((((d.norm->>\'code.day\')::bigint) >= $1::bigint))');
      });

      it('matches wildcard * on an indexed term: a text field\'s words, a keyword\'s values, nothing in an object', () => {
        expect(where(translator.translate(articleBool({ filter: { wildcard: { headline: '*' } } })))).to.equal(' WHERE ((length(d.f_headline_tsv) > 0))');
        expect(where(translator.translate(articleBool({ filter: { wildcard: { site: '*' } } })))).to.equal(' WHERE (d.f_site IS NOT NULL)');
        expect(where(translator.translate(articleBool({ filter: { wildcard: { feeds: '*' } } })))).to.equal(' WHERE (FALSE)');
        expect(translator.check(articleBool({ filter: { wildcard: { wordCount: '*' } } })).reason).to.equal('wildcard on number field');
      });

      it('reads a true indexed flag through its true keys\' expression, which its GIN index serves', () => {
        const result = translator.translate(articleBool({ filter: { term: { 'featureTypes.news': true } } }));

        expect(where(result)).to.equal(' WHERE ((search.es_flags(d.doc->\'featureTypes\') @> $1::text[]))');
        expect(result.params[0]).to.eql(['news']);
      });

      it('answers a term of true or false on a dynamic field as a boolean, and refuses any other', () => {
        const off = translator.translate(articleBool({ filter: { term: { 'crosspost.news': false } } }));

        expect(translator.check(articleBool({ filter: { term: { 'crosspost.label': 'NEWS' } } })).reason).to.equal('non-boolean term on dynamic field');
        expect(translator.check(articleBool({ filter: { match: { 'crosspost.label': 'news' } } })).reason).to.equal('non-boolean term on dynamic field');
        expect(translator.check(articleBool({ filter: { terms: { 'crosspost.count': [true, 5] } } })).reason)
          .to.equal('non-boolean term on dynamic field');
        expect(off.params).to.include('{"crosspost":{"news":""}}');
        expect(translator.check(articleBool({ filter: { terms: { 'crosspost.news': ['true', false] } } }))).to.eql({ supported: true, reason: null });
      });

      it('reads a true flag from its column and keeps containment for other values', () => {
        const flag = translator.translate(articleBool({ filter: { term: { 'crosspost.sports': true } } }));
        const flagString = translator.translate(articleBool({ filter: { term: { 'feeds.newsfeed': 'true' } } }));
        const off = translator.translate(articleBool({ filter: { term: { 'feeds.rss': false } } }));

        expect(flag.sql).to.include('d.f_crosspost @> $1::text[]');
        expect(flag.params[0]).to.eql(['sports']);
        expect(flagString.sql).to.include('d.f_feeds @> $1::text[]');
        expect(off.sql).to.include('d.doc @> $1::jsonb');
      });

      it('checks a date exists through its column', () => {
        const result = translator.translate(articleBool({ filter: { exists: { field: 'date' } } }));
        const other = translator.translate({ index: 'products', body: { query: { exists: { field: 'date' } } } });

        expect(result.sql).to.include('d.f_date IS NOT NULL');
        expect(other.sql).to.include('(d.norm->>\'date\') IS NOT NULL');
      });

      it('reads the syndicated URL and normalized tags from their columns', () => {
        const result = translator.translate(articleBool({
          filter: [{ exists: { field: 'syndicatedUrl' } }, { match: { normalizedTags: 'tv' } }]
        }));

        expect(where(result)).to.include('d.f_has_syndicated_url');
        expect(where(result)).to.include('d.f_normalized_tags && ');
        expect(where(result)).to.not.include('d.doc');
      });
    });
  });
});
