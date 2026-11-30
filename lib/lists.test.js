'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const fixtures = require('../test/fixtures/indices');

describe(dirname, () => {
  describe(filename, () => {
    const catalog = catalogModule.create({ indices: fixtures.indices() });

    describe('definition', () => {
      it('lists each write\'s terms once per statement, whichever path writes', () => {
        const definition = lib.definition(catalog.entry('articles'));

        expect(definition).to.include('CREATE OR REPLACE FUNCTION search.list_articles() RETURNS trigger');
        expect(definition).to.include('SELECT DISTINCT \'articles\', l.field, l.term FROM written AS d, '
          + 'LATERAL (SELECT \'tags\' AS field, t AS term FROM unnest(search.es_keywords(d.doc->\'tags\')) AS t) AS l');
        expect(definition).to.include('CREATE OR REPLACE TRIGGER articles_lists_insert AFTER INSERT ON search.articles');
        expect(definition).to.include('REFERENCING NEW TABLE AS written FOR EACH STATEMENT');
        expect(definition).to.include('ORDER BY l.field, l.term\n  ON CONFLICT DO NOTHING');
        expect(lib.definition(catalog.entry('products'))).to.equal('');
      });

      it('lists a text field\'s words without compound forms, and a keyword field\'s values, normalized when it is', () => {
        const definition = lib.definition(catalog.entry('articles'));

        expect(definition).to.include('INSERT INTO search.words (index_name, field, word)');
        expect(definition).to.include('SELECT \'headline\' AS field, w AS word FROM unnest(tsvector_to_array(search.es_tsvector(d.doc->\'headline\'))) '
          + 'AS w WHERE w !~ \'[-./@:_]\'');
        expect(definition).to.include('SELECT \'authors.normalized\' AS field, w AS word FROM unnest(search.es_keywords(d.norm->\'authors.normalized\'))'
          + ' AS w WHERE w <> \'\' AND octet_length(w) <= 2000');
      });

      it('leaves out a term or word no B-tree holds whole, noting the field instead of failing the write', () => {
        const definition = lib.definition(catalog.entry('articles'));

        expect(definition).to.include('WHERE octet_length(l.term) <= 2000');
        expect(definition).to.include('INSERT INTO search.long_terms (index_name, field)\n  SELECT DISTINCT \'articles\', l.field FROM written AS d');
        expect(definition).to.include('WHERE octet_length(l.term) > 2000');
        expect(definition).to.include('w !~ \'[-./@:_]\' AND octet_length(w) <= 2000');
      });
    });

    describe('sync', () => {
      it('defines the triggers and fills a newly listed field, then does nothing while the lists stay the same', async () => {
        const client = { query: sinon.stub().resolves({ rows: [] }) };
        const log = sinon.stub();

        await lib.sync(client, catalog, log);

        const statements = client.query.args.map(args => args[0]);

        expect(statements[1]).to.equal('CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA search');
        expect(statements[2]).to.include('pg_trgm is installed in another schema');
        expect(statements[3]).to.include('CREATE OR REPLACE FUNCTION search.list_articles()');
        expect(statements[4]).to.include('INSERT INTO search.terms (index_name, field, term, documents)');
        expect(statements[4]).to.include('WHERE octet_length(x.term) <= 2000');
        expect(client.query.args[4][1]).to.eql(['articles', 'tags']);
        expect(statements[5]).to.include('INSERT INTO search.long_terms (index_name, field)');
        expect(statements[6]).to.include('CREATE INDEX IF NOT EXISTS words_articles_headline_trgm_idx ON search.words USING gin '
          + '(word search.gin_trgm_ops)');
        expect(statements[6]).to.include('WHERE index_name = \'articles\' AND field = \'headline\'');
        expect(statements[7]).to.include('INSERT INTO search.words (index_name, field, word)');
        expect(statements[10]).to.include('words_articles_authors_normalized_trgm_idx');
        expect(statements[12]).to.include('INSERT INTO search.lists');
        expect(log.firstCall.args[1]).to.equal('[SEARCH][READ_MODEL][LISTS] index=articles terms=tags words=headline,tags,authors.normalized '
          + 'filled=tags,headline,tags,authors.normalized');

        const stored = { index_name: 'articles', terms: ['tags'], words: ['headline', 'tags', 'authors.normalized'],
          definition: lib.definition(catalog.entry('articles')) };
        const again = { query: sinon.stub().resolves({ rows: [stored] }) };

        await lib.sync(again, catalog, log);
        expect(again.query.args.map(args => args[0].split(' ')[0])).to.eql(['SELECT', 'CREATE', 'DO']);
      });

      it('drops the triggers of an index that lists nothing now', async () => {
        const client = { query: sinon.stub().resolves({ rows: [{ index_name: 'products', terms: ['tags'], words: [], definition: 'old' }] }) };

        await lib.sync(client, catalogModule.create({ indices: { products: fixtures.indices().products } }), sinon.stub());

        expect(client.query.secondCall.args[0]).to.include('DROP TRIGGER IF EXISTS products_lists_insert ON search.products');
      });
    });

    describe('refreshCounts', () => {
      it('recounts every listed field\'s terms, touching only counts that changed', async () => {
        const client = { query: sinon.stub().resolves({ rowCount: 3 }) };

        expect(await lib.refreshCounts(client, catalog)).to.equal(3);
        expect(client.query.firstCall.args[0]).to.include('UPDATE search.terms AS t SET documents = f.n');
        expect(client.query.firstCall.args[1]).to.eql(['articles', 'tags']);
      });
    });
  });
});
