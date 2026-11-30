'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const fixtures = require('../test/fixtures/indices');

/**
 * A pg client that records statements and answers SELECT ... FOR UPDATE with `stored`.
 *
 * @param {Object} [stored] - the stored doc, or nothing
 * @param {number} [rowCount] - the rows each statement says it changed
 * @returns {Object} the client
 */
function fakeClient(stored, rowCount = 1) {
  const client = {
    statements: [],
    query: sinon.spy((sql, params) => {
      client.statements.push([sql.replace(/\s+/g, ' ').trim(), params]);

      return Promise.resolve({ rows: /FOR UPDATE/.test(sql) && stored ? [{ doc: stored }] : [], rowCount });
    }),
    release: sinon.spy()
  };

  return client;
}

describe(dirname, () => {
  describe(filename, () => {
    const catalog = catalogModule.create({ indices: fixtures.indices(), prefix: 'branch' });
    let client;
    let migrations;
    let writer;

    beforeEach(() => {
      client = fakeClient();
      migrations = { ensureSchema: sinon.stub().resolves(), isMissingSchema: sinon.stub().returns(false) };
      writer = lib.create({ catalog, pool: { writePool: () => ({ connect: () => Promise.resolve(client) }) }, migrations, log: sinon.stub() });
    });

    describe('deepMerge', () => {
      it('merges objects recursively and replaces arrays and scalars, as an update does', () => {
        expect(lib.deepMerge({ a: { b: 1, c: 2 }, l: [1, 2], s: 'x' }, { a: { c: 3, d: 4 }, l: [3], s: null }))
          .to.eql({ a: { b: 1, c: 3, d: 4 }, l: [3], s: null });
      });
    });

    describe('opsFromBulk', () => {
      it('reads index, create, update and delete lines', () => {
        expect(lib.opsFromBulk([
          { index: { _index: 'authors', _id: 'a' } }, { name: 'A' },
          { update: { _index: 'authors', _id: 'b' } }, { doc: { name: 'B' }, doc_as_upsert: true },
          { delete: { _index: 'authors', _id: 'c' } },
          { create: { _index: 'authors', _id: 'd' } }, { name: 'D' }
        ])).to.eql([
          { action: 'put', index: 'authors', id: 'a', doc: { name: 'A' } },
          { action: 'update', index: 'authors', id: 'b', doc: { name: 'B' }, upsert: true },
          { action: 'delete', index: 'authors', id: 'c' },
          { action: 'put', index: 'authors', id: 'd', doc: { name: 'D' } }
        ]);
      });
    });

    describe('put', () => {
      it('upserts the document with its norm in a transaction, under the prefixed index name too', async () => {
        expect(await writer.put('branch_articles', 'a', { date: '2026-01-01', site: 'x' })).to.equal(true);

        expect(client.statements.map(([sql]) => sql.split(' ')[0])).to.eql(['BEGIN', 'SELECT', 'INSERT', 'COMMIT']);
        expect(client.statements[1]).to.eql(['SELECT pg_advisory_xact_lock(hashtextextended(k, 0)) FROM unnest($1::text[]) AS k',
          [['search.articles a']]]);
        expect(client.statements[2][0]).to.include('INSERT INTO search.articles');
        expect(client.statements[2][1]).to.eql(['a', '{"date":"2026-01-01","site":"x"}', `{"date":${Date.parse('2026-01-01')}}`]);
        sinon.assert.calledOnce(client.release);
        expect(writer.stats.put).to.equal(1);
      });

      it('counts documents whose single date field holds several dates, and says so once per field', async () => {
        const log = sinon.stub();

        writer = lib.create({ catalog, pool: { writePool: () => ({ connect: () => Promise.resolve(client) }) }, migrations, log });
        await writer.put('articles', 'a', { date: ['2020-01-01', '2026-01-01'] });
        await writer.put('articles', 'b', { date: ['2021-01-01', '2022-01-01'], eventDates: ['2020-01-01', '2026-01-01'] });

        expect(writer.stats.severalDates).to.equal(2);
        sinon.assert.calledOnce(log);
        expect(log.firstCall.args[1]).to.include('index=articles field=date holds several dates');
      });

      it('skips indices the site does not copy without connecting', async () => {
        expect(await writer.put('pages', 'a', {})).to.equal(false);

        expect(client.statements).to.eql([]);
        expect(writer.stats.skipped).to.equal(1);
      });
    });

    describe('update', () => {
      it('merges into the stored document', async () => {
        client = fakeClient({ feeds: { rss: true }, x: 1 });

        await writer.update('articles', 'a', { feeds: { newsfeed: true } }, false);

        expect(JSON.parse(client.statements[3][1][1])).to.eql({ feeds: { rss: true, newsfeed: true }, x: 1 });
        expect(client.statements[2][0]).to.equal('SELECT doc FROM search.articles WHERE id = $1 FOR UPDATE');
      });

      it('creates a missing document only when upserting', async () => {
        await writer.update('articles', 'a', { x: 1 }, false);
        expect(client.statements.some(([sql]) => sql.startsWith('INSERT'))).to.equal(false);

        await writer.update('articles', 'a', { x: 1 }, true);
        expect(client.statements.some(([sql]) => sql.startsWith('INSERT'))).to.equal(true);
      });
    });

    describe('deletes and maintenance writes', () => {
      it('remembers a delete for a day, so a backfill that read the document earlier cannot bring it back', async () => {
        await writer.del('articles', 'a');

        expect(client.statements.map(([sql]) => sql.split(' ').slice(0, 3).join(' '))).to.eql(['BEGIN',
          'SELECT pg_advisory_xact_lock(hashtextextended(k, 0))', 'DELETE FROM search.articles', 'INSERT INTO search.deletions',
          'DELETE FROM search.deletions', 'COMMIT']);
        expect(client.statements[1][1]).to.eql([['search.articles a']]);
        expect(client.statements[3][0]).to.include('VALUES ($1, $2, clock_timestamp())');
        expect(client.statements[3][1]).to.eql(['search.articles', 'a']);
      });

      it('writes a backfill\'s document only over a copy older than its read, and never over a delete since', async () => {
        expect(await writer.putFromSource('articles', 'a', { site: 'news' }, 'T')).to.equal('written');

        const [sql, params] = client.statements[2];

        expect(client.statements[1][1]).to.eql([['search.articles a']]);

        expect(sql).to.include('INSERT INTO search.articles AS t (id, doc, norm, written_at) SELECT $1::text, $2::jsonb, $3::jsonb, clock_timestamp()');
        expect(sql).to.include('WHERE NOT EXISTS (SELECT 1 FROM search.deletions AS g WHERE g.table_name = $5::text AND g.id = $1::text');
        expect(sql).to.include('WHERE t.written_at < $4::timestamptz');
        expect(params.slice(3)).to.eql(['T', 'search.articles']);
      });

      it('says when a newer copy or delete stayed, for writes and for a repair\'s deletes', async () => {
        client = fakeClient(null, 0);

        expect(await writer.putFromSource('articles', 'a', {}, 'T')).to.equal('newer');
        expect(await writer.deleteFromSource('articles', 'a', 'T')).to.equal('newer');
        expect(client.statements.map(([sql]) => sql).filter(sql => sql.includes('search.deletions (table_name'))).to.eql([]);
        expect(writer.stats).to.include({ newer: 2, put: 0, delete: 0 });
      });
    });

    describe('write order', () => {
      it('applies a batch in document order, keeping each document\'s own operations in theirs', async () => {
        await writer.bulk([
          { index: { _index: 'articles', _id: 'b' } }, { x: 1 },
          { delete: { _index: 'articles', _id: 'a' } },
          { index: { _index: 'articles', _id: 'b' } }, { x: 2 },
          { index: { _index: 'articles', _id: 'a' } }, { x: 3 }
        ]);

        const writes = client.statements.filter(([sql]) => /^(INSERT INTO search.articles|DELETE FROM search.articles)/.test(sql));

        expect(writes.map(([sql, params]) => `${sql.split(' ')[0]} ${params[0]} ${params[1] || ''}`.trim())).to.eql([
          'DELETE a', 'INSERT a {"x":3}', 'INSERT b {"x":1}', 'INSERT b {"x":2}'
        ]);
        expect(client.statements[1][1]).to.eql([['search.articles a', 'search.articles b']]);
      });
    });

    describe('bulk', () => {
      it('applies a bulk body in one transaction, skipping indices the site does not copy', async () => {
        await writer.bulk([{ index: { _index: 'authors', _id: 'a' } }, { name: 'A' }, { delete: { _index: 'pages', _id: 'b' } }]);

        expect(client.statements.map(([sql]) => sql.split(' ')[0])).to.eql(['BEGIN', 'SELECT', 'INSERT', 'COMMIT']);
        expect(writer.stats).to.include({ put: 1, skipped: 1 });
      });
    });

    describe('apply', () => {
      it('never rejects; it logs and counts a failure, and says the write was not stored', async () => {
        client.query = sinon.stub().callsFake(sql => sql === 'BEGIN' ? Promise.resolve() : Promise.reject(new Error('disk full')));

        expect(await writer.del('articles', 'a')).to.equal(false);
        expect(writer.stats.failed).to.equal(1);
        sinon.assert.calledOnce(client.release);
      });

      it('re-creates a missing schema once and retries', async () => {
        const missing = Object.assign(new Error('relation does not exist'), { code: '42P01' });
        let calls = 0;

        migrations.isMissingSchema = sinon.stub().returns(true);
        client.query = sinon.stub().callsFake(sql => {
          calls++;

          return sql.startsWith('DELETE') && calls < 4 ? Promise.reject(missing) : Promise.resolve({ rows: [] });
        });

        expect(await writer.del('articles', 'a')).to.equal(true);
        sinon.assert.calledTwice(migrations.ensureSchema);
        expect(writer.stats).to.include({ delete: 1, failed: 0 });
      });

      it('runs a transaction Postgres aborts for a deadlock again, counting only what the committed one wrote', async () => {
        const deadlock = Object.assign(new Error('deadlock detected'), { code: '40P01' });
        const log = sinon.stub();
        let inserts = 0;

        writer = lib.create({ catalog, pool: { writePool: () => ({ connect: () => Promise.resolve(client) }) }, migrations, log });
        // The first attempt's second write deadlocks, as two bulks listing the same new terms in other orders can.
        client.query = sinon.stub().callsFake(sql => sql.startsWith('INSERT') && ++inserts === 2
          ? Promise.reject(deadlock) : Promise.resolve({ rows: [], rowCount: 1 }));

        expect(await writer.bulk([{ index: { _index: 'articles', _id: 'a' } }, { date: ['2020-01-01', '2026-01-01'] },
          { index: { _index: 'articles', _id: 'b' } }, { x: 2 }])).to.equal(true);
        expect(client.query.args.map(([sql]) => sql.split(' ')[0])).to.eql(['BEGIN', 'SELECT', 'INSERT', 'INSERT', 'ROLLBACK',
          'BEGIN', 'SELECT', 'INSERT', 'INSERT', 'COMMIT']);
        expect(writer.stats).to.include({ put: 2, severalDates: 1, failed: 0 });
        expect(log.args.map(args => args[1])).to.include('[SEARCH][READ_MODEL][WRITE_RETRY] index=articles id=a ops=2 code=40P01');
        sinon.assert.calledTwice(client.release);
      });

      it('gives up on a transaction aborted for a conflict three times, counting it as failed', async () => {
        const conflict = Object.assign(new Error('could not serialize access'), { code: '40001' });

        client.query = sinon.stub().callsFake(sql => sql.startsWith('INSERT') ? Promise.reject(conflict) : Promise.resolve({ rows: [] }));

        expect(await writer.put('articles', 'a', { x: 1 })).to.equal(false);
        expect(client.query.args.filter(([sql]) => sql === 'BEGIN')).to.have.length(3);
        expect(writer.stats).to.include({ put: 0, failed: 1 });
      });
    });
  });
});
