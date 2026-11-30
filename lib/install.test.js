'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const settingsModule = require('./settings');
const catalogModule = require('./catalog');
const fixtures = require('../test/fixtures/indices');

describe(dirname, () => {
  describe(filename, () => {
    let elastic;
    let original;
    let settings;
    let writer;

    beforeEach(() => {
      original = {
        put: sinon.stub().returns(Promise.resolve('put')),
        update: sinon.stub().returns(Promise.resolve('update')),
        batch: sinon.stub().returns(Promise.resolve('batch')),
        del: sinon.stub().returns(Promise.resolve('del'))
      };
      elastic = Object.assign({}, original);
      settings = settingsModule.create();
      writer = { put: sinon.stub().resolves(), update: sinon.stub().resolves(), bulk: sinon.stub().resolves(), del: sinon.stub().resolves() };
      lib.install(elastic, { settings, writer });
    });

    it('returns the original promise untouched while the write switch is off', () => {
      const result = elastic.put('articles', 'a', { x: 1 });

      expect(result).to.equal(original.put.firstCall.returnValue);
      sinon.assert.notCalled(writer.put);
    });

    it('copies each write after Elasticsearch answers when the switch is on', async () => {
      settings.setSnapshot(settingsModule.normalize({ write: true }));

      expect(await elastic.put('articles', 'a', { x: 1 })).to.equal('put');
      expect(await elastic.update('articles', 'a', { y: 1 }, true, true)).to.equal('update');
      expect(await elastic.batch([{ index: { _index: 'authors', _id: 'b' } }, {}])).to.equal('batch');
      expect(await elastic.del('articles', 'a')).to.equal('del');

      sinon.assert.calledWith(writer.put, 'articles', 'a', { x: 1 });
      sinon.assert.calledWith(writer.update, 'articles', 'a', { y: 1 }, true);
      sinon.assert.calledOnce(writer.bulk);
      sinon.assert.calledWith(writer.del, 'articles', 'a');
    });

    it('copies one document\'s writes in the order they were called, whichever answer comes back first', async () => {
      let answerFirst;

      settings.setSnapshot(settingsModule.normalize({ write: true }));
      original.put.onFirstCall().returns(new Promise(resolve => {
        answerFirst = resolve;
      }));

      const first = elastic.put('articles', 'a', { v: 1 });
      const second = elastic.put('articles', 'a', { v: 2 });
      const bulk = elastic.batch([{ index: { _index: 'articles', _id: 'a' } }, { v: 3 }]);

      // Another document's copy doesn't wait.
      await elastic.put('articles', 'b', { v: 4 });
      expect(writer.put.args.map(args => args[2])).to.eql([{ v: 4 }]);
      sinon.assert.notCalled(writer.bulk);

      answerFirst('first');
      expect(await bulk).to.equal('batch');
      expect(await first).to.equal('first');
      expect(await second).to.equal('put');
      expect(writer.put.args.map(args => args[2])).to.eql([{ v: 4 }, { v: 1 }, { v: 2 }]);
      sinon.assert.callOrder(writer.put.withArgs('articles', 'a', { v: 2 }), writer.bulk);
    });

    it('orders writes to one document under an alias and its index alike', async () => {
      const catalog = catalogModule.create({ indices: fixtures.indices(), prefix: 'branch' });
      const aliased = { put: sinon.stub(), update: sinon.stub(), batch: sinon.stub(), del: sinon.stub().resolves('del') };
      let answerFirst;

      settings.setSnapshot(settingsModule.normalize({ write: true }));
      aliased.put.returns(new Promise(resolve => {
        answerFirst = resolve;
      }));
      lib.install(aliased, { settings, writer, catalog });

      const put = aliased.put('branch_articles', 'a', { v: 1 });
      const del = aliased.del('branch_articles_v1', 'a');

      await new Promise(resolve => setImmediate(resolve));
      sinon.assert.notCalled(writer.del);
      answerFirst('put');
      await Promise.all([put, del]);
      sinon.assert.callOrder(writer.put, writer.del);
    });

    it('still copies when Elasticsearch fails, then passes its error on', async () => {
      settings.setSnapshot(settingsModule.normalize({ write: true }));
      original.put.returns(Promise.reject(new Error('429')));

      const error = await elastic.put('articles', 'a', { x: 1 }).catch(err => err);

      expect(error.message).to.equal('429');
      sinon.assert.calledOnce(writer.put);
    });

    it('copies a snapshot, not the caller object it may change later', async () => {
      settings.setSnapshot(settingsModule.normalize({ write: true }));

      const doc = { x: 1 };
      const pending = elastic.put('articles', 'a', doc);

      doc.x = 2;
      await pending;
      expect(writer.put.firstCall.args[2]).to.eql({ x: 1 });
    });

    it('skips an update with no document, as Elasticsearch writes nothing then', async () => {
      settings.setSnapshot(settingsModule.normalize({ write: true }));

      await elastic.update('articles', 'a');
      sinon.assert.notCalled(writer.update);
    });

    it('installs once', () => {
      const wrapped = elastic.put;

      lib.install(elastic, { settings, writer });
      expect(elastic.put).to.equal(wrapped);
      lib.uninstall(elastic);
      expect(elastic.put).to.equal(original.put);
    });
  });
});
