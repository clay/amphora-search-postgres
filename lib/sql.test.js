'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

describe(dirname, () => {
  describe(filename, () => {
    it('quotes keys as literals', () => {
      expect(lib.text('d.doc', ['it\'s'])).to.equal('(d.doc->>\'it\'\'s\')');
      expect(lib.json('d.doc', ['feeds', 'most-popular'])).to.equal('search.es_values(d.doc, ARRAY[\'feeds\', \'most-popular\'])');
      expect(lib.text('d.doc', ['a', 'b'])).to.equal('(d.doc #>> ARRAY[\'a\', \'b\'])');
      expect(lib.keywords('d.doc', ['tags'])).to.equal('search.es_keywords(d.doc->\'tags\')');
      expect(lib.date('date')).to.equal('((d.norm->>\'date\')::bigint)');
    });

    it('reads numbers as Elasticsearch indexes them, through arrays of objects on longer paths', () => {
      expect(lib.numbers(['price'])).to.equal('search.es_numbers(d.doc->\'price\')');
      expect(lib.numbers(['offers', 'price'])).to.equal('search.es_numbers(search.es_values(d.doc, ARRAY[\'offers\', \'price\']))');
    });

    it('builds the full-text, exists and flag expressions on the document', () => {
      expect(lib.tsvector(['name'])).to.equal('to_tsvector(\'simple\', search.es_text(d.doc->\'name\'))');
      expect(lib.exists(['syndicatedUrl'])).to.equal('search.es_exists(d.doc->\'syndicatedUrl\')');
      expect(lib.trueKeys(['feeds'])).to.equal('search.es_true_keys(d.doc->\'feeds\')');
    });

    it('drops the row alias the way a table definition spells an expression', () => {
      expect(lib.unaliased('search.es_keywords(d.norm->\'feed.d.x\')')).to.equal('search.es_keywords(norm->\'feed.d.x\')');
      expect(lib.unaliased('((d.norm->>\'date\')::bigint)')).to.equal('((norm->>\'date\')::bigint)');
    });
  });
});
