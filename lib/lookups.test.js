'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const catalogModule = require('./catalog');
const translatorModule = require('./translator');
const fixtures = require('../test/fixtures/indices');

/**
 * A statement runner that answers by the SQL it is given.
 *
 * @param {Array[]} answers - `[pattern, rows]`, the first match wins
 * @returns {Function} the stub
 */
function runner(answers) {
  return sinon.spy(sql => {
    const found = answers.find(([pattern]) => pattern.test(sql));

    return Promise.resolve({ rows: found ? found[1] : [] });
  });
}

describe(dirname, () => {
  describe(filename, () => {
    const catalog = catalogModule.create({ indices: fixtures.indices() });
    const translator = translatorModule.create(catalog);
    const like = { index: 'articles', body: { query: { more_like_this: { fields: ['tags'], like: [{ _id: 'a1' }], min_term_freq: 1,
      min_doc_freq: 1 } }, size: 2 } };

    it('looks up a prefix\'s listed terms before translating, once per field and pattern', async () => {
      const run = runner([[/term LIKE/, [{ terms: ['comedy', 'cooking'], long: false }]]]);
      const lookups = lib.create({ catalog, translator, run });
      const query = { index: 'articles', body: { query: { bool: { should: [{ prefix: { tags: 'co' } }, { prefix: { tags: 'co' } }] } } } };
      const translation = await lookups.translateWithLookups(translator.translate, query, {});

      sinon.assert.calledOnce(run);
      expect(run.firstCall.args[1]).to.eql(['articles', 'tags', 'co%']);
      expect(translation.params[0]).to.eql(['comedy', 'cooking']);
    });

    it('refuses a prefix on a field that has held a term too long to list, whose listed terms may not be all it holds', async () => {
      const run = runner([[/term LIKE/, [{ terms: ['comedy'], long: true }]]]);
      const lookups = lib.create({ catalog, translator, run });
      const query = { index: 'articles', body: { query: { prefix: { tags: 'co' } } } };
      const error = await lookups.translateWithLookups(translator.translate, query, {}).catch(err => err);

      expect(error).to.include({ refused: true, reason: 'prefix on a field holding a term too long to list' });
      expect(run.firstCall.args[0]).to.include('EXISTS (SELECT 1 FROM search.long_terms WHERE index_name = $1 AND field = $2) AS long');
    });

    it('picks more_like_this terms rarest first, weighed by BM25 idf, leaving out the too rare and too common', async () => {
      const run = runner([
        [/FROM search.articles AS d WHERE d.id = ANY/, [{ terms: ['tv', 'comedy', 'one-off'] }]],
        [/FROM search.terms/, [{ term: 'tv', documents: 80 }, { term: 'comedy', documents: 3 }]],
        [/reltuples/, [{ n: 100 }]]
      ]);
      const lookups = lib.create({ catalog, translator, run });
      const translation = await lookups.translateWithLookups(translator.translate, like, {});
      const found = translation.lookups.similar.get(translation.moreLikeThis[0].key);

      expect(found.terms).to.eql(['comedy', 'tv']);
      expect(found.counts).to.eql([3, 80]);
      expect(found.weights).to.eql([Number(Math.log(1 + 97.5 / 3.5).toFixed(6)), Number(Math.log(1 + 20.5 / 80.5).toFixed(6))]);
      expect(found.minimum).to.equal(1);
      expect(translation.params[0]).to.eql(['comedy', 'tv']);
    });

    it('refuses more_like_this when a like document holds a term too long for its field\'s list to count', async () => {
      const run = runner([
        [/FROM search.articles AS d WHERE d.id = ANY/, [{ terms: ['tv', 'x'.repeat(2001)] }]],
        [/reltuples/, [{ n: 100 }]]
      ]);
      const lookups = lib.create({ catalog, translator, run });
      const error = await lookups.translateWithLookups(translator.translate, like, {}).catch(err => err);

      expect(error).to.include({ refused: true, reason: 'more_like_this term too long to list' });
    });

    it('keeps a first pass over documents sharing a rarer term when its page beats what common terms alone can score', async () => {
      const answers = [
        [/FROM search.articles AS d WHERE d.id = ANY/, [{ terms: ['tv', 'comedy'] }]],
        [/FROM search.terms/, [{ term: 'tv', documents: 9000 }, { term: 'comedy', documents: 3 }]],
        [/reltuples/, [{ n: 100000 }]],
        [/SELECT d.id/, [{ id: 'a2', _score: 9.1 }, { id: 'a3', _score: 9.1 }]]
      ];
      const run = runner(answers);
      const lookups = lib.create({ catalog, translator, run });
      const translation = await lookups.translateWithLookups(translator.translate, like, { total: false });
      const first = await lookups.searchSimilarFirst(like, translation, { total: false });

      expect(first.exact).to.equal(true);
      expect(first.translation.sql).to.include('AND d.f_tags && $2::text[]');
      expect(first.translation.params[1]).to.eql(['comedy']);
      expect(await lookups.searchSimilarFirst(like, translation, { total: true })).to.equal(null);

      answers[3][1] = [{ id: 'a2', _score: 0.2 }, { id: 'a3', _score: 0.1 }];
      expect((await lookups.searchSimilarFirst(like, translation, { total: false })).exact).to.equal(false);
    });

    it('ranks by more_like_this alone only for the whole query or a bool\'s only should clause, sorted by score', () => {
      const translation = { moreLikeThis: [{}], sorts: [{ kind: 'score', order: 'desc' }] };
      const mlt = { more_like_this: {} };

      expect(lib.rankedBySimilarAlone({ body: { query: mlt } }, translation)).to.equal(true);
      expect(lib.rankedBySimilarAlone({ body: { query: { bool: { should: [mlt], filter: [{ term: { site: 'news' } }] } } } }, translation))
        .to.equal(true);
      expect(lib.rankedBySimilarAlone({ body: { query: { bool: { should: [mlt], must: [{ term: { site: 'news' } }] } } } }, translation))
        .to.equal(false);
      expect(lib.rankedBySimilarAlone({ body: { query: mlt } }, { moreLikeThis: [{}], sorts: [{ kind: 'date' }] })).to.equal(false);
      expect(lib.rankedBySimilarAlone({ body: { query: mlt } }, { moreLikeThis: [{}], sorts: [{ kind: 'score', order: 'asc' }] }))
        .to.equal(false);
    });

    it('spells a multi_match term as the field holds it, else as the closest word one edit away, else the most similar', async () => {
      const run = runner([
        [/JOIN unnest/, [{ field: 'headline', word: 'screen' }]],
        [/word LIKE/, [{ word: 'spider' }]],
        [/OPERATOR\(search.%\)/, [{ word: 'crossposted' }, { word: 'crossroads' }]]
      ]);
      const lookups = lib.create({ catalog, translator, run, inTransaction: work => work({ query: run }) });
      const query = { index: 'articles', body: { query: { multi_match: { query: 'screen spidr crosspsted', fields: ['headline'],
        fuzziness: 'AUTO', max_expansions: 1 } } } };
      const translation = await lookups.translateWithLookups(translator.translate, query, {});
      const spelled = [...translation.lookups.spelled.values()];

      expect(spelled).to.eql(['screen', 'spider', 'crossposted']);
      expect(translation.params[0]).to.equal('\'screen\' | \'spider\' | \'crossposted\'');

      const oneEdit = run.args.find(([text]) => /word LIKE/.test(text));

      expect(oneEdit[0]).to.include('WHERE index_name = \'articles\' AND field = \'headline\' AND (word = ANY($1::text[]) OR word LIKE $2::text');
      expect(oneEdit[1][0]).to.include('spdr');
      expect(oneEdit[1]).to.include('spid_r');
      expect(run.lastCall.args[0]).to.include('WHERE index_name = \'articles\' AND field = \'headline\' AND word OPERATOR(search.%) $1::text');
      expect(run.lastCall.args[1]).to.eql(['crosspsted']);
      expect(run.getCall(run.callCount - 2).args[0]).to.equal(`SET LOCAL pg_trgm.similarity_threshold = ${lib.similarityFloor('crosspsted', 2).toFixed(3)}`);
    });

    it('sets the trigram floor any word within the allowed edits reaches, between 0.15 and 0.5', () => {
      expect(lib.similarityFloor('acnefree', 2)).to.be.closeTo(3 / 17, 1e-9);
      expect(lib.similarityFloor('Cinematrix', 2)).to.be.closeTo(5 / 19, 1e-9);
      expect(lib.similarityFloor('abcdef', 2)).to.equal(0.15);
      expect(lib.similarityFloor('the blue lake episode recaps', 2)).to.equal(0.5);
    });

    it('refuses to count terms on the spot on a large table', async () => {
      const products = catalogModule.create({ indices: { products: fixtures.indices().products } });
      const run = runner([[/WHERE d.id = ANY/, [{ terms: ['kitchen'] }]], [/reltuples/, [{ n: 90000 }]]]);
      const lookups = lib.create({ catalog: products, translator: translatorModule.create(products), run });
      const query = { index: 'products', body: { query: { more_like_this: { fields: ['tags'], like: [{ _id: 'x' }], min_term_freq: 1 } } } };
      const error = await lookups.translateWithLookups(translatorModule.create(products).translate, query, {}).catch(err => err);

      expect(error.reason).to.equal('more_like_this would count terms on a large table');
    });
  });
});
