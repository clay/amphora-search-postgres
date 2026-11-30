'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

describe(dirname, () => {
  describe(filename, () => {
    describe('autoEdits', () => {
      it('allows no edit up to 2 characters, one up to 5 and two from 6, counting code points', () => {
        expect(['ab', 'abc', 'abcde', 'abcdef', 'naïve', '😀😀😀'].map(lib.autoEdits)).to.eql([0, 1, 1, 2, 1, 1]);
      });
    });

    describe('editDistance', () => {
      it('counts a swap of neighbors as one edit, as Lucene does', () => {
        expect(lib.editDistance('recieve', 'receive')).to.equal(1);
        expect(lib.editDistance('cta', 'cat')).to.equal(1);
      });

      it('counts insertions, deletions and substitutions', () => {
        expect(lib.editDistance('dovorce', 'divorce')).to.equal(1);
        expect(lib.editDistance('chcolate', 'chocolate')).to.equal(1);
        expect(lib.editDistance('guilded', 'gilded')).to.equal(1);
        expect(lib.editDistance('kitten', 'sitting')).to.equal(3);
        expect(lib.editDistance('', 'abc')).to.equal(3);
      });
    });

    describe('choose', () => {
      it('keeps the term when the field holds it', () => {
        expect(lib.choose('gilded', ['guilded', 'gilded', 'gelded'])).to.equal('gilded');
      });

      it('prefers one edit to two, and a longer word to a shorter one at the same edits', () => {
        expect(lib.choose('dovorce', ['divorces', 'divorce'])).to.equal('divorce');
        expect(lib.choose('horse', ['hose', 'horsey'])).to.equal('horsey');
      });

      it('breaks a tie by byte order', () => {
        expect(lib.choose('bat', ['cat', 'bet', 'bit'])).to.equal('bet');
        expect(lib.choose('cinematrx', ['cinematrix', 'cinematix'])).to.equal('cinematix');
      });

      it('finds nothing beyond the edits the term\'s length allows', () => {
        expect(lib.choose('ek', ['et', 'ex'])).to.equal(null);
        expect(lib.choose('crush', ['cruise'])).to.equal(null);
        expect(lib.choose('anything', [])).to.equal(null);
      });

      it('treats a capital in a whole-value term as an edit', () => {
        expect(lib.choose('Jane doe', ['jane doe'])).to.equal('jane doe');
        expect(lib.choose('The Blue Lake', ['the blue lake'])).to.equal(null);
      });
    });

    describe('oneEditAway', () => {
      it('lists deletions and swaps as strings, without the term, and substitutions and insertions as LIKE patterns', () => {
        const { strings, patterns } = lib.oneEditAway('cta');

        expect(strings).to.have.members(['ta', 'ca', 'ct', 'tca', 'cat']);
        expect(strings.every(word => lib.editDistance('cta', word) === 1)).to.equal(true);
        // `_` stands for any one character, so `_ta` finds `Pta` or `ßta` as well as `ata`.
        expect(patterns).to.have.members(['_ta', 'c_a', 'ct_', '_cta', 'c_ta', 'ct_a', 'cta_']);
      });

      it('escapes LIKE\'s wildcards and escape character where the term holds them', () => {
        expect(lib.oneEditAway('a%_\\').patterns).to.include.members(['a_\\_\\\\', '_\\%\\_\\\\', 'a\\%\\_\\\\_']);
      });
    });
  });
});
