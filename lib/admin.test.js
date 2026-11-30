'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const { Readable } = require('stream');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const engineModule = require('./engine');
const fixtures = require('../test/fixtures/indices');

/**
 * A request, as a body parser leaves it.
 *
 * @param {string} url - path and query string
 * @param {Object} [options] - `{ method, body }`
 * @returns {Object} the request
 */
function request(url, { method = 'POST', body = {} } = {}) {
  return { method, url, body };
}

/**
 * A response that records its status and JSON body.
 *
 * @returns {Object} the response
 */
function response() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    setHeader: (name, value) => {
      res.headers[name] = value;
    },
    end: text => {
      res.body = JSON.parse(text);
    }
  };

  return res;
}

describe(dirname, () => {
  describe(filename, () => {
    let switches;
    let source;
    let engine;
    let allow;
    let routes;

    /**
     * Calls the routes.
     *
     * @param {Object} req - the request
     * @param {Function} [next] - the next middleware
     * @returns {Promise<Object>} the response
     */
    async function call(req, next) {
      const res = response();

      await routes(req, res, next);

      return res;
    }

    beforeEach(() => {
      switches = {};
      source = { documents: sinon.stub().resolves({ items: [], next: null }) };

      const indices = fixtures.indices();

      indices.articles.source = source;
      engine = engineModule.create({ indices, settings: () => switches, log: sinon.stub() });
      allow = sinon.stub().returns(true);
      routes = engine.adminRouter({ allow });
    });

    it('needs allow, which decides who may call the routes', () => {
      expect(() => lib.create(engine, {})).to.throw('need allow(req, action)');
    });

    it('passes on anything that is not a POST to one of its routes', async () => {
      const next = sinon.spy();

      await call(request('/_search-read/status', { method: 'GET' }), next);
      await call(request('/_search-read/nope'), next);
      await call(request('/elsewhere'), next);
      sinon.assert.calledThrice(next);
      expect((await call(request('/_search-read/nope'))).statusCode).to.equal(404);
      sinon.assert.notCalled(allow);
    });

    it('asks allow with the action, answering 403, or the status allow gives', async () => {
      allow.returns(false);
      expect((await call(request('/_search-read/status'))).statusCode).to.equal(403);
      sinon.assert.calledWith(allow, sinon.match.object, 'status');

      allow.resolves(404);
      expect(await call(request('/_search-read/status'))).to.include({ statusCode: 404 });
    });

    it('answers the status as JSON', async () => {
      const res = await call(request('/_search-read/status'));

      expect(res.statusCode).to.equal(200);
      expect(res.headers['Content-Type']).to.include('application/json');
      expect(res.body).to.include({ needsTables: false, postgresConfigured: false, censusShapes: 0 });
    });

    it('refuses table work while no switch needs the tables', async () => {
      const res = await call(request('/_search-read/migrate'));

      expect(res.statusCode).to.equal(409);
      expect(res.body.error).to.include('No switch needs the search tables');
    });

    it('starts a backfill from the index\'s source once a switch needs the tables', async () => {
      const backfill = sinon.stub(engine, 'backfill').resolves({ written: 0 });

      sinon.stub(engine, 'ensureSchema').resolves();
      switches = { write: true };
      await engine.settings.refresh();

      const res = await call(request('/_search-read/backfill?index=articles&since=2026-11-01&limit=50'));

      expect(res.body).to.include({ kind: 'backfill', state: 'running' });
      expect(res.body.params).to.eql({ index: 'articles', source: 'source', since: '2026-11-01', limit: 50 });
      sinon.assert.calledWith(backfill, 'articles', sinon.match({ source: 'source', since: '2026-11-01', limit: 50 }));
      expect((await call(request('/_search-read/backfill?index=authors'))).body.params).to.include({ source: 'elasticsearch' });
      expect((await call(request('/_search-read/backfill?index=articles&source=pages'))).body.error).to.include('source is elasticsearch or source');
      expect((await call(request('/_search-read/backfill?index=pages'))).body.error).to.include('Name a copied index');
    });

    it('offers the override route only when the site passes one', async () => {
      const next = sinon.spy();
      const override = sinon.stub().resolves({ until: 1 });

      await call(request('/_search-read/override', { body: { settings: { census: 1 } } }), next);
      sinon.assert.calledOnce(next);

      routes = engine.adminRouter({ allow, override });
      switches = { census: 1 };

      const res = await call(request('/_search-read/override', { body: { settings: { census: 1 }, hours: 2 } }));

      sinon.assert.calledWith(override, { census: 1 }, 2 * 36e5);
      expect(res.body.override).to.eql({ until: 1 });
      expect(res.body.settings.census).to.equal(1);
      sinon.assert.calledWith(allow, sinon.match.object, 'override');

      await call(request('/_search-read/override', { body: {} }));
      sinon.assert.calledWith(override, null, 4 * 36e5);
    });

    it('reads a JSON body from the request when no body parser ran', async () => {
      const compare = sinon.stub(engine, 'compare').resolves({ comparison: { match: true } });
      const req = Object.assign(Readable.from([Buffer.from('{"requests": [{"query": {"index": "articles"}}]}')]),
        { method: 'POST', url: '/_search-read/compare-batch' });

      switches = { read: { default: 'shadow' } };

      const res = await call(req);

      expect(res.body).to.include({ total: 1, matched: 1, refused: 0, errors: 0 });
      sinon.assert.calledWith(compare, { query: { index: 'articles' } });

      const bad = Object.assign(Readable.from([Buffer.from('{nope')]), { method: 'POST', url: '/_search-read/compare' });

      expect(await call(bad)).to.include({ statusCode: 400 });
    });

    it('answers an error with its status and reason', async () => {
      sinon.stub(engine, 'status').rejects(Object.assign(new Error('refused'), { status: 422, reason: 'query type nested' }));

      const res = await call(request('/_search-read/status'));

      expect(res.statusCode).to.equal(422);
      expect(res.body).to.eql({ error: 'refused', reason: 'query type nested' });
    });

    it('mounts at another base path', async () => {
      routes = engine.adminRouter({ allow, basePath: '/admin/search' });

      expect((await call(request('/admin/search/census'))).body).to.eql({ shapes: [] });
    });
  });
});
