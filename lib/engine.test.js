'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const fs = require('fs');
const path = require('path');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const fixtures = require('../test/fixtures/indices');

/**
 * A `pg`-shaped driver whose connections record their statements.
 *
 * @returns {Object} `{ Pool, Client, statements }`
 */
function fakeDriver() {
  const statements = [];
  const client = {
    query: sql => {
      statements.push(sql.replace(/\s+/g, ' ').trim());

      return Promise.resolve({ rows: /clock_timestamp/.test(sql) ? [{ now: '2026-11-29 12:00:00+00' }] : [] });
    },
    release: () => {}
  };

  /**
   * A pool handing out the recording client.
   */
  function Pool() {
    this.on = () => {};
    this.end = () => Promise.resolve();
    this.connect = () => Promise.resolve(client);
    this.query = client.query;
  }

  return { Pool, Client: Pool, statements };
}

describe(dirname, () => {
  describe(filename, () => {
    let engine;

    afterEach(() => engine && engine.end());

    it('stays off, and quiet, until a switch turns it on', async () => {
      engine = lib.create({ indices: fixtures.indices() });

      expect(engine.route('search', { index: 'articles', body: {} })).to.equal(null);
      expect((await engine.status()).needsTables).to.equal(false);
    });

    it('copies amphora-search\'s writes into Postgres once the write switch is on', async () => {
      const driver = fakeDriver();
      const elastic = { put: sinon.stub().resolves('ok'), update: sinon.stub(), batch: sinon.stub(), del: sinon.stub() };

      engine = lib.create({ indices: fixtures.indices(), pg: { driver }, settings: { write: true } });
      sinon.stub(engine.migrations, 'migrate').resolves({});
      engine.install(elastic);
      await engine.settings.refresh();

      expect(await elastic.put('articles', 'a', { site: 'news' })).to.equal('ok');
      expect(driver.statements[2]).to.include('INSERT INTO search.articles');
      expect(engine.writer.stats.put).to.equal(1);
    });

    it('compares on both backends with the installed service\'s client, skipping the count when told to', async () => {
      const hits = { total: 9, hits: [{ _id: 'a', _source: {} }] };
      const client = { search: sinon.stub().resolves({ hits }) };

      engine = lib.create({ indices: fixtures.indices(), prefix: 'branch' });
      engine.install({ getInstance: () => client, put() {}, update() {}, batch() {}, del() {} });
      sinon.stub(engine.reader, 'search').resolves({ hits: { total: null, hits: [{ _id: 'a', _source: {} }] } });

      const query = { index: 'articles', body: { query: { term: { site: 'news' } }, size: 1 } };
      const counted = await engine.compare({ query });
      const uncounted = await engine.compare({ query, total: false });

      expect(client.search.firstCall.args[0].index).to.equal('branch_articles');
      expect(engine.reader.search.firstCall.args[1]).to.eql({ total: true });
      expect(engine.reader.search.secondCall.args[1]).to.eql({ total: false });
      expect(counted.comparison.match).to.equal(false);
      expect(uncounted.comparison.match).to.equal(true);
      expect(uncounted.sql).to.include('FROM search.articles');
    });

    it('adds the plan Postgres ran a compared search with, when asked', async () => {
      const client = { search: sinon.stub().resolves({ hits: { total: 0, hits: [] } }) };

      engine = lib.create({ indices: fixtures.indices(), elasticsearch: () => client });
      sinon.stub(engine.reader, 'search').resolves({ hits: { total: 0, hits: [] } });
      sinon.stub(engine.reader, 'explain').resolves(['Seq Scan on articles']);

      const result = await engine.compare({ query: { index: 'articles', body: {} }, explain: true });

      expect(result.plan).to.eql(['Seq Scan on articles']);
      expect((await engine.compare({ query: { index: 'articles', body: {} } })).plan).to.equal(undefined);
    });

    it('reports a refusal in a comparison instead of throwing', async () => {
      engine = lib.create({ indices: fixtures.indices(), elasticsearch: () => ({ search: sinon.stub().resolves({ hits: { hits: [] } }) }) });

      const result = await engine.compare({ query: { index: 'articles', body: { aggs: {} } } });

      expect(result).to.include({ refused: true, reason: 'body key aggs' });
    });

    it('needs an Elasticsearch client for comparisons', async () => {
      engine = lib.create({ indices: fixtures.indices() });

      expect((await engine.compare({ query: { index: 'articles' } })).error).to.include('No Elasticsearch client');
    });

    it('backfills an index without a source from Elasticsearch', async () => {
      const es = { indices: { refresh: sinon.stub().resolves({ _shards: { total: 2, successful: 1, failed: 0 } }) }, search: sinon.stub().resolves({ hits: { hits: [] } }) };
      const driver = fakeDriver();

      engine = lib.create({ indices: fixtures.indices(), prefix: 'branch', pg: { driver }, elasticsearch: () => es });

      const job = await engine.backfill('authors');

      expect(job).to.include({ index: 'authors', source: 'elasticsearch', pages: 0 });
      expect(es.search.firstCall.args[0].index).to.equal('branch_authors');
    });

    describe('stored columns', () => {
      it('writes the migration each index\'s declarations need, as the example site saved it', () => {
        engine = lib.create({ indices: fixtures.indices() });

        expect(engine.columnsMigration('articles')).to.equal(fs.readFileSync(path.join(fixtures.MIGRATIONS, '001_article_columns.sql'), 'utf8'));
        expect(engine.columnsMigration('authors')).to.equal(fs.readFileSync(path.join(fixtures.MIGRATIONS, '002_author_columns.sql'), 'utf8'));
        expect(engine.columnsMigration('products')).to.equal('');
        expect(() => engine.columnsMigration('pages')).to.throw('Index pages is not copied');
      });

      it('matches every declaration against the site\'s migrations', () => {
        const indices = fixtures.indices();

        engine = lib.create({ indices, migrations: fixtures.MIGRATIONS });
        expect(engine.checkColumns()).to.eql([]);

        indices.articles.columns.push('wordCount');
        engine = lib.create({ indices, migrations: [fixtures.MIGRATIONS] });
        expect(engine.checkColumns()).to.eql(['search.articles.f_word_count: declared, but no migration adds it']);
      });
    });
  });
});
