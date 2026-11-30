'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const censusModule = require('./census');
const settingsModule = require('./settings');
const translatorModule = require('./translator');
const fixtures = require('../test/fixtures/indices');

const QUERY = { index: 'articles', body: { query: { term: { tags: 'tv' } } } };
const ES_RESULT = { hits: { total: 1, hits: [{ _id: 'a', _source: { x: 1 }, sort: [1] }] } };

/**
 * Waits for work started off the request path.
 *
 * @returns {Promise} resolves on the next turn
 */
function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

/**
 * Resolves with a value a turn later, as a slower backend would.
 *
 * @param {*} value - the answer
 * @returns {Promise} resolves with it
 */
function later(value) {
  return new Promise(resolve => setImmediate(() => resolve(value)));
}

describe(dirname, () => {
  describe(filename, () => {
    const catalog = catalogModule.create({ indices: fixtures.indices() });
    let log;
    let settings;
    let census;
    let reader;
    let routing;

    /**
     * Turns switches on.
     *
     * @param {Object} value - the switch value
     */
    function turn(value) {
      settings.setSnapshot(settingsModule.normalize(value));
    }

    beforeEach(() => {
      log = sinon.stub();
      settings = settingsModule.create();
      census = censusModule.create({ catalog, translator: translatorModule.create(catalog), log: sinon.stub() });
      reader = { search: sinon.stub(), count: sinon.stub(), mget: sinon.stub() };
      routing = lib.create({ settings, reader, census, caller: { fromStack: () => 'from-stack' }, catalog, log });
    });

    describe('route', () => {
      it('is null while every switch is off', () => {
        expect(routing.route('search', QUERY)).to.equal(null);
      });

      it('picks the caller over the index over the default', () => {
        turn({ read: { default: 'shadow', indices: { articles: 'pg' }, callers: { newsfeed: 'es' } } });

        expect(routing.route('search', QUERY, { caller: 'newsfeed' })).to.equal(null);
        expect(routing.route('search', QUERY, { caller: 'article-list' })).to.include({ mode: 'pg', index: 'articles' });
        expect(routing.route('search', { index: 'authors' }, { caller: 'x' })).to.include({ mode: 'shadow' });
        expect(routing.route('search', { index: 'authors' })).to.include({ caller: 'from-stack' });
      });

      it('records the census even when Elasticsearch answers', () => {
        turn({ census: 1 });

        expect(routing.route('search', QUERY, { caller: 'x' })).to.equal(null);
        expect(census.shapes()).to.have.length(1);
      });
    });

    describe('search', () => {
      it('answers from Postgres in pg mode', async () => {
        turn({ read: { default: 'pg' } });
        reader.search.resolves({ hits: { total: 0, hits: [] } });

        const es = sinon.stub().resolves(ES_RESULT);
        const result = await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, es);

        expect(result.hits.total).to.equal(0);
        sinon.assert.notCalled(es);
        expect(routing.summary()[0]).to.include({ pg: 1, fallbacks: 0 });
      });

      it('falls back to Elasticsearch on a refusal, counting it', async () => {
        turn({ read: { default: 'pg' } });
        reader.search.rejects(new translatorModule.Refusal('query type nested'));

        const es = sinon.stub().resolves(ES_RESULT);

        expect(await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, es)).to.equal(ES_RESULT);
        expect(routing.summary()[0]).to.include({ fallbacks: 1 });
        expect(routing.summary()[0].refused).to.eql({ 'query type nested': 1 });
      });

      it('falls back to Elasticsearch on an error, logging it', async () => {
        turn({ read: { default: 'pg' } });
        reader.search.rejects(new Error('statement timeout'));

        expect(await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves(ES_RESULT)))
          .to.equal(ES_RESULT);
        expect(routing.summary()[0]).to.include({ fallbacks: 1, errors: 1 });
        expect(log.lastCall.args[1]).to.include('[SEARCH][READ_MODEL][FALLBACK] op=search caller=x index=articles');
      });

      it('answers with Elasticsearch in shadow mode and compares after', async () => {
        turn({ read: { default: 'shadow' }, shadowSample: 1 });
        reader.search.resolves(ES_RESULT);

        const es = sinon.stub().resolves(ES_RESULT);
        const result = await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, es);

        expect(result).to.equal(ES_RESULT);
        await tick();
        expect(routing.summary()[0]).to.include({ compared: 1, matched: 1 });
        expect(routing.summary()[0].esMs).to.include({ n: 1 });
        expect(log.lastCall.args[1]).to.include('[SEARCH][SHADOW] op=search caller=x index=articles match=true');
      });

      it('keeps the last mismatches as examples, setting aside ignored fields', async () => {
        turn({ read: { default: 'shadow' }, shadowSample: 1, compareIgnoreFields: ['x'] });
        reader.search.resolves({ hits: { total: 1, hits: [{ _id: 'a', _source: { x: 2 }, sort: [1] }] } });

        await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves(ES_RESULT));
        await tick();
        expect(routing.summary()[0]).to.include({ compared: 1, matched: 1 });

        reader.search.resolves({ hits: { total: 2, hits: [] } });
        await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves(ES_RESULT));
        await tick();
        expect(routing.summary()[0].examples[0]).to.include({ match: false, total: false, esTotal: 1, pgTotal: 2 });
        expect(routing.summary()[0].mismatched).to.include({ total: 1, ids: 1 });
      });

      it('skips the count and the total check for a caller that never sees hits.total', async () => {
        turn({ read: { default: 'shadow' }, shadowSample: 1 });
        reader.search.resolves({ hits: { total: null, hits: ES_RESULT.hits.hits } });

        await routing.search(routing.route('search', QUERY, { caller: 'x', total: false }), QUERY, sinon.stub().resolves(ES_RESULT));
        await tick();

        sinon.assert.calledWith(reader.search, QUERY, { total: false });
        expect(routing.summary()[0]).to.include({ compared: 1, matched: 1 });
      });

      it('compares the answer as Elasticsearch sent it, even after the caller changes it', async () => {
        /**
         * A fresh copy of the answer.
         *
         * @returns {Object} the answer
         */
        function answer() {
          return { hits: { total: 1, hits: [{ _id: 'a', _source: { x: 1 }, sort: [1] }] } };
        }

        turn({ read: { default: 'shadow' }, shadowSample: 1 });
        reader.search.callsFake(() => later(answer()));

        const result = await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves(answer()));

        result.hits.hits[0]._source.callout = 'added by the component';
        await tick();
        await tick();
        expect(routing.summary()[0]).to.include({ compared: 1, matched: 1 });
      });

      it('runs at most 20 shadows at once, counting those still waiting on Elasticsearch', async () => {
        const answers = [];

        turn({ read: { default: 'shadow' }, shadowSample: 1 });
        reader.search.resolves(ES_RESULT);

        /**
         * An Elasticsearch call that answers when the test says.
         *
         * @returns {Promise<Object>} the answer
         */
        function slowEs() {
          return new Promise(resolve => answers.push(resolve));
        }

        const searches = [];

        for (let n = 0; n < 25; n++) {
          searches.push(routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, slowEs));
        }
        answers.forEach(resolve => resolve(ES_RESULT));
        await Promise.all(searches);
        await tick();

        sinon.assert.callCount(reader.search, 20);

        await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves(ES_RESULT));
        await tick();
        sinon.assert.callCount(reader.search, 21);
      });

      it('frees the shadow slot when Elasticsearch fails', async () => {
        turn({ read: { default: 'shadow' }, shadowSample: 1 });
        reader.search.resolves(ES_RESULT);

        for (let n = 0; n < 25; n++) {
          await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().rejects(new Error('es down')))
            .catch(() => {});
        }
        await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves(ES_RESULT));
        await tick();

        sinon.assert.calledOnce(reader.search);
      });

      it('skips Postgres outside the shadow sample', async () => {
        turn({ read: { default: 'shadow' }, shadowSample: 0 });

        await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves(ES_RESULT));
        sinon.assert.notCalled(reader.search);
      });

      it('never lets a shadow failure reach the caller', async () => {
        turn({ read: { default: 'shadow' }, shadowSample: 1 });
        reader.search.rejects(new Error('boom'));

        const result = await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves(ES_RESULT));

        await tick();
        expect(result).to.equal(ES_RESULT);
        expect(routing.summary()[0]).to.include({ errors: 1 });
        expect(routing.summary()[0].examples[0].error).to.equal('boom');
      });
    });

    describe('count and mget', () => {
      it('answer counts and documents from Postgres in pg mode', async () => {
        turn({ read: { default: 'pg' } });
        reader.count.resolves(7);
        reader.mget.resolves({ docs: [] });

        expect(await routing.count(routing.route('count', QUERY, { caller: 'x' }), QUERY, sinon.stub())).to.eql({ count: 7 });
        expect(await routing.mget(routing.route('mget', { index: 'authors', ids: ['a'] }, { caller: 'x' }), { index: 'authors', ids: ['a'] },
          sinon.stub())).to.eql({ docs: [] });
      });

      it('compare counts in shadow mode', async () => {
        turn({ read: { default: 'shadow' }, shadowSample: 1 });
        reader.count.resolves(7);

        expect(await routing.count(routing.route('count', QUERY, { caller: 'x' }), QUERY, sinon.stub().resolves({ count: 8 })))
          .to.eql({ count: 8 });
        await tick();
        expect(routing.summary()[0].examples[0]).to.include({ match: false, esTotal: 8, pgTotal: 7 });
      });
    });

    describe('reset', () => {
      it('clears the counters', async () => {
        turn({ read: { default: 'pg' } });
        reader.search.resolves({ hits: { total: 0, hits: [] } });
        await routing.search(routing.route('search', QUERY, { caller: 'x' }), QUERY, sinon.stub());
        routing.reset();

        expect(routing.summary()).to.eql([]);
      });
    });
  });
});
