'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const mappings = require('./mappings');
const { MAPPINGS } = require('../test/fixtures/indices');

const ARTICLES = mappings.derivedFields(mappings.compile(MAPPINGS.articles));

describe(dirname, () => {
  describe(filename, () => {
    describe('parseDate', () => {
      it('reads ISO dates the way strict_date_optional_time does, UTC when no zone', () => {
        expect(lib.parseDate('2026-11-25T08:00:00-05:00')).to.equal(Date.parse('2026-11-25T13:00:00Z'));
        expect(lib.parseDate('2026-11-25T08:00:00.123Z')).to.equal(Date.parse('2026-11-25T08:00:00.123Z'));
        expect(lib.parseDate('2026-11-25T08:00')).to.equal(Date.parse('2026-11-25T08:00:00Z'));
        expect(lib.parseDate('2026-11-25')).to.equal(Date.parse('2026-11-25T00:00:00Z'));
        expect(lib.parseDate('2026')).to.equal(Date.parse('2026-01-01T00:00:00Z'));
      });

      it('reads epoch milliseconds and rejects what Elasticsearch rejects', () => {
        expect(lib.parseDate(1700000000000)).to.equal(1700000000000);
        expect(lib.parseDate('2026-02-30')).to.equal(null);
        expect(lib.parseDate('2026-11-25 08:00:00')).to.equal(null);
        expect(lib.parseDate('')).to.equal(null);
        expect(lib.parseDate(true)).to.equal(null);
      });

      it('reads missing time fields as their last value when asked, as for a gt or lte bound', () => {
        expect(lib.parseDate('2026-11-25', undefined, true)).to.equal(Date.parse('2026-11-25T23:59:59.999Z'));
        expect(lib.parseDate('2026', 'yyyy', true)).to.equal(Date.parse('2026-01-01T23:59:59.999Z'));
        expect(lib.parseDate('2026-11-25T10:30', undefined, true)).to.equal(Date.parse('2026-11-25T10:30:59.999Z'));
        expect(lib.parseDate('2026-11-25')).to.equal(Date.parse('2026-11-25T00:00:00Z'));
      });

      it('says when an epoch format read a value, and reads a number as its text', () => {
        expect(lib.readDate('1700000000000')).to.eql({ time: 1700000000000, epoch: true });
        expect(lib.readDate('2026-11-25')).to.eql({ time: Date.parse('2026-11-25T00:00:00Z'), epoch: false });
        expect(lib.readDate(1700000000, 'epoch_second')).to.eql({ time: 1700000000000, epoch: true });
        expect(lib.readDate(2026)).to.eql({ time: Date.parse('2026-01-01T00:00:00Z'), epoch: false });
      });

      it('reads an epoch value as Elasticsearch\'s BigDecimal parser does, truncated toward zero', () => {
        const millis = ['1700000000000.5', '1.7e12', '+5', '.5', '1.', '-1.5', '1e400', '5e-999999']
          .map(text => lib.parseDate(text, 'epoch_millis'));

        // 1e400 wraps to 0 as a Java long, 10^400 being a multiple of 2^64.
        expect(millis).to.eql([1700000000000, 1700000000000, 5, 0, 1, -1, 0, 0]);
        // A second's fraction goes before it becomes milliseconds.
        expect(lib.parseDate('1700000000.9', 'epoch_second')).to.equal(1700000000000);
        // Elasticsearch refuses more than 19 characters before the point (16 for seconds); BigDecimal, an exponent past an int.
        expect(['99999999999999999999', '.', '1e1e', '1e9999999999'].map(text => lib.parseDate(text, 'epoch_millis')))
          .to.eql([null, null, null, null]);
        expect(lib.parseDate('12345678901234567', 'epoch_second')).to.equal(null);
        // Past what a JavaScript number holds exactly, a date is left unread.
        expect(lib.parseDate('9999999999999999999', 'epoch_millis')).to.equal(null);
        expect(lib.parseDate('1700000000000.5')).to.equal(1700000000000);
      });

      it('honors a format list', () => {
        expect(lib.parseDate('0', 'yyyy-MM-dd||yyyy')).to.equal(new Date(Date.UTC(2000, 0, 1)).setUTCFullYear(0));
        expect(lib.parseDate('1700000000000', 'epoch_millis')).to.equal(1700000000000);
      });
    });

    describe('normalizeKeyword', () => {
      it('applies asciifolding and lowercase in order', () => {
        const normalizer = { filter: ['asciifolding', 'lowercase'] };

        expect(lib.normalizeKeyword('Zoë Søren Łukasz Straße Æsir', normalizer)).to.equal('zoe soren lukasz strasse aesir');
        expect(lib.normalizeKeyword(5, normalizer)).to.equal('5');
      });

      it('folds only what Lucene\'s ASCIIFoldingFilter table folds, so a Greek, Cyrillic or Korean letter keeps its form', () => {
        const fold = { filter: ['asciifolding'] };

        expect(lib.normalizeKeyword('ά й 한국어', fold)).to.equal('ά й 한국어');
        // A combining accent isn't in the table either; Unicode decomposition would have dropped it.
        expect(lib.normalizeKeyword('e\u0301', fold)).to.equal('e\u0301');
        expect(lib.normalizeKeyword('Æsir ß ﬀ ⑴ «x» ‘y’ – —', fold)).to.equal('AEsir ss ff (1) "x" \'y\' - -');
        // Lucene's own table folds the small ǥ and ǧ to a capital G, and ĸ to q; Elasticsearch indexes them so.
        expect(lib.normalizeKeyword('ǥǧĸ', fold)).to.equal('GGq');
      });

      it('changes case one code point at a time by Java\'s simple mapping, as Lucene\'s filters do', () => {
        const lower = { filter: ['lowercase'] };
        const upper = { filter: ['uppercase'] };

        // JavaScript lowers a final Σ to ς and İ to two characters; Lucene lowers Σ to σ and İ to i.
        expect(lib.normalizeKeyword('ΟΣ', lower)).to.equal('οσ');
        expect(lib.normalizeKeyword('İSTANBUL', lower)).to.equal('istanbul');
        // JavaScript raises ß to SS and ﬀ to FF; Lucene keeps them, and raises ᾳ to ᾼ rather than ΑΙ.
        expect(lib.normalizeKeyword('straße ﬀ ᾳ ᾀ ῳ ᾈ', upper)).to.equal('STRAßE ﬀ ᾼ ᾈ ῼ ᾈ');
        expect(lib.lowerCase('ΣΟΦΟΣ Zoë')).to.equal('σοφοσ zoë');
      });
    });

    describe('canNormalize', () => {
      it('refuses a normalizer nothing defines', () => {
        expect(lib.canNormalize({ unresolved: 'mine' })).to.equal(false);
      });

      it('accepts the filters the engine applies, and nothing else', () => {
        expect(lib.canNormalize({ filter: ['asciifolding', 'lowercase'] })).to.equal(true);
        expect(lib.canNormalize({ filter: ['lowercase', 'trim'] })).to.equal(false);
        expect(lib.canNormalize({ filter: [], char_filter: ['quotes'] })).to.equal(false);
      });
    });

    describe('valuesAt', () => {
      it('flattens arrays anywhere along the path, as Elasticsearch does', () => {
        const doc = { items: [{ name: 'a' }, { name: ['b', 'c'] }, { other: 1 }], plain: null };

        expect(lib.valuesAt(doc, ['items', 'name'])).to.eql(['a', 'b', 'c']);
        expect(lib.valuesAt(doc, ['plain'])).to.eql([]);
        expect(lib.valuesAt(doc, ['missing', 'x'])).to.eql([]);
        expect(lib.valuesAt({ items: [[{ name: 'd' }], [[{ name: ['e', ['f']] }]], 'g'] }, ['items', 'name'])).to.eql(['d', 'e', 'f']);
      });
    });

    describe('canReadFormat', () => {
      it('reads the formats the engine parses exactly, and no other', () => {
        expect(lib.canReadFormat(null)).to.equal(true);
        expect(lib.canReadFormat('strict_date_optional_time||epoch_millis')).to.equal(true);
        expect(lib.canReadFormat('yyyy-MM-dd || epoch_second')).to.equal(true);
        expect(lib.canReadFormat('yyyy/MM/dd')).to.equal(false);
        expect(lib.canReadFormat('epoch_millis||basic_date')).to.equal(false);
      });
    });

    describe('computeNorm', () => {
      it('stores mapped dates as epoch ms and normalized subfields as arrays', () => {
        const norm = lib.computeNorm(ARTICLES, {
          date: '2026-11-25T08:00:00-05:00',
          publishTime: 'not a date',
          authors: ['Zoë Doe', 'John'],
          secondaryAttribution: 'ÉLAN'
        });

        expect(norm).to.eql({
          date: Date.parse('2026-11-25T13:00:00Z'),
          'authors.normalized': ['zoe doe', 'john'],
          'secondaryAttribution.normalized': ['elan']
        });
      });

      it('keeps every date of a field marked to hold several, and finds other fields that hold several', () => {
        const several = { dates: [{ field: 'date', source: ['date'], format: null, all: true }], normalized: [] };
        const doc = { date: ['2020-01-01', '2026-01-01'] };

        expect(lib.computeNorm(several, doc)).to.eql({ date: [Date.parse('2020-01-01'), Date.parse('2026-01-01')] });
        expect(lib.computeNorm(ARTICLES, doc)).to.eql({ date: Date.parse('2020-01-01') });
        expect(lib.extraDates(ARTICLES, doc)).to.eql(['date']);
        expect(lib.extraDates(several, doc)).to.eql([]);
        expect(lib.extraDates(ARTICLES, { date: ['2020-01-01', 'not a date'] })).to.eql([]);
      });

      it('leaves out a normalized value past ignore_above, measured before normalizing and in UTF-16 units', () => {
        expect(lib.computeNorm(ARTICLES, { label: ['ÁBC', 'LONGER', '😀😀😀', 'a😀'] })).to.eql({ label: ['abc', 'a😀'] });
        expect(lib.computeNorm(ARTICLES, { label: 'LONGER' })).to.eql({});
      });

      it('returns nothing for an index without a mapping', () => {
        expect(lib.computeNorm(mappings.derivedFields(null), { date: '2026-01-01' })).to.eql({});
      });
    });
  });
});
