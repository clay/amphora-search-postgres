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
        expect(lib.definition(catalog.entry('products'))).to.equal('');
      });
    });

    describe('sync', () => {
      it('defines the triggers and fills a newly listed field, then does nothing while the lists stay the same', async () => {
        const client = { query: sinon.stub().resolves({ rows: [] }) };
        const log = sinon.stub();

        await lib.sync(client, catalog, log);

        const statements = client.query.args.map(args => args[0]);

        expect(statements[1]).to.include('CREATE OR REPLACE FUNCTION search.list_articles()');
        expect(statements[2]).to.include('INSERT INTO search.terms (index_name, field, term, documents)');
        expect(client.query.args[2][1]).to.eql(['articles', 'tags']);
        expect(statements[3]).to.include('INSERT INTO search.lists');
        expect(log.firstCall.args[1]).to.equal('[SEARCH][READ_MODEL][LISTS] index=articles terms=tags filled=tags');

        const stored = { index_name: 'articles', terms: ['tags'], definition: lib.definition(catalog.entry('articles')) };
        const again = { query: sinon.stub().resolves({ rows: [stored] }) };

        await lib.sync(again, catalog, log);
        sinon.assert.calledOnce(again.query);
      });

      it('drops the triggers of an index that lists nothing now', async () => {
        const client = { query: sinon.stub().resolves({ rows: [{ index_name: 'products', terms: ['tags'], definition: 'old' }] }) };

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
