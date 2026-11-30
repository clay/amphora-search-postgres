'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const fs = require('fs');
const os = require('os');
const path = require('path');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');

/**
 * A client that holds the lock (or not) and remembers applied versions per namespace.
 *
 * @param {Object} [options] - `{ locked, applied: { 'search.package_migrations': rows, 'search.schema_migrations': rows } }`
 * @returns {Object} the client
 */
function fakeClient({ locked = true, applied = {} } = {}) {
  const client = {
    statements: [],
    query: sinon.spy((sql, params) => {
      const read = /SELECT version, checksum FROM (search\.\w+)/.exec(sql);
      const insert = /INSERT INTO (search\.\w+)/.exec(sql);

      client.statements.push(params ? [sql, params] : sql);

      if (/pg_try_advisory_lock/.test(sql)) {
        return Promise.resolve({ rows: [{ locked }] });
      }
      if (read) {
        return Promise.resolve({ rows: applied[read[1]] || [] });
      }
      if (insert) {
        applied[insert[1]] = (applied[insert[1]] || []).concat({ version: params[0], checksum: params[2] });
      }

      return Promise.resolve({ rows: [] });
    }),
    end: sinon.spy(() => Promise.resolve())
  };

  return client;
}

/**
 * A folder of site migrations.
 *
 * @param {Object} files - file name -> SQL
 * @returns {string} the folder
 */
function siteDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-migrations-'));

  Object.keys(files).forEach(name => fs.writeFileSync(path.join(dir, name), files[name]));

  return dir;
}

describe(dirname, () => {
  describe(filename, () => {
    const catalog = catalogModule.create({ indices: { articles: {}, 'top-stories': {} } });
    const site = siteDir({
      '001_columns.sql': 'ALTER TABLE search.articles ADD COLUMN x text',
      '002_index.sql': '-- no-transaction\nCREATE INDEX CONCURRENTLY a ON search.articles (x);\nSELECT 2;',
      'notes.md': 'ignored'
    });
    let runner;

    beforeEach(() => {
      runner = lib.create({ pool: {}, catalog, dirs: [site], log: sinon.stub() });
    });

    describe('list', () => {
      it('reads the package\'s migrations in order with checksums', () => {
        const migrations = lib.list([lib.PACKAGE_DIR]);

        expect(migrations.map(migration => migration.name)).to.eql(['functions', 'index_tables', 'paths_and_numbers', 'text_positions', 'mapping_limits', 'deletions',
          'gin_pending_lists', 'term_lists', 'word_lists', 'flags', 'has_value', 'flat_values', 'doubles',
          'integer_bounds', 'signed_zero', 'long_terms', 'flag_arrays']);
        expect(migrations.map(migration => migration.version)).to.eql([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
        expect(migrations.every(migration => /^[0-9a-f]{64}$/.test(migration.checksum))).to.equal(true);
        expect(migrations.every(migration => migration.transaction)).to.equal(true);
      });

      it('reads the site\'s, marks no-transaction files, and refuses two files with one version', () => {
        expect(runner.list().site.map(migration => [migration.version, migration.transaction])).to.eql([[1, true], [2, false]]);
        expect(() => lib.list([site, siteDir({ '002_other.sql': 'SELECT 1' })])).to.throw('Two migrations have version 2');
      });

      it('splits a no-transaction file into statements without comments', () => {
        expect(lib.statements('-- no-transaction\nCREATE INDEX a ON t (x);\n\nSELECT 2;\n')).to.eql(['CREATE INDEX a ON t (x)', 'SELECT 2']);
      });
    });

    describe('migrate', () => {
      it('applies the package\'s migrations, then makes every index\'s table, then applies the site\'s, all under the lock', async () => {
        const client = fakeClient();
        const result = await runner.migrate({ connect: async () => client, lockWaitMs: 100 });
        const sql = client.statements.map(statement => Array.isArray(statement) ? statement[0] : statement);
        const tables = client.statements.filter(statement => Array.isArray(statement) && /create_index_table/.test(statement[0]));

        expect(result).to.eql({ applied: { package: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17], site: [1, 2] },
          current: { package: 17, site: 2 } });
        expect(tables.map(statement => statement[1])).to.eql([['articles'], ['top_stories']]);
        expect(sql.indexOf(tables[0][0])).to.be.above(sql.findIndex(text => /INSERT INTO search.package_migrations/.test(text)));
        expect(sql).to.include.members(['BEGIN', 'COMMIT', 'CREATE INDEX CONCURRENTLY a ON search.articles (x)', 'SELECT 2']);
        expect(sql.filter(text => /pg_advisory_unlock/.test(text))).to.have.length(1);
        sinon.assert.calledOnce(client.end);
      });

      it('records the two namespaces apart and applies nothing the second time', async () => {
        const applied = {};

        await runner.migrate({ connect: async () => fakeClient({ applied }), lockWaitMs: 100 });

        const again = await runner.migrate({ connect: async () => fakeClient({ applied }), lockWaitMs: 100 });

        expect(Object.keys(applied)).to.eql(['search.package_migrations', 'search.schema_migrations']);
        expect(again.applied).to.eql({ package: [], site: [] });
      });

      it('refuses when an applied migration has changed', async () => {
        const client = fakeClient({ applied: { 'search.schema_migrations': [{ version: 1, checksum: 'other' }] } });
        const error = await runner.migrate({ connect: async () => client, lockWaitMs: 100 }).catch(err => err);

        expect(error.message).to.equal('Migration 1 (columns) changed after it was applied');
        sinon.assert.calledOnce(client.end);
      });

      it('rolls a failed transactional migration back', async () => {
        const client = fakeClient();
        const query = client.query;

        client.query = sinon.spy((sql, params) => /ADD COLUMN x/.test(sql) ? Promise.reject(new Error('syntax')) : query(sql, params));

        const error = await runner.migrate({ connect: async () => client, lockWaitMs: 100 }).catch(err => err);

        expect(error.message).to.equal('syntax');
        expect(client.query.args.map(args => args[0])).to.include('ROLLBACK');
      });

      it('gives up when another process holds the lock', async () => {
        const error = await runner.migrate({ connect: async () => fakeClient({ locked: false }), lockWaitMs: 10 }).catch(err => err);

        expect(error.message).to.include('Could not take the search migration lock');
      });
    });

    describe('ensureSchema', () => {
      it('migrates once per process and remembers a failure for a while', async () => {
        const stub = sinon.stub(runner, 'migrate');

        stub.onFirstCall().rejects(new Error('no permission'));
        stub.resolves({ applied: {} });

        expect((await runner.ensureSchema().catch(err => err)).message).to.equal('no permission');
        expect((await runner.ensureSchema().catch(err => err)).message).to.equal('no permission');
        sinon.assert.calledOnce(stub);

        runner.reset();
        await runner.ensureSchema();
        await runner.ensureSchema();
        sinon.assert.calledTwice(stub);
      });
    });

    describe('isMissingSchema', () => {
      it('recognizes missing schema, table and function errors, and migrates again after one', async () => {
        const stub = sinon.stub(runner, 'migrate').resolves({ applied: {} });

        await runner.ensureSchema();
        expect(runner.isMissingSchema({ code: '42P01' })).to.equal(true);
        expect(runner.isMissingSchema({ code: '23505' })).to.equal(false);
        await runner.ensureSchema();
        sinon.assert.calledTwice(stub);
      });
    });
  });
});
