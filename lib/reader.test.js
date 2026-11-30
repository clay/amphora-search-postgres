'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const settingsModule = require('./settings');
const translatorModule = require('./translator');
const fixtures = require('../test/fixtures/indices');

describe(dirname, () => {
  describe(filename, () => {
    const catalog = catalogModule.create({ indices: fixtures.indices() });
    let query;
    let pool;
    let settings;
    let reader;

    beforeEach(() => {
      query = sinon.stub();
      pool = { readPool: sinon.stub().returns({ query, connect: () => Promise.resolve({ query, release: () => {} }) }) };
      settings = settingsModule.create({ source: { readTimeoutMs: 1500 } });
      reader = lib.create({
        catalog,
        translator: translatorModule.create(catalog),
        pool,
        migrations: { ensureSchema: sinon.stub().resolves(), isMissingSchema: () => false },
        settings
      });
    });

    describe('search', () => {
      it('answers in Elasticsearch 6 shape, with sort values and a numeric total', async () => {
        query.onFirstCall().resolves({ rows: [
          { id: 'a', doc: { x: 1, y: 2 }, _score: null, _s0: '1700000000000' },
          { id: 'b', doc: { x: 3 }, _score: null, _s0: null }
        ] });
        query.onSecondCall().resolves({ rows: [{ total: '12' }] });

        const result = await reader.search({ index: 'articles', body: { sort: [{ date: 'desc' }], _source: ['x'] } });

        expect(result.hits).to.eql({
          total: 12,
          max_score: null,
          hits: [
            { _index: 'articles', _type: '_doc', _id: 'a', _score: null, _source: { x: 1 }, sort: [1700000000000] },
            { _index: 'articles', _type: '_doc', _id: 'b', _score: null, _source: { x: 3 }, sort: [translatorModule.MISSING_LAST_DESC] }
          ]
        });
      });

      it('gives a missing value the stand-in that sorts where it goes, first or last, either way', () => {
        /**
         * The sort value of a missing date.
         *
         * @param {string} order - `asc` or `desc`
         * @param {string} nulls - `FIRST` or `LAST`
         * @returns {number} the stand-in
         */
        function sort(order, nulls) {
          return lib.sortValue(null, { kind: 'date', order, nulls });
        }

        expect([sort('asc', 'LAST'), sort('desc', 'LAST'), sort('asc', 'FIRST'), sort('desc', 'FIRST')]).to.eql([
          translatorModule.MISSING_LAST_ASC, translatorModule.MISSING_LAST_DESC, translatorModule.MISSING_LAST_DESC, translatorModule.MISSING_LAST_ASC
        ]);
        expect(lib.sortValue(null, { kind: 'keyword', order: 'asc', nulls: 'FIRST' })).to.equal(null);
        // A double's missing value is infinity, which Elasticsearch writes as a string.
        expect([lib.sortValue(null, { kind: 'number', doubles: true, order: 'asc', nulls: 'LAST' }),
          lib.sortValue(null, { kind: 'number', doubles: true, order: 'desc', nulls: 'LAST' })]).to.eql(['Infinity', '-Infinity']);
      });

      it('explains a search: the plan Postgres ran it with, under EXPLAIN ANALYZE', async () => {
        query.resolves({ rows: [{ 'QUERY PLAN': 'Index Scan using articles_f_date_idx' }, { 'QUERY PLAN': 'Execution Time: 1 ms' }] });

        const plan = await reader.explain({ index: 'articles', body: { query: { term: { site: 'news' } }, sort: [{ date: 'desc' }] } });

        expect(plan).to.eql(['Index Scan using articles_f_date_idx', 'Execution Time: 1 ms']);
        expect(query.firstCall.args[0]).to.match(/^EXPLAIN \(ANALYZE, BUFFERS\) SELECT d.id/);
        sinon.assert.calledOnce(query);
      });

      it('skips the count query when asked, leaving the total null', async () => {
        query.onFirstCall().resolves({ rows: [{ id: 'a', doc: { x: 1 }, _score: null, _s0: '1700000000000' }] });

        const result = await reader.search({ index: 'articles', body: { sort: [{ date: 'desc' }] } }, { total: false });

        sinon.assert.calledOnce(query);
        expect(result.hits.total).to.equal(null);
        expect(result.hits.hits.map(hit => hit._id)).to.eql(['a']);
      });

      it('gives scores and no sort values when unsorted', async () => {
        query.onFirstCall().resolves({ rows: [{ id: 'a', doc: {}, _score: null, _s0: '1' }] });
        query.onSecondCall().resolves({ rows: [{ total: '1' }] });

        const result = await reader.search({ index: 'articles', body: {} });

        expect(result.hits.max_score).to.equal(1);
        expect(result.hits.hits[0]).to.not.have.property('sort');
        expect(result.hits.hits[0]._score).to.equal(1);
      });

      it('reads with the switch\'s timeout, the default until the switch has loaded', async () => {
        query.resolves({ rows: [{ total: '0' }] });

        await reader.count({ index: 'authors', body: {} });
        await settings.refresh();
        await reader.count({ index: 'authors', body: {} });
        expect(pool.readPool.args.map(args => args[0])).to.eql([1000, 1500]);
      });

      it('throws the translator refusal before touching Postgres', async () => {
        const error = await reader.search({ index: 'articles', body: { aggs: {} } }).catch(err => err);

        expect(error.refused).to.equal(true);
        sinon.assert.notCalled(query);
      });
    });

    describe('count', () => {
      it('returns a number', async () => {
        query.resolves({ rows: [{ total: '5' }] });

        expect(await reader.count({ index: 'authors', body: { query: { match_all: {} } } })).to.equal(5);
      });
    });

    describe('mget', () => {
      it('answers every id in order, filtering _source', async () => {
        query.resolves({ rows: [{ id: 'b', doc: { name: 'B', bio: 'x' } }] });

        expect(await reader.mget('authors', ['a', 'b'], ['name'])).to.eql({ docs: [
          { _index: 'authors', _type: '_doc', _id: 'a', found: false },
          { _index: 'authors', _type: '_doc', _id: 'b', _version: 1, found: true, _source: { name: 'B' } }
        ] });
      });

      it('refuses an index the site does not copy', async () => {
        expect((await reader.mget('pages', ['a']).catch(err => err)).reason).to.equal('index not copied');
      });

      it('refuses an index whose mapping filters the _source Elasticsearch answers with, without reading', async () => {
        const limited = catalogModule.create({ indices: { notes: { mapping: { _doc: { _source: { excludes: ['privateNote'] }, properties: {} } } } } });
        const notes = lib.create({ catalog: limited, translator: translatorModule.create(limited), pool,
          migrations: { ensureSchema: sinon.stub().resolves(), isMissingSchema: () => false }, settings });

        expect((await notes.mget('notes', ['a']).catch(err => err)).reason).to.equal('mapping _source filtered');
        sinon.assert.notCalled(query);
      });
    });
  });
});
