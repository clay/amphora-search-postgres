'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const settingsModule = require('./settings');

/**
 * A client for one run: the lock answer, stored documents, and the table's rows for the sweep.
 *
 * @param {Object} state - `{ locked, stored, rows }`
 * @returns {Object} the client
 */
function fakeClient({ locked = true, stored = [], rows = [] }) {
  let swept = false;

  return {
    query: sinon.spy(sql => {
      if (/clock_timestamp/.test(sql)) {
        return Promise.resolve({ rows: [{ now: 'T' }] });
      }
      if (/pg_try_advisory_lock/.test(sql)) {
        return Promise.resolve({ rows: [{ locked }] });
      }
      if (/SELECT id, doc FROM search.articles WHERE id = ANY/.test(sql)) {
        return Promise.resolve({ rows: stored });
      }
      if (/WHERE id > \$1 ORDER BY id/.test(sql)) {
        const answer = swept ? [] : rows;

        swept = true;

        return Promise.resolve({ rows: answer });
      }

      return Promise.resolve({ rows: [] });
    }),
    end: sinon.spy(() => Promise.resolve())
  };
}

describe(dirname, () => {
  describe(filename, () => {
    let writer;
    let source;
    let repair;

    beforeEach(() => {
      writer = { putFromSource: sinon.stub().resolves('written'), deleteFromSource: sinon.stub().resolves('deleted') };
      source = { documents: sinon.stub().resolves({ items: [], next: null }) };
      repair = lib.create({
        catalog: catalogModule.create({ indices: { articles: { source }, authors: {} } }),
        settings: settingsModule.create(),
        pool: { configured: () => true },
        writer,
        migrations: { ensureSchema: sinon.stub().resolves() },
        log: sinon.stub()
      });
    });

    afterEach(() => repair.stop());

    it('does nothing when another process holds the lock', async () => {
      const result = await repair.runOnce({ connect: async () => fakeClient({ locked: false }) });

      expect(result).to.eql({ skipped: 'another process is repairing' });
      sinon.assert.notCalled(source.documents);
    });

    it('adds missing documents and rewrites ones that differ, leaving equal ones alone', async () => {
      source.documents.onFirstCall().resolves({ items: [
        { id: 'new', doc: { x: 1 } },
        { id: 'changed', doc: { x: 2 } },
        { id: 'same', doc: { x: 3, publishTime: '2026-11-25T10:00:30Z' } },
        { id: 'broken', error: 'no canonicalUrl' },
        { id: 'left-out', skipped: true }
      ], next: 'p1' });

      const client = fakeClient({ stored: [{ id: 'changed', doc: { x: 1 } }, { id: 'same', doc: { x: 3, publishTime: '2026-11-25T10:00:00Z' } }] });
      const result = await repair.runOnce({ connect: async () => client, lookbackHours: 2 });

      expect(result).to.include({ checked: 3, added: 1, rewritten: 1, failed: 1, termCounts: 0 });
      expect(result.examples).to.eql(['added articles new', 'rewrote articles changed']);
      sinon.assert.calledWith(writer.putFromSource, 'articles', 'new', { x: 1 }, 'T');
      sinon.assert.calledWith(writer.putFromSource, 'articles', 'changed', { x: 2 }, 'T');
      sinon.assert.calledTwice(source.documents);
      expect(Date.parse(source.documents.firstCall.args[0].since)).to.be.closeTo(Date.now() - 2 * 36e5, 1000);
      sinon.assert.calledOnce(client.end);
      expect(repair.lastRun()).to.equal(result);
    });

    it('deletes the documents the source says are gone, reading only the fields it asks for', async () => {
      source.gone = sinon.stub().callsFake(({ rows }) => Promise.resolve(rows.filter(row => row.doc.pageUri.endsWith('2')).map(row => row.id)));
      source.sweepFields = ['pageUri'];

      const client = fakeClient({ rows: [{ id: 'a', doc: { pageUri: 'x/_pages/1' } }, { id: 'b', doc: { pageUri: 'x/_pages/2' } }] });
      const result = await repair.runOnce({ connect: async () => client });
      const sweep = client.query.args.map(args => args[0]).find(sql => /WHERE id > \$1/.test(sql));

      expect(result).to.include({ deleted: 1, swept: 2 });
      expect(sweep).to.include('jsonb_build_object(\'pageUri\', doc->\'pageUri\') AS doc');
      sinon.assert.calledWith(writer.deleteFromSource, 'articles', 'b', 'T');
    });

    it('leaves documents a live write reached after the repair read them, counting them newer', async () => {
      writer.putFromSource.resolves('newer');
      writer.deleteFromSource.resolves('newer');
      source.documents.resolves({ items: [{ id: 'new', doc: { x: 1 } }], next: null });
      source.gone = sinon.stub().resolves(['old']);

      const result = await repair.runOnce({ connect: async () => fakeClient({ rows: [{ id: 'old', doc: {} }] }) });

      expect(result).to.include({ added: 0, deleted: 0, newer: 2, failed: 0 });
    });

    it('counts writes Postgres did not store as failed', async () => {
      writer.putFromSource.resolves('failed');
      writer.deleteFromSource.resolves('failed');
      source.documents.resolves({ items: [{ id: 'new', doc: { x: 1 } }], next: null });
      source.gone = sinon.stub().resolves(['old']);

      const result = await repair.runOnce({ connect: async () => fakeClient({ rows: [{ id: 'old', doc: {} }] }) });

      expect(result).to.include({ added: 0, deleted: 0, failed: 2 });
      expect(result.examples).to.eql([]);
    });

    it('reads whole documents when the source names no fields', () => {
      expect(lib.sweepColumns()).to.equal('id, doc');
      expect(lib.sweepColumns(['it\'s'])).to.equal('id, jsonb_build_object(\'it\'\'s\', doc->\'it\'\'s\') AS doc');
    });

    it('runs on a timer only while the reconcile switch is on', () => {
      const clock = sinon.useFakeTimers();

      try {
        repair.start();
        repair.start();
        expect(clock.countTimers()).to.equal(1);
        repair.stop();
        expect(clock.countTimers()).to.equal(0);
      } finally {
        clock.restore();
      }
    });
  });
});
