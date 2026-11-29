'use strict';

const expect = require('chai').expect;
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

const NOW = Date.parse('2026-11-25T12:34:56.789Z');

describe(dirname, () => {
  describe(filename, () => {
    describe('evaluate', () => {
      it('subtracts from now', () => {
        expect(lib.evaluate('now-2d', { now: NOW })).to.equal(NOW - 2 * 864e5);
        expect(lib.evaluate('now', { now: NOW })).to.equal(NOW);
      });

      it('rounds down for gte and lt, up for gt and lte', () => {
        expect(lib.evaluate('now/d', { now: NOW, roundUp: false })).to.equal(Date.parse('2026-11-25T00:00:00Z'));
        expect(lib.evaluate('now/d', { now: NOW, roundUp: true })).to.equal(Date.parse('2026-11-25T23:59:59.999Z'));
        expect(lib.evaluate('now-7d/d', { now: NOW })).to.equal(Date.parse('2026-11-18T00:00:00Z'));
      });

      it('handles calendar months, years and Monday weeks', () => {
        expect(lib.evaluate('now-1M/M', { now: NOW })).to.equal(Date.parse('2026-10-01T00:00:00Z'));
        expect(lib.evaluate('now/y', { now: NOW })).to.equal(Date.parse('2026-01-01T00:00:00Z'));
        // 2026-11-25 is a Wednesday
        expect(lib.evaluate('now/w', { now: NOW })).to.equal(Date.parse('2026-11-23T00:00:00Z'));
      });

      it('anchors on a date with ||', () => {
        expect(lib.evaluate('2026-01-31||+1M', { now: NOW })).to.equal(Date.parse('2026-03-03T00:00:00Z'));
      });

      it('applies a fixed-offset time_zone to rounding', () => {
        expect(lib.evaluate('now/d', { now: NOW, timeZone: '-05:00' })).to.equal(Date.parse('2026-11-25T05:00:00Z'));
      });

      it('gives null for named zones and junk, so the translator refuses', () => {
        expect(lib.evaluate('now/d', { now: NOW, timeZone: 'America/New_York' })).to.equal(null);
        expect(lib.evaluate('now-2x', { now: NOW })).to.equal(null);
        expect(lib.evaluate('not a date', { now: NOW })).to.equal(null);
      });

      it('passes epoch numbers through unless the format is a year', () => {
        expect(lib.evaluate(1700000000000, { now: NOW })).to.equal(1700000000000);
        expect(lib.evaluate(2020, { now: NOW, format: 'yyyy-MM-dd||yyyy' })).to.equal(Date.parse('2020-01-01T00:00:00Z'));
      });
    });
  });
});
