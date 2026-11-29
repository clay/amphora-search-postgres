'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const fixtures = require('../test/fixtures/indices');

/**
 * An Elasticsearch client with fixed answers.
 *
 * @param {Object} answers - `{ count, hits, docs }`
 * @returns {Object} the client
 */
function fakeEs({ count = 0, hits = [], docs = [] } = {}) {
  return {
    count: sinon.stub().resolves({ count }),
    search: sinon.stub().resolves({ hits: { hits } }),
    mget: sinon.stub().resolves({ docs })
  };
}

describe(dirname, () => {
  describe(filename, () => {
    const catalog = catalogModule.create({ indices: fixtures.indices(), prefix: 'branch' });

    describe('report', () => {
      it('counts both sides and sorts samples into same, differ and missing', async () => {
        const es = fakeEs({
          count: 3,
          hits: [{ _id: 'a', _source: { x: 1 } }, { _id: 'b', _source: { x: 1 } }, { _id: 'c', _source: { x: 1 } }],
          docs: [{ _id: 'a', found: true }, { _id: 'b', found: true }, { _id: 'z', found: false }]
        });
        const client = { query: sinon.stub() };

        client.query.withArgs(sinon.match(/count/)).resolves({ rows: [{ total: '3' }] });
        client.query.withArgs(sinon.match(/LIMIT/)).resolves({ rows: [{ id: 'a' }, { id: 'b' }, { id: 'z' }] });
        client.query.withArgs(sinon.match(/ANY/)).resolves({ rows: [{ id: 'a', doc: { x: 1 } }, { id: 'b', doc: { x: 2 } }] });

        const result = await lib.report({ catalog, index: 'articles', es, client, sample: 3, ignoreFields: ['x'] });

        expect(result).to.include({ esCount: 3, pgCount: 3, sampled: 3, same: 1, differ: 1, sameIgnoringFields: 1,
          missingInPgCount: 1, missingInEsCount: 1, identicalShare: 33.33 });
        expect(result.fieldDiffs).to.eql({ x: 1 });
        expect(result.missingInPg).to.eql(['c']);
        expect(result.missingInEs).to.eql(['z']);
        expect(result.examples[0]).to.eql({ id: 'b', fields: ['x'], es: [{ x: 1 }], pg: [{ x: 2 }] });
        sinon.assert.calledWith(es.count, { index: 'branch_articles' });
        expect(es.search.firstCall.args[0].body.sort).to.eql([{ date: { order: 'desc' } }]);
      });

      it('takes the newest sample by the stored date column where the index declares one', async () => {
        const client = { query: sinon.stub().resolves({ rows: [{ total: '0' }] }) };

        await lib.report({ catalog, index: 'articles', es: fakeEs(), client, sample: 5 });
        await lib.report({ catalog, index: 'products', es: fakeEs(), client, sample: 5 });

        const samples = client.query.getCalls().map(call => call.args[0]).filter(sql => /LIMIT/.test(sql));

        expect(samples[0]).to.include('ORDER BY d.f_date DESC NULLS LAST, d.id');
        expect(samples[1]).to.include('ORDER BY ((d.norm->>\'date\')::bigint) DESC NULLS LAST, d.id');
      });

      it('refuses an index the site does not copy', async () => {
        const error = await lib.report({ catalog, index: 'pages', es: fakeEs(), client: {} }).catch(err => err);

        expect(error.message).to.equal('Index pages is not copied');
      });
    });
  });
});
