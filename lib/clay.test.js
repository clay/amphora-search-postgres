'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

describe(dirname, () => {
  describe(filename, () => {
    describe('pageRefs', () => {
      it('lists component refs from every area', () => {
        expect(lib.pageRefs({
          main: ['a.com/_components/article/instances/1@published'],
          splashHeader: 'a.com/_components/lede-video/instances/2@published',
          layout: 'a.com/_layouts/one/instances/x'
        })).to.eql(['a.com/_components/article/instances/1@published', 'a.com/_components/lede-video/instances/2@published']);
        expect(lib.pageRefs(undefined)).to.eql([]);
      });
    });

    describe('publishedPages', () => {
      it('pages through published drafts in a window and pairs them with their @published rows', async () => {
        const client = { query: sinon.stub() };

        client.query.onFirstCall().resolves({ rows: [{ id: 'a.com/_pages/1', publish_time: '2026-11-25T10:00:00Z' }] });
        client.query.onSecondCall().resolves({ rows: [{ id: 'a.com/_pages/1@published', data: { main: [] } }] });

        expect(await lib.publishedPages(client, { after: '', since: '2026-11-01', until: '2026-12-01' })).to.eql([
          { draftId: 'a.com/_pages/1', id: 'a.com/_pages/1@published', data: { main: [] }, publishTime: '2026-11-25T10:00:00Z' }
        ]);
        expect(client.query.firstCall.args[0]).to.include('p.meta->>\'publishTime\' >= $2');
        expect(client.query.firstCall.args[0]).to.include('p.meta->>\'publishTime\' < $3');
        expect(client.query.firstCall.args[1]).to.eql(['', '2026-11-01', '2026-12-01', 200]);
      });

      it('without a window, walks drafts in id order and keeps the published ones until it has a batch', async () => {
        const client = { query: sinon.stub() };

        client.query.onCall(0).resolves({ rows: [
          { id: 'a.com/_pages/1', published: true, publish_time: 't1' },
          { id: 'a.com/_pages/2', published: false, publish_time: null }
        ] });
        client.query.onCall(1).resolves({ rows: [
          { id: 'a.com/_pages/3', published: true, publish_time: 't3' },
          { id: 'a.com/_pages/4', published: true, publish_time: 't4' }
        ] });
        client.query.onCall(2).resolves({ rows: [{ id: 'a.com/_pages/1@published', data: {} }, { id: 'a.com/_pages/3@published', data: {} }] });

        const pages = await lib.publishedPages(client, { after: '', limit: 2 });

        expect(pages.map(page => page.draftId)).to.eql(['a.com/_pages/1', 'a.com/_pages/3']);
        expect(client.query.firstCall.args[0]).to.match(/WHERE p\.id > \$1 AND p\.id NOT LIKE '%@%'\s+ORDER BY p\.id LIMIT \$2/);
        expect(client.query.secondCall.args[1]).to.eql(['a.com/_pages/2', 2]);
      });

      it('starts from the first draft when the cursor is null, as backfills and repairs pass it', async () => {
        const client = { query: sinon.stub().resolves({ rows: [] }) };

        await lib.publishedPages(client, { after: null, since: '2026-11-01' });
        await lib.publishedPages(client, { after: null });
        await lib.publishedPages(client);

        expect(client.query.args.map(args => args[1][0])).to.eql(['', '', '']);
      });

      it('without a window, stops at the last draft', async () => {
        const client = { query: sinon.stub() };

        client.query.onCall(0).resolves({ rows: [{ id: 'a.com/_pages/9', published: false, publish_time: null }] });

        expect(await lib.publishedPages(client, { after: 'a.com/_pages/8', limit: 2 })).to.eql([]);
        sinon.assert.calledOnce(client.query);
      });
    });

    describe('componentRows', () => {
      it('reads a component\'s table, refusing names that are not a component', async () => {
        const client = { query: sinon.stub().resolves({ rows: [{ id: 'x', data: {} }] }) };

        expect(await lib.componentRows(client, 'article', ['x'])).to.eql([{ id: 'x', data: {} }]);
        expect(client.query.firstCall.args[0]).to.include('FROM components."article"');
        expect(await lib.componentRows(client, 'article"; DROP', ['x'])).to.eql([]);
        sinon.assert.calledOnce(client.query);
      });
    });

    describe('unpublishedSweep', () => {
      it('finds stored documents whose page is no longer published', async () => {
        const client = { query: sinon.stub().resolves({ rows: [{ id: 'a.com/_pages/1' }] }) };
        const sweep = lib.unpublishedSweep('pageUri');
        const gone = await sweep.gone({ client, rows: [
          { id: 'one', doc: { pageUri: 'a.com/_pages/1@published' } },
          { id: 'two', doc: { pageUri: 'a.com/_pages/2@published' } },
          { id: 'orphan', doc: {} }
        ] });

        expect(sweep.sweepFields).to.eql(['pageUri']);
        expect(gone).to.eql(['two']);
        expect(client.query.firstCall.args[1]).to.eql([['a.com/_pages/1', 'a.com/_pages/2']]);
      });
    });
  });
});
