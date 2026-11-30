'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

describe(dirname, () => {
  describe(filename, () => {
    describe('normalize', () => {
      it('reads anything unexpected as off', () => {
        expect(lib.normalize(null)).to.equal(lib.OFF);
        expect(lib.normalize('on')).to.equal(lib.OFF);
        expect(lib.normalize([])).to.equal(lib.OFF);
      });

      it('keeps valid routes, clamps shares and timeouts, and leaves keys it does not know to the site', () => {
        const settings = lib.normalize({
          census: 2,
          write: 'yes',
          read: { default: 'nope', indices: { authors: 'shadow', x: 'bad' }, callers: { 'article-list': 'pg' } },
          shadowSample: -1,
          readTimeoutMs: 99999,
          compareIgnoreFields: ['byline', 7],
          siteOnly: true
        });

        expect(settings).to.eql({
          census: 1,
          write: false,
          reconcile: false,
          read: { default: 'es', indices: { authors: 'shadow' }, callers: { 'article-list': 'pg' } },
          shadowSample: 0,
          readTimeoutMs: 10000,
          compareIgnoreFields: ['byline']
        });
        expect(Object.isFrozen(settings.read.callers)).to.equal(true);
      });

      it('samples five percent of shadow reads unless told otherwise, and takes the site\'s default read timeout', () => {
        expect(lib.normalize({ read: { default: 'shadow' } }).shadowSample).to.equal(0.05);
        expect(lib.normalize({ write: true }, { readTimeoutMs: 2500 }).readTimeoutMs).to.equal(2500);
        expect(lib.normalize(null, { readTimeoutMs: 2500 })).to.include({ readTimeoutMs: 2500, write: false });
      });
    });

    describe('create', () => {
      it('is off until the first read lands, then serves the snapshot', async () => {
        const settings = lib.create({ source: () => ({ write: true }) });

        expect(settings.current()).to.equal(lib.OFF);
        await settings.refresh();
        expect(settings.current().write).to.equal(true);
      });

      it('reads a function, a promise or a fixed value', async () => {
        expect((await lib.create({ source: async () => ({ census: 0.5 }) }).get()).census).to.equal(0.5);
        expect((await lib.create({ source: { reconcile: true } }).get()).reconcile).to.equal(true);
        expect(await lib.create().get()).to.equal(lib.OFF);
      });

      it('fails closed when the source throws or rejects, and logs it', async () => {
        const log = sinon.stub();

        expect(await lib.create({ source: () => {
          throw new Error('flags down');
        }, log }).load()).to.equal(lib.OFF);
        expect(await lib.create({ source: () => Promise.reject(new Error('redis down')), log }).load()).to.equal(lib.OFF);
        sinon.assert.calledTwice(log);
        expect(log.firstCall.args[2]).to.eql({ error: 'flags down' });
      });

      it('shares one read between concurrent callers and reads again once stale', async () => {
        const source = sinon.stub().resolves({ write: true });
        const settings = lib.create({ source, refreshMs: 1000 });

        await Promise.all([settings.get(), settings.get(), settings.refresh()]);
        sinon.assert.calledOnce(source);
        await settings.get();
        sinon.assert.calledOnce(source);

        settings.setSnapshot(settings.current(), Date.now() - 5000);
        await settings.get();
        sinon.assert.calledTwice(source);
      });
    });

    describe('needsTables and needsRouting', () => {
      it('need tables only for writes, repairs or a non-es route', () => {
        expect(lib.needsTables(lib.OFF)).to.equal(false);
        expect(lib.needsTables(lib.normalize({ census: 1 }))).to.equal(false);
        expect(lib.needsTables(lib.normalize({ read: { indices: { authors: 'shadow' } } }))).to.equal(true);
        expect(lib.needsTables(lib.normalize({ write: true }))).to.equal(true);
        expect(lib.needsTables(lib.normalize({ reconcile: true }))).to.equal(true);
      });

      it('route queries only when something reads the route', () => {
        expect(lib.needsRouting(lib.OFF)).to.equal(false);
        expect(lib.needsRouting(lib.normalize({ write: true }))).to.equal(false);
        expect(lib.needsRouting(lib.normalize({ census: 0.01 }))).to.equal(true);
        expect(lib.needsRouting(lib.normalize({ read: { callers: { x: 'es' } } }))).to.equal(true);
      });
    });
  });
});
