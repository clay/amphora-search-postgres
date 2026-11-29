'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

const DOC = {
  canonicalUrl: 'http://a.com/x',
  feeds: { rss: true, newsfeed: false },
  tags: ['a', 'b'],
  items: [{ name: 'one', id: 1 }, { name: 'two', id: 2 }],
  empty: {}
};

describe(dirname, () => {
  describe(filename, () => {
    describe('filterSource', () => {
      it('returns the document unfiltered without patterns', () => {
        expect(lib.filterSource(DOC, {})).to.equal(DOC);
      });

      it('keeps included paths and everything under them', () => {
        expect(lib.filterSource(DOC, { includes: ['canonicalUrl', 'feeds', 'tags'] })).to.eql({
          canonicalUrl: 'http://a.com/x',
          feeds: { rss: true, newsfeed: false },
          tags: ['a', 'b']
        });
      });

      it('keeps the parents of an included subfield, and filters arrays of objects', () => {
        expect(lib.filterSource(DOC, { includes: ['feeds.rss', 'items.name'] })).to.eql({
          feeds: { rss: true },
          items: [{ name: 'one' }, { name: 'two' }]
        });
      });

      it('applies wildcards and lets excludes win', () => {
        expect(lib.filterSource(DOC, { includes: ['feed*'], excludes: ['feeds.newsfeed'] })).to.eql({ feeds: { rss: true } });
        expect(lib.filterSource(DOC, { excludes: ['items', 'tags'] })).to.eql({
          canonicalUrl: 'http://a.com/x',
          feeds: { rss: true, newsfeed: false },
          empty: {}
        });
      });
    });
  });
});
