'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const translatorModule = require('./translator');
const fixtures = require('../test/fixtures/indices');

describe(dirname, () => {
  describe(filename, () => {
    const catalog = catalogModule.create({ indices: fixtures.indices() });
    let log;
    let census;

    beforeEach(() => {
      log = sinon.stub();
      census = lib.create({ catalog, translator: translatorModule.create(catalog), log });
    });

    describe('shapeOf', () => {
      it('replaces values with types and collapses same-shaped array items', () => {
        expect(lib.shapeOf({ terms: { tags: ['a', 'b'] }, size: 10, flag: true, none: null })).to.eql({
          terms: { tags: ['<string>'] },
          size: '<number>',
          flag: '<boolean>',
          none: null
        });
      });
    });

    describe('record', () => {
      const query = { index: 'articles', body: { query: { term: { tags: 'tv' } } } };

      it('records nothing outside the sample', () => {
        expect(census.record({ op: 'search', query, caller: 'x' }, 0.5, () => 0.9)).to.equal(null);
        expect(census.record({ op: 'search', query, caller: 'x' }, 0)).to.equal(null);
        sinon.assert.notCalled(log);
      });

      it('groups queries by shape and counts callers', () => {
        census.record({ op: 'search', query, caller: 'article-list' }, 1);
        census.record({ op: 'search', query: { index: query.index, body: { query: { term: { tags: 'other' } } } }, caller: 'newsfeed' }, 1);

        const [shape] = census.shapes();

        expect(census.shapes()).to.have.length(1);
        expect(shape).to.include({ op: 'search', index: 'articles', supported: true, count: 2 });
        expect(shape.callers).to.eql({ 'article-list': 1, newsfeed: 1 });
      });

      it('logs the shape only, never the values, and the translator verdict', () => {
        census.record({ op: 'search', query: { index: 'articles', body: { query: { multi_match: { query: 'secret' } } } },
          caller: 'search-page' }, 1);

        const [message, meta] = log.firstCall.args.slice(1);

        expect(message).to.include('supported=false reason=query type multi_match');
        expect(meta.shape).to.not.include('secret');
      });

      it('records mget by index', () => {
        const entry = census.record({ op: 'mget', query: { index: 'articles', ids: ['a'], fields: ['x'] }, caller: 'y' }, 1);
        const other = census.record({ op: 'mget', query: { index: 'cities', ids: ['a'] }, caller: 'y' }, 1);

        expect(entry).to.include({ op: 'mget', supported: true });
        expect(other).to.include({ supported: false, reason: 'index not copied' });
      });

      it('keeps one registry per census', () => {
        census.record({ op: 'search', query, caller: 'x' }, 1);
        census.reset();

        expect(census.shapes()).to.eql([]);
      });
    });
  });
});
