'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const fixtures = require('../test/fixtures/indices');

describe(dirname, () => {
  describe(filename, () => {
    const catalog = lib.create({ indices: fixtures.indices(), prefix: 'branch' });

    describe('names', () => {
      it('strips the prefix and the version suffix, and adds the prefix back', () => {
        expect(catalog.logicalIndex('branch_articles')).to.equal('articles');
        expect(catalog.logicalIndex('articles_v1')).to.equal('articles');
        expect(catalog.prefixed('articles')).to.equal('branch_articles');
        expect(lib.create({ indices: {} }).prefixed('articles')).to.equal('articles');
      });

      it('names the table for copied indices only', () => {
        expect(catalog.tableOf('branch_articles_v1')).to.equal('search.articles');
        expect(lib.create({ indices: { 'top-stories': {} } }).tableOf('top-stories')).to.equal('search.top_stories');
        expect(catalog.tableOf('pages')).to.equal(null);
        expect(catalog.names()).to.eql(['articles', 'authors', 'products']);
      });

      it('refuses names that cannot be a table', () => {
        expect(() => lib.create({ indices: { 'Bad Name': {} } })).to.throw('Index name Bad Name');
        expect(() => lib.create({ indices: { '1st': {} } })).to.throw('starting with a letter');
      });

      it('refuses a table or an index named like another relation the package builds, as Postgres names both from one set', () => {
        expect(() => lib.create({ indices: { articles: {}, articles_written_at_idx: {} } })).to.throw('Index articles would build '
          + 'articles_written_at_idx, a name the table of index articles_written_at_idx already has; rename one');
        expect(() => lib.create({ indices: { terms_pkey: {} } }))
          .to.throw('Index terms_pkey would use the table search.terms_pkey, a name the package itself gives an index; rename it');
        // A column `b_c` of `a` and a column `c` of `a_b` would both be indexed as a_b_c_idx.
        expect(() => lib.create({ indices: {
          a: { mapping: { properties: { b_c: { type: 'keyword' } } }, columns: [{ field: 'b_c', column: 'b_c' }] },
          a_b: { mapping: { properties: { c: { type: 'keyword' } } }, columns: [{ field: 'c', column: 'c' }] }
        } })).to.throw('Index a_b would build a_b_c_idx, a name index a already has; rename one');
        expect(lib.create({ indices: fixtures.indices() }).names()).to.eql(['articles', 'authors', 'products']);
      });

      it('refuses a name too long for Postgres to keep its table\'s names whole, which two indices could then share', () => {
        const longest = `a${'-'.repeat(47)}`;

        expect(lib.create({ indices: { [longest]: {} } }).tableOf(longest)).to.equal(`search.a${'_'.repeat(47)}`);
        expect(() => lib.create({ indices: { [`${longest}x`]: {} } }))
          .to.throw(`Index name ${longest}x: use at most 48 characters, so Postgres keeps its table's names whole`);
      });

      it('refuses a name whose table the package keeps for itself', () => {
        expect(() => lib.create({ indices: { terms: {} } }))
          .to.throw('Index terms would use the table search.terms, which the package keeps for itself; rename it');
        expect(() => lib.create({ indices: { 'package-migrations': {} } })).to.throw('search.package_migrations');
      });

      it('refuses two names that make the same table, which would mix their documents', () => {
        expect(() => lib.create({ indices: { 'news-items': {}, news_items: {} } }))
          .to.throw('Indices news-items and news_items would share the table search.news_items; rename one');
      });
    });

    describe('fields', () => {
      it('resolves fields against the index mapping', () => {
        expect(catalog.resolveField('articles', 'tags')).to.include({ kind: 'keyword' });
        expect(catalog.resolveField('nope', 'tags')).to.include({ kind: 'unknownIndex' });
        expect(catalog.derivedFields('nope')).to.eql({ dates: [], normalized: [] });
      });

      it('knows single-valued keyword fields, top-level only', () => {
        expect(catalog.isSingleValued('articles', ['site'])).to.equal(true);
        expect(catalog.isSingleValued('articles', ['tags'])).to.equal(false);
        expect(catalog.isSingleValued('products', ['pageUri'])).to.equal(true);
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, singleValued: ['headline'] } } }))
          .to.throw('singleValued headline must be a top-level keyword field');
      });

      it('finds the stored column for an expression and the flag column for an object', () => {
        expect(catalog.column('articles', '((d.norm->>\'date\')::bigint)')).to.equal('d.f_date');
        expect(catalog.column('products', '((d.norm->>\'date\')::bigint)')).to.equal('((d.norm->>\'date\')::bigint)');
        expect(catalog.flagColumn('articles', 'feeds')).to.equal('d.f_feeds');
        expect(catalog.flagColumn('articles', 'contributors')).to.equal(null);
      });

      it('refuses two declarations that make the same column', () => {
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles,
          columns: ['tags', { field: 'normalizedTags', column: 'f_tags' }] } } })).to.throw('two declarations make column f_tags');
      });
    });

    describe('options', () => {
      it('orders by date when the mapping has one, or by the field the site names', () => {
        expect(catalog.dateField('articles')).to.equal('date');
        expect(lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, dateField: 'publishTime' } } })
          .dateField('articles')).to.equal('publishTime');
        expect(lib.create({ indices: { x: {} } }).dateField('x')).to.equal(null);
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, dateField: 'tags' } } }))
          .to.throw('dateField tags must be a date field holding one date');
      });

      it('orders by no date the engine cannot read', () => {
        const mapping = { _doc: { properties: { date: { type: 'date', format: 'yyyy/MM/dd' } } } };

        expect(lib.create({ indices: { odd: { mapping } } }).dateField('odd')).to.equal(null);
        expect(() => lib.create({ indices: { odd: { mapping, dateField: 'date' } } })).to.throw('in a format the engine reads');
      });

      it('knows the date fields declared to hold several dates, which never order an index', () => {
        const several = lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, multiValuedDates: ['date'] } } });

        expect(catalog.isMultiValuedDate('articles', 'eventDates')).to.equal(true);
        expect(catalog.isMultiValuedDate('articles', 'date')).to.equal(false);
        expect(catalog.derivedFields('articles').dates.filter(date => date.all).map(date => date.field)).to.eql(['eventDates']);
        expect(several.dateField('articles')).to.equal(null);
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, multiValuedDates: ['tags'] } } }))
          .to.throw('multiValuedDates tags must be a date field');
      });

      it('lists the terms of top-level keyword fields without a normalizer, and no other', () => {
        expect(catalog.termLists('articles')).to.eql(['tags']);
        expect(catalog.isTermListed('articles', ['tags'])).to.equal(true);
        expect(catalog.isTermListed('articles', ['normalizedTags'])).to.equal(false);
        expect(catalog.termLists('nope')).to.eql([]);
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, termLists: ['section'] } } }))
          .to.throw('articles: termLists section must be a top-level keyword field without a normalizer');
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, termLists: ['headline'] } } }))
          .to.throw('termLists headline');
      });

      it('queries an indexed flag through its true keys\' expression, and only a top-level object without a flags column', () => {
        expect(catalog.flagColumn('articles', 'featureTypes')).to.equal('search.es_flags(d.doc->\'featureTypes\')');
        expect(catalog.flagColumn('articles', 'crosspost')).to.equal('d.f_crosspost');
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, indexedFlags: ['tags'] } } }))
          .to.throw('articles: indexedFlags tags must be a top-level object without a flags column');
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, columns: [{ field: 'feeds', as: 'flags' }],
          indexedFlags: ['feeds'] } } })).to.throw('indexedFlags feeds');
      });

      it('lists the words of text and keyword fields', () => {
        expect(catalog.hasWordList('articles', 'authors.normalized')).to.equal(true);
        expect(catalog.hasWordList('articles', 'teaser')).to.equal(false);
        expect(() => lib.create({ indices: { articles: { mapping: fixtures.MAPPINGS.articles, wordLists: ['date'] } } }))
          .to.throw('articles: wordLists date must be a text or keyword field');
      });

      it('answers prefix on arrays unless the index says not to, and keeps its source', () => {
        const source = { documents: () => ({}) };
        const withSource = lib.create({ indices: { articles: { source } } });

        expect(catalog.arrayPrefix('articles')).to.equal(false);
        expect(catalog.arrayPrefix('products')).to.equal(true);
        expect(withSource.source('articles')).to.equal(source);
        expect(catalog.source('articles')).to.equal(null);
      });
    });
  });
});
