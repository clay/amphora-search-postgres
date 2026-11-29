'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const settingsModule = require('./settings');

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
