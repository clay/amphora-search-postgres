'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');

/**
 * A source that hands out pages in order.
 *
 * @param {Object[]} pages - `{ items, next, read }` answers
 * @returns {Object} the source, with `documents` a stub
 */
function pagedSource(pages) {
  const documents = sinon.stub();

  pages.forEach((page, at) => documents.onCall(at).resolves(page));

  return { documents };
}

describe(dirname, () => {
  describe(filename, () => {
    const READ_AT = '2026-11-29 12:00:00.123456+00';
    // A refresh's answer with one replica unassigned, which counts in total but answers no search.
    const REFRESHED = { _shards: { total: 2, successful: 1, failed: 0 } };
    let client;
    let writer;
    let log;

    beforeEach(() => {
      client = { query: sinon.stub().resolves({ rows: [{ now: READ_AT }] }) };
      writer = { putFromSource: sinon.stub().resolves('written') };
      log = sinon.stub();
    });

    /**
     * A backfill runner for one index with this source.
     *
     * @param {Object} source - the index's source
     * @returns {Object} the runner
     */
    function runner(source) {
      return lib.create({ catalog: catalogModule.create({ indices: { articles: { source } } }), writer, log });
    }

    it('writes each page\'s documents and follows the cursor until the source says it is done', async () => {
      const source = pagedSource([
        { items: [{ id: 'a', doc: { x: 1 } }, { id: 'b', error: 'no url' }], next: 'p1', read: 3 },
        { items: [{ id: 'c', doc: { x: 2 } }, { id: 'd', skipped: true }], next: null }
      ]);
      const job = await runner(source).run({ index: 'articles', client, since: '2026-11-01' });

      expect(job).to.include({ index: 'articles', read: 5, written: 2, failed: 1, skipped: 1, cursor: null });
      expect(job.errors).to.eql(['b: no url']);
      sinon.assert.calledWith(source.documents, { client, after: null, since: '2026-11-01', until: undefined });
      sinon.assert.calledWith(source.documents.secondCall, { client, after: 'p1', since: '2026-11-01', until: undefined });
      sinon.assert.calledWith(writer.putFromSource, 'articles', 'c', { x: 2 }, READ_AT);
      expect(client.query.firstCall.args[0]).to.equal('SELECT clock_timestamp()::text AS now');
    });

    it('stops after the limit, keeping the cursor to resume from', async () => {
      const source = pagedSource([
        { items: [{ id: 'a', doc: {} }], next: 'p1' },
        { items: [{ id: 'b', doc: {} }], next: 'p2' }
      ]);
      const job = await runner(source).run({ index: 'articles', client, limit: 1 });

      expect(job).to.include({ read: 1, written: 1, cursor: 'p1' });
      sinon.assert.calledOnce(source.documents);
    });

    it('stops when the source hands back the cursor it was given', async () => {
      const source = pagedSource([{ items: [], next: 'p1' }, { items: [], next: 'p1' }]);
      const job = await runner(source).run({ index: 'articles', client });

      expect(job.cursor).to.equal(null);
      sinon.assert.calledTwice(source.documents);
      expect(log.firstCall.args[1]).to.include('source returned the cursor it was given');
    });

    it('leaves a document a live write or delete reached after its page was read, counting it newer', async () => {
      writer.putFromSource.onSecondCall().resolves('newer');

      const job = await runner(pagedSource([{ items: [{ id: 'a', doc: {} }, { id: 'b', doc: {} }], next: null }]))
        .run({ index: 'articles', client });

      expect(job).to.include({ written: 1, newer: 1, failed: 0 });
    });

    it('counts a document Postgres did not store as failed, not written', async () => {
      writer.putFromSource.onSecondCall().resolves('failed');

      const job = await runner(pagedSource([{ items: [{ id: 'a', doc: {} }, { id: 'b', doc: {} }], next: null }]))
        .run({ index: 'articles', client });

      expect(job).to.include({ written: 1, failed: 1 });
      expect(job.errors).to.eql(['b: Postgres did not store it; the log has the error']);
    });

    it('copies an index from Elasticsearch page by page in id order, then removes what no write reached', async () => {
      const es = { indices: { refresh: sinon.stub().resolves(REFRESHED) }, search: sinon.stub() };

      es.search.onFirstCall().resolves({ hits: { hits: [{ _id: 'a', _source: { x: 1 }, sort: ['a'] }, { _id: 'b', sort: ['b'] }] } });
      es.search.onSecondCall().resolves({ hits: { hits: [] } });
      writer.putAllFromSource = sinon.stub().resolves({ written: 1, newer: 1, failed: 0 });
      writer.removeUnwrittenSince = sinon.stub().resolves(4);

      const job = await runner(null).fromElasticsearch({ client, es, index: 'articles', esIndex: 'branch_articles' });

      expect(job).to.include({ source: 'elasticsearch', pages: 1, read: 2, written: 1, newer: 1, failed: 0, removed: 4, lastId: 'b' });
      expect(es.search.firstCall.args[0]).to.eql({ index: 'branch_articles', body: { size: 1000, sort: [{ _id: 'asc' }] } });
      sinon.assert.calledWith(writer.putAllFromSource, 'articles', [{ id: 'a', doc: { x: 1 } }, { id: 'b', doc: {} }], READ_AT);
      sinon.assert.calledWith(writer.removeUnwrittenSince, 'articles', READ_AT);
    });

    it('notes the time, then refreshes Elasticsearch, and copies every page over rows written before that time', async () => {
      const es = { indices: { refresh: sinon.stub().resolves(REFRESHED) }, search: sinon.stub() };

      es.search.onFirstCall().resolves({ hits: { hits: Array.from({ length: 1000 }, (value, at) => ({ _id: `a${at}`, sort: [`a${at}`] })) } });
      es.search.onSecondCall().resolves({ hits: { hits: [{ _id: 'b', sort: ['b'] }] } });
      writer.putAllFromSource = sinon.stub().resolves({ written: 1, newer: 0, failed: 0 });
      writer.removeUnwrittenSince = sinon.stub().resolves(0);

      await runner(null).fromElasticsearch({ client, es, index: 'articles', esIndex: 'branch_articles' });

      // One time for the whole copy, taken before the refresh: a write Elasticsearch acknowledged since may be missing
      // from a page, so its live copy must stay.
      sinon.assert.calledOnce(client.query);
      sinon.assert.callOrder(client.query, es.indices.refresh, es.search);
      sinon.assert.calledWith(es.indices.refresh, { index: 'branch_articles' });
      expect(writer.putAllFromSource.args.map(args => args[2])).to.eql([READ_AT, READ_AT]);
    });

    it('copies and removes nothing when a shard copy failed to refresh, or the answer gives no shard counts', async () => {
      writer.removeUnwrittenSince = sinon.stub();

      for (const [answer, reason] of [[{ _shards: { total: 4, successful: 3, failed: 1 } }, '1 of 4 shard copies failed'],
        [{}, 'its answer gives no shard counts']]) {
        const es = { indices: { refresh: sinon.stub().resolves(answer) }, search: sinon.stub() };
        const job = await runner(null).fromElasticsearch({ client, es, index: 'articles', esIndex: 'articles' });

        expect(job).to.include({ failed: 1, removed: 0, pages: 0 });
        expect(job.errors).to.eql([`start: Elasticsearch refreshed the index only partly (${reason}); stopped without copying anything`]);
        sinon.assert.notCalled(es.search);
      }
      sinon.assert.notCalled(writer.removeUnwrittenSince);
    });

    it('copies and removes nothing when Elasticsearch does not refresh the index', async () => {
      const es = { indices: { refresh: sinon.stub().rejects(new Error('forbidden')) }, search: sinon.stub() };

      writer.removeUnwrittenSince = sinon.stub();

      const job = await runner(null).fromElasticsearch({ client, es, index: 'articles', esIndex: 'articles' });

      expect(job).to.include({ failed: 1, removed: 0, pages: 0 });
      expect(job.errors).to.eql(['start: Elasticsearch did not refresh the index (forbidden); stopped without copying anything']);
      sinon.assert.notCalled(es.search);
      sinon.assert.notCalled(writer.removeUnwrittenSince);
    });

    it('stops without removing anything when Elasticsearch answers a page only partly', async () => {
      const responses = [
        { timed_out: true, hits: { hits: [] } },
        { _shards: { total: 5, successful: 4, skipped: 0, failed: 1 }, hits: { hits: [] } },
        { _shards: { total: 5, successful: 3, skipped: 1, failed: 0 }, hits: { hits: [] } }
      ];

      writer.removeUnwrittenSince = sinon.stub();

      for (const response of responses) {
        const es = { indices: { refresh: sinon.stub().resolves(REFRESHED) }, search: sinon.stub().resolves(response) };
        const job = await runner(null).fromElasticsearch({ client, es, index: 'articles', esIndex: 'articles' });

        expect(job).to.include({ failed: 1, removed: 0 });
        expect(job.errors[0]).to.include('start: Elasticsearch answered this page only partly');
      }
      sinon.assert.notCalled(writer.removeUnwrittenSince);
    });

    it('removes nothing when a page from Elasticsearch failed to store', async () => {
      const es = { indices: { refresh: sinon.stub().resolves(REFRESHED) }, search: sinon.stub().resolves({ hits: { hits: [{ _id: 'a', sort: ['a'] }] } }) };

      writer.putAllFromSource = sinon.stub().resolves({ written: 0, newer: 0, failed: 1 });
      writer.removeUnwrittenSince = sinon.stub();

      const job = await runner(null).fromElasticsearch({ client, es, index: 'articles', esIndex: 'articles' });

      expect(job).to.include({ failed: 1, removed: 0 });
      expect(job.errors).to.eql(['a: a page of 1 ending here was not stored; the log has the error']);
      sinon.assert.notCalled(writer.removeUnwrittenSince);
    });

    it('refuses an index without a source', async () => {
      const error = await runner(null).run({ index: 'articles', client }).catch(err => err);

      expect(error).to.include({ status: 400, message: 'Index articles has no document source to fill it from' });
    });
  });
});
