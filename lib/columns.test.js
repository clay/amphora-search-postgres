'use strict';

const expect = require('chai').expect;
const fs = require('fs');
const path = require('path');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const mappings = require('./mappings');
const catalogModule = require('./catalog');
const fixtures = require('../test/fixtures/indices');

const ARTICLES = { name: 'articles', mapping: mappings.compile(fixtures.MAPPINGS.articles), singleValued: ['site'] };
const PRODUCTS = { name: 'products', mapping: mappings.compile(fixtures.MAPPINGS.products), singleValued: [] };

/**
 * The SQL of the example site's migrations.
 *
 * @returns {string[]} each file's contents, in order
 */
function fixtureFiles() {
  return fs.readdirSync(fixtures.MIGRATIONS).sort().map(file => fs.readFileSync(path.join(fixtures.MIGRATIONS, file), 'utf8'));
}

describe(dirname, () => {
  describe(filename, () => {
    describe('declare', () => {
      it('holds the expression the translator reads for each kind of field', () => {
        expect(lib.declare(ARTICLES, 'date')).to.eql({ field: 'date', as: 'value', name: 'f_date', type: 'bigint',
          expr: '((d.norm->>\'date\')::bigint)' });
        expect(lib.declare(ARTICLES, 'site')).to.include({ name: 'f_site', type: 'text', expr: '(d.doc->>\'site\')' });
        expect(lib.declare(ARTICLES, 'tags')).to.include({ name: 'f_tags', type: 'text[]', expr: 'search.es_keywords(d.doc->\'tags\')' });
        expect(lib.declare(ARTICLES, 'wordCount')).to.include({ type: 'numeric[]', expr: 'search.es_integers(d.doc->\'wordCount\', \'integer\')' });
        expect(lib.declare(PRODUCTS, 'price')).to.include({ type: 'float8[]', expr: 'search.es_doubles(d.doc->\'price\')' });
        expect(lib.declare(ARTICLES, 'contributors.role')).to.include({ name: 'f_contributors_role', type: 'text[]',
          expr: 'search.es_keywords(search.es_values(d.doc, ARRAY[\'contributors\', \'role\']))' });
        expect(lib.declare(ARTICLES, 'authors.normalized')).to.include({ name: 'f_authors_normalized', type: 'text[]',
          expr: 'search.es_keywords(d.norm->\'authors.normalized\')' });
        expect(lib.declare(ARTICLES, 'headline')).to.include({ name: 'f_headline_tsv', type: 'tsvector',
          expr: 'search.es_tsvector(d.doc->\'headline\')' });
      });

      it('holds whether a field exists, or the true keys of a flag object', () => {
        expect(lib.declare(ARTICLES, { field: 'syndicatedUrl', as: 'exists' })).to.include({ name: 'f_has_syndicated_url',
          type: 'boolean', expr: 'search.es_exists(d.doc->\'syndicatedUrl\')' });
        expect(lib.declare(ARTICLES, { field: 'feeds', as: 'flags' })).to.include({ name: 'f_feeds', type: 'text[]',
          expr: 'search.es_true_keys(d.doc->\'feeds\')' });
        expect(lib.declare(ARTICLES, { field: 'teaser', as: 'exists' })).to.include({ name: 'f_has_teaser', type: 'boolean' });
      });

      it('leaves out keywords past ignore_above, and refuses number types Elasticsearch rounds', () => {
        const single = Object.assign({}, ARTICLES, { singleValued: ['site', 'code'] });

        expect(lib.declare(ARTICLES, 'codes')).to.include({ type: 'text[]', expr: 'search.es_keywords_up_to(d.doc->\'codes\', 4)' });
        expect(lib.declare(single, 'code')).to.include({ type: 'text', expr: 'search.es_keyword_up_to((d.doc->>\'code\'), 4)' });
        expect(lib.declare(ARTICLES, { field: 'codes', as: 'exists' })).to.include({ name: 'f_has_codes',
          expr: '(cardinality(search.es_keywords_up_to(d.doc->\'codes\', 4)) > 0)' });
        expect(() => lib.declare(PRODUCTS, 'rating')).to.throw('products: rating is a half_float field, which the translator refuses');
        expect(() => lib.declare(PRODUCTS, 'cost')).to.throw('products: cost is a scaled_float field');
        expect(() => lib.declare({ name: 'odd', mapping: mappings.compile({ properties: { count: { type: 'long', coerce: false, ignore_malformed: true } } }),
          singleValued: [] }, 'count')).to.throw('odd: count leaves out the values it would coerce, which the translator refuses');
        expect(() => lib.declare({ name: 'odd', mapping: mappings.compile({ properties: { price: { type: 'float' } } }), singleValued: [] },
          'price')).to.throw('odd: price is a float field, which the translator refuses');
        expect(() => lib.declare({ name: 'odd', mapping: mappings.compile({ properties: { first: { type: 'keyword', copy_to: 'all' },
          all: { type: 'keyword' } } }), singleValued: [] }, 'all')).to.throw('odd: all is a copy_to target, which the translator refuses');
        expect(() => lib.declare({ name: 'odd', mapping: mappings.compile({ _doc: { dynamic_templates: [{ all: { mapping: { type: 'keyword' } } }],
          properties: {} } }), singleValued: [] }, 'label')).to.throw('odd: label may be mapped by a dynamic template, which the translator refuses');
      });

      it('takes a column name the site chooses', () => {
        expect(lib.declare(ARTICLES, { field: 'authors.normalized', column: 'f_authors' }).name).to.equal('f_authors');
        expect(() => lib.declare(ARTICLES, { field: 'tags', column: 'Tags' })).to.throw('column name Tags');
        expect(() => lib.declare(ARTICLES, { field: 'site', column: 'id' }))
          .to.throw('articles: column name id is one every index\'s table has; choose another with column');
        expect(lib.declare(ARTICLES, { field: 'tags', column: `f_${'t'.repeat(61)}` }).name).to.have.length(63);
        expect(() => lib.declare(ARTICLES, { field: 'tags', column: `f_${'t'.repeat(62)}` }))
          .to.throw(`articles: column name f_${'t'.repeat(62)} is longer than the 63 bytes Postgres keeps; choose a shorter one with column`);
      });

      it('refuses columns the translator would never read', () => {
        expect(() => lib.declare(ARTICLES, 'hasAudio')).to.throw('articles: hasAudio: the translator never reads boolean fields');
        expect(() => lib.declare(ARTICLES, 'slug')).to.throw('articles: slug is not in the mapping');
        expect(() => lib.declare(ARTICLES, 'extra.note')).to.throw('articles: extra.note is not in the mapping');
        expect(() => lib.declare({ name: 'odd', mapping: mappings.compile({ properties: { status: { type: 'keyword', null_value: 'NONE' } } }),
          singleValued: [] }, 'status')).to.throw('odd: status has a null_value, which the translator refuses');
        expect(() => lib.declare({ name: 'odd', mapping: mappings.compile({ properties: { hidden: { type: 'keyword', index: false } } }),
          singleValued: [] }, 'hidden')).to.throw('odd: hidden is not indexed, so the translator refuses it');
        expect(() => lib.declare({ name: 'odd', mapping: mappings.compile({ properties: { day: { type: 'date', format: 'yyyy/MM/dd' } } }),
          singleValued: [] }, 'day')).to.throw('odd: day has a date format the engine cannot read');
        expect(() => lib.declare({ name: 'odd', mapping: mappings.compile({ properties: { body: { type: 'text', analyzer: 'english' } } }),
          singleValued: [] }, 'body')).to.throw('odd: body uses the english analyzer, which the translator refuses');
        expect(() => lib.declare(ARTICLES, { field: 'site', as: 'exists' })).to.throw('without an exists column');
        expect(() => lib.declare(ARTICLES, { field: 'date', as: 'exists' })).to.throw('without an exists column');
        expect(() => lib.declare(ARTICLES, { field: 'contributors', as: 'exists' })).to.throw('without an exists column');
        expect(() => lib.declare(ARTICLES, { field: 'tags', as: 'flags' })).to.throw('flags columns need a top-level object');
        expect(() => lib.declare(ARTICLES, { field: 'tags', as: 'sum' })).to.throw('unknown column kind sum');
        expect(() => lib.declare(Object.assign({ multiValuedDates: ['eventDates'] }, ARTICLES), 'eventDates'))
          .to.throw('eventDates holds several dates, which no single-value column can store');
        expect(() => lib.declare(ARTICLES, {})).to.throw('needs a field');
      });

      it('makes snake_case names', () => {
        expect(lib.snake('publishTime')).to.equal('publish_time');
        expect(lib.snake('feeds.most-popular')).to.equal('feeds_most_popular');
      });
    });

    describe('migrationSql', () => {
      it('adds every declared column with an index, and nothing for an index without declarations', () => {
        const sql = lib.migrationSql('search.articles', [lib.declare(ARTICLES, 'date'), lib.declare(ARTICLES, 'tags'),
          lib.declare(ARTICLES, { field: 'syndicatedUrl', as: 'exists' })]);

        expect(sql).to.include('ADD COLUMN IF NOT EXISTS f_date bigint GENERATED ALWAYS AS (((norm->>\'date\')::bigint)) STORED,');
        expect(sql).to.include('CREATE INDEX IF NOT EXISTS articles_f_date_idx ON search.articles (f_date DESC NULLS LAST, id);');
        expect(sql).to.include('CREATE INDEX IF NOT EXISTS articles_f_tags_idx ON search.articles USING gin (f_tags) WITH (gin_pending_list_limit = 64);');
        expect(sql).not.to.include('f_has_syndicated_url_idx');
        expect(sql).to.include('ANALYZE search.articles;');
        expect(lib.migrationSql('search.products', [])).to.equal('');
      });

      it('ends an index name Postgres would cut short in a hash, so two columns\' indexes beginning alike stay apart', () => {
        const columns = ['one', 'two'].map(end => lib.declare(ARTICLES, { field: 'tags', column: `f_${'t'.repeat(50)}_${end}` }));
        const [first, second] = lib.migrationSql('search.articles', columns).match(/(?<=CREATE INDEX IF NOT EXISTS )\w+/g);

        expect(first).to.match(/^articles_f_t{43}_[0-9a-f]{8}$/);
        expect(second).to.match(/^articles_f_t{43}_[0-9a-f]{8}$/).and.not.equal(first);
      });

      it('gives a double field a float8[] column with a GIN index, which reads back as declared', () => {
        const price = lib.declare(PRODUCTS, 'price');
        const sql = lib.migrationSql('search.products', [price]);

        expect(sql).to.include('ADD COLUMN IF NOT EXISTS f_price float8[] GENERATED ALWAYS AS (search.es_doubles(doc->\'price\')) STORED;');
        expect(sql).to.include('CREATE INDEX IF NOT EXISTS products_f_price_idx ON search.products USING gin (f_price)');
        expect(lib.check([{ table: 'search.products', columns: [price] }], [sql])).to.eql([]);
      });
    });

    describe('generatedColumns', () => {
      it('reads stored columns from ALTER TABLE statements, comments and line breaks aside, later files winning', () => {
        const columns = lib.generatedColumns([
          '-- ADD COLUMN IF NOT EXISTS f_fake text GENERATED ALWAYS AS (x) STORED\nALTER TABLE search.a\n  ADD COLUMN IF NOT EXISTS f_x text[]\n'
            + '    GENERATED ALWAYS AS (search.es_keywords(doc->\'x\')) STORED,\n  ADD COLUMN f_y bigint GENERATED ALWAYS AS (((norm->>\'y\')::bigint)) STORED;',
          'ALTER TABLE search.a DROP COLUMN IF EXISTS f_y;'
        ]);

        expect(columns).to.eql({ 'search.a': { f_x: { type: 'text[]', expr: 'search.es_keywords(doc->\'x\')' } } });
      });
    });

    describe('check', () => {
      const catalog = catalogModule.create({ indices: fixtures.indices() });

      it('finds every declaration of the example site in its migrations', () => {
        expect(lib.check(catalog.entries(), fixtureFiles())).to.eql([]);
      });

      it('writes only the indexes of indexed flags for an index without columns, and reports one no migration indexes', () => {
        const sql = lib.migrationSql('search.products', [], ['offers']);

        expect(sql).to.equal(['-- Indexed flags of search.products: GIN indexes on the expression the translator emits for their true keys.',
          'CREATE INDEX IF NOT EXISTS products_offers_flags_idx ON search.products USING gin (search.es_flags(doc->\'offers\')) '
          + 'WITH (gin_pending_list_limit = 64);', '', 'ANALYZE search.products;', ''].join('\n'));
        expect(lib.check([{ table: 'search.products', columns: [], indexedFlags: ['offers'] }], [sql])).to.eql([]);
        expect(lib.check([{ table: 'search.products', columns: [], indexedFlags: ['offers'] }], [''])).to.eql([
          'search.products: indexed flag offers: no migration indexes search.es_flags(doc->\'offers\')'
        ]);
      });

      it('reports a column whose expression or type drifted, a missing one, and one nothing declares', () => {
        const files = fixtureFiles().map(sql => sql
          .replace('(doc->>\'site\')', '(doc->>\'sites\')')
          .replace('f_publish_time bigint', 'f_publish_time text')
          .replace(/ {2}ADD COLUMN IF NOT EXISTS f_feeds .*\n/, '')
          .replace('f_crosspost text[] GENERATED ALWAYS AS (search.es_true_keys(doc->\'crosspost\')) STORED,',
            'f_crosspost text[] GENERATED ALWAYS AS (search.es_true_keys(doc->\'crosspost\')) STORED,\n  ADD COLUMN IF NOT EXISTS f_old text GENERATED ALWAYS AS ((doc->>\'old\')) STORED,'));

        expect(lib.check(catalog.entries(), files)).to.eql([
          'search.articles.f_publish_time: a migration makes it text, the declaration bigint',
          'search.articles.f_site: a migration computes (doc->>\'sites\'), the declaration (doc->>\'site\')',
          'search.articles.f_feeds: declared, but no migration adds it',
          'search.articles.f_old: a migration adds it, but nothing declares it, so no query reads it'
        ]);
      });
    });
  });
});
