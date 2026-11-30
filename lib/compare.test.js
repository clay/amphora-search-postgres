'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

/**
 * A search response.
 *
 * @param {Array} hits - `[id, sortValue, source]` triples
 * @param {number} total - hits.total
 * @returns {Object} the response
 */
function response(hits, total) {
  return { hits: { total, hits: hits.map(([id, sort, source = {}]) => ({ _id: id, sort: [sort], _source: source })) } };
}

describe(dirname, () => {
  describe(filename, () => {
    describe('compareSearch', () => {
      it('matches identical answers', () => {
        const es = response([['a', 3], ['b', 2]], 2);

        expect(lib.compareSearch(es, response([['a', 3], ['b', 2]], 2)).match).to.equal(true);
      });

      it('sets the total aside only when the caller never sees it', () => {
        const es = response([['a', 3], ['b', 2]], 2);
        const pg = response([['a', 3], ['b', 2]], 9);

        expect(lib.compareSearch(es, pg).match).to.equal(false);
        expect(lib.compareSearch(es, pg, { checkTotal: false }).match).to.equal(true);
      });

      it('allows a different order inside a tie group', () => {
        const result = lib.compareSearch(response([['a', 3], ['b', 3], ['c', 1]], 3), response([['b', 3], ['a', 3], ['c', 1]], 3));

        expect(result.match).to.equal(true);
      });

      it('reports a different order across sort values', () => {
        const result = lib.compareSearch(response([['a', 3], ['b', 2]], 2), response([['b', 2], ['a', 3]], 2));

        expect(result).to.include({ ids: true, order: false, match: false });
      });

      it('tolerates other members of a tie group the page cut off', () => {
        const result = lib.compareSearch(response([['a', 3], ['b', 2]], 5), response([['a', 3], ['z', 2]], 5), { size: 2 });

        expect(result.match).to.equal(true);
      });

      it('reports a stand-in at the page\'s end that is not tied with the group it replaces', () => {
        const topOnly = lib.compareSearch(response([['newest', 200]], 100), response([['oldest', 1]], 100), { size: 1 });
        const lastSlot = lib.compareSearch(response([['a', 3], ['b', 2]], 5), response([['a', 3], ['z', 1]], 5), { size: 2 });

        expect(topOnly).to.include({ match: false, ids: false });
        expect(topOnly.missing).to.eql(['newest']);
        expect(topOnly.extra).to.eql(['oldest']);
        expect(lastSlot).to.include({ match: false, ids: false });
        expect(lastSlot.extra).to.eql(['z']);
      });

      it('reports missing and extra ids, totals and sources', () => {
        const result = lib.compareSearch(
          response([['a', 3, { x: 1 }], ['b', 2]], 2),
          response([['a', 3, { x: 2 }], ['c', 2]], 3)
        );

        expect(result).to.include({ ids: false, total: false, source: false, sourceDiffs: 1, firstSourceDiff: 'a: x' });
        expect(result.missing).to.eql(['b']);
        expect(result.extra).to.eql(['c']);
      });

      it('sets aside the fields it is told to, and names the fields that differ', () => {
        const es = response([['a', 3, { byline: 'x', y: 1 }]], 1);
        const pg = response([['a', 3, { byline: 'z', y: 1 }]], 1);

        expect(lib.compareSearch(es, pg).sourceFields).to.eql(['byline']);
        expect(lib.compareSearch(es, pg, { ignoreFields: ['byline'] }).match).to.equal(true);
      });

      it('counts publishTime values within the parity slack as equal, and reports one beyond it', () => {
        const es = response([['a', 3, { publishTime: '2026-11-26T00:21:23.324-05:00' }]], 1);
        const close = response([['a', 3, { publishTime: '2026-11-26T00:21:23.322-05:00' }]], 1);
        const far = response([['a', 3, { publishTime: '2026-11-26T01:21:23.324-05:00' }]], 1);

        expect(lib.compareSearch(es, close).match).to.equal(true);
        expect(lib.compareSearch(es, far).sourceFields).to.eql(['publishTime']);
      });

      it('compares an unordered page that is not the whole result by its total only', () => {
        const es = { hits: { total: 9, hits: [{ _id: 'a' }, { _id: 'b' }] } };
        const pg = { hits: { total: 9, hits: [{ _id: 'c' }, { _id: 'd' }] } };

        expect(lib.compareSearch(es, pg, { unordered: true, size: 2 }).match).to.equal(true);
      });
    });

    describe('time slack', () => {
      it('counts a time field within its slack as equal, and other fields only when identical', () => {
        expect(lib.sameTime('2026-11-26T00:21:23.324-05:00', '2026-11-26T05:21:23.322Z', 600000)).to.equal(true);
        expect(lib.sameTime(undefined, undefined, 600000)).to.equal(true);
        expect(lib.sameTime('2026-11-26T00:21:23Z', undefined, 600000)).to.equal(false);
        expect(lib.sameTime('2026-11-26T00:00:00Z', '2026-11-26T00:11:00Z', 600000)).to.equal(false);
      });

      it('lists the top-level fields that differ, with publishTime allowed ten minutes by default', () => {
        expect(lib.differingFields({ a: 1, b: [1], c: 'x' }, { a: 1, b: [2], d: true })).to.eql(['b', 'c', 'd']);
        expect(lib.differingFields({ publishTime: '2026-11-25T10:00:00.000Z' }, { publishTime: '2026-11-25T10:00:03.000+00:00' }))
          .to.eql([]);
        expect(lib.differingFields({ publishTime: '2026-11-25T10:00:00Z' }, { publishTime: '2026-11-25T11:00:00Z' }))
          .to.eql(['publishTime']);
      });

      it('takes other time fields and slacks', () => {
        const slack = { updatedAt: 60000 };

        const es = { updatedAt: '2026-11-25T10:00:00Z', publishTime: '2026-11-25T10:00:00Z' };
        const pg = { updatedAt: '2026-11-25T10:00:30Z', publishTime: '2026-11-25T10:00:30Z' };

        expect(lib.differingFields(es, pg, slack)).to.eql(['publishTime']);
        expect(lib.compareSearch(response([['a', 3, { updatedAt: es.updatedAt }]], 1), response([['a', 3, { updatedAt: pg.updatedAt }]], 1),
          { slack }).match).to.equal(true);
      });
    });

    describe('compareMget', () => {
      it('compares found flags and sources in order', () => {
        const es = { docs: [{ _id: 'a', found: true, _source: { x: 1 } }, { _id: 'b', found: false }] };

        expect(lib.compareMget(es, { docs: [{ _id: 'a', found: true, _source: { x: 1 } }, { _id: 'b', found: false }] }).match).to.equal(true);
        expect(lib.compareMget(es, { docs: [{ _id: 'a', found: true, _source: { x: 2 } }, { _id: 'b', found: true }] }))
          .to.include({ match: false, found: false });
      });

      it('sets aside the fields it is told to', () => {
        const es = { docs: [{ _id: 'a', found: true, _source: { byline: 'x', y: 1 } }] };
        const pg = { docs: [{ _id: 'a', found: true, _source: { byline: 'z', y: 1 } }] };

        expect(lib.compareMget(es, pg).firstSourceDiff).to.equal('a: byline');
        expect(lib.compareMget(es, pg, { ignoreFields: ['byline'] }).match).to.equal(true);
      });
    });
  });
});
