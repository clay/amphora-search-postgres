'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

describe(dirname, () => {
  describe(filename, () => {
    it('keeps a name Postgres keeps whole, and ends a longer one in its hash so two that begin alike stay apart', () => {
      const long = `${'x'.repeat(60)}_one_idx`;
      const other = `${'x'.repeat(60)}_two_idx`;

      expect(lib.identifier('articles_f_tags_idx')).to.equal('articles_f_tags_idx');
      expect(lib.identifier('x'.repeat(63))).to.equal('x'.repeat(63));
      expect(lib.identifier(long)).to.have.length(63).and.match(/^x{54}_[0-9a-f]{8}$/);
      expect(lib.identifier(long)).to.equal(lib.identifier(long)).and.not.equal(lib.identifier(other));
    });

    it('quotes keys as literals', () => {
      expect(lib.text('d.doc', ['it\'s'])).to.equal('(d.doc->>\'it\'\'s\')');
      expect(lib.json('d.doc', ['feeds', 'most-popular'])).to.equal('search.es_values(d.doc, ARRAY[\'feeds\', \'most-popular\'])');
      expect(lib.text('d.doc', ['a', 'b'])).to.equal('(d.doc #>> ARRAY[\'a\', \'b\'])');
      expect(lib.keywords('d.doc', ['tags'])).to.equal('search.es_keywords(d.doc->\'tags\')');
      expect(lib.date('date')).to.equal('((d.norm->>\'date\')::bigint)');
    });

    it('reads numbers as Elasticsearch indexes them, through arrays of objects on longer paths', () => {
      expect(lib.numbers(['price'], 'double')).to.equal('search.es_doubles(d.doc->\'price\')');
      expect(lib.numbers(['wordCount'], 'integer')).to.equal('search.es_integers(d.doc->\'wordCount\', \'integer\')');
      expect(lib.numbers(['offers', 'price'], 'double')).to.equal('search.es_doubles(search.es_values(d.doc, ARRAY[\'offers\', \'price\']))');
      // Leaving out a value Java reads as infinite, as search.es_doubles does.
      expect(lib.exactNumbers(['price'])).to.equal('ARRAY(SELECT n FROM unnest(search.es_numbers(d.doc->\'price\')) AS n WHERE abs(n) < 2::numeric ^ 1024 - 2::numeric ^ 970)');
    });

    it('compares an integer type as numeric, exactly, and a double as float8, as the doubles Elasticsearch keeps', () => {
      expect(['long', 'integer', 'short', 'byte', 'double'].map(lib.numberType)).to.eql(['numeric', 'numeric', 'numeric', 'numeric', 'float8']);
    });

    it('builds the full-text, exists and flag expressions on the document', () => {
      expect(lib.tsvector(['name'])).to.equal('search.es_tsvector(d.doc->\'name\')');
      expect(lib.exists(['syndicatedUrl'])).to.equal('search.es_exists(d.doc->\'syndicatedUrl\')');
      expect(lib.trueKeys(['feeds'])).to.equal('search.es_true_keys(d.doc->\'feeds\')');
      expect(lib.flags(['featureTypes'])).to.equal('search.es_flags(d.doc->\'featureTypes\')');
    });

    it('leaves out keywords longer than the field\'s ignore_above, as Elasticsearch leaves them unindexed', () => {
      expect(lib.keywords('d.doc', ['codes'], 4)).to.equal('search.es_keywords_up_to(d.doc->\'codes\', 4)');
      expect(lib.text('d.doc', ['code'], 4)).to.equal('search.es_keyword_up_to((d.doc->>\'code\'), 4)');
      expect(lib.exists(['codes'], 4)).to.equal('(cardinality(search.es_keywords_up_to(d.doc->\'codes\', 4)) > 0)');
      expect(lib.keywords('d.doc', ['tags'], undefined)).to.equal('search.es_keywords(d.doc->\'tags\')');
    });

    it('drops the row alias the way a table definition spells an expression', () => {
      expect(lib.unaliased('search.es_keywords(d.norm->\'feed.d.x\')')).to.equal('search.es_keywords(norm->\'feed.d.x\')');
      expect(lib.unaliased('((d.norm->>\'date\')::bigint)')).to.equal('((norm->>\'date\')::bigint)');
    });
  });
});
