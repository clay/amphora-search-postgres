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
        expect(lib.evaluate('2026-01-15||+1M', { now: NOW })).to.equal(Date.parse('2026-02-15T00:00:00Z'));
      });

      it('moves to the month\'s last day when adding months or years lands past it, as Elasticsearch does', () => {
        const endOfYear = Date.parse('2026-12-31T12:00:00Z');

        expect(lib.evaluate('2026-01-31||+1M', { now: NOW })).to.equal(Date.parse('2026-02-28T00:00:00Z'));
        expect(lib.evaluate('now-1M/M', { now: endOfYear })).to.equal(Date.parse('2026-11-01T00:00:00Z'));
        expect(lib.evaluate('now-1M', { now: endOfYear })).to.equal(Date.parse('2026-11-30T12:00:00Z'));
        expect(lib.evaluate('2028-02-29||+1y', { now: NOW })).to.equal(Date.parse('2029-02-28T00:00:00Z'));
        expect(lib.evaluate('2026-03-31||-13M', { now: NOW })).to.equal(Date.parse('2025-02-28T00:00:00Z'));
      });

      it('applies a fixed-offset time_zone to rounding', () => {
        expect(lib.evaluate('now/d', { now: NOW, timeZone: '-05:00' })).to.equal(Date.parse('2026-11-25T05:00:00Z'));
      });

      it('reads a date without a zone in the range\'s time_zone, and keeps a timestamp\'s own zone', () => {
        expect(lib.evaluate('2026-11-25', { now: NOW, timeZone: '+05:00' })).to.equal(Date.parse('2026-11-24T19:00:00Z'));
        expect(lib.evaluate('2026-11', { now: NOW, timeZone: '-05:00' })).to.equal(Date.parse('2026-11-01T05:00:00Z'));
        expect(lib.evaluate('2026-11-25T08:00', { now: NOW, timeZone: '-05:00' })).to.equal(Date.parse('2026-11-25T13:00:00Z'));
        expect(lib.evaluate('2026-11-25T08:00:00-05:00', { now: NOW, timeZone: '+05:00' })).to.equal(Date.parse('2026-11-25T13:00:00Z'));
        expect(lib.evaluate('2026-11-25T08:00:00Z', { now: NOW, timeZone: '+05:00' })).to.equal(Date.parse('2026-11-25T08:00:00Z'));
        expect(lib.evaluate('2026-11-25||/d', { now: NOW, timeZone: '+05:00', roundUp: true })).to.equal(Date.parse('2026-11-25T18:59:59.999Z'));
      });

      it('reads the time fields a gt or lte date leaves out as their last value, as Elasticsearch does', () => {
        expect(lib.evaluate('2026-11-24', { now: NOW, roundUp: true })).to.equal(Date.parse('2026-11-24T23:59:59.999Z'));
        expect(lib.evaluate('2026-11-24', { now: NOW, roundUp: false })).to.equal(Date.parse('2026-11-24T00:00:00Z'));
        expect(lib.evaluate('2026-11-24T08', { now: NOW, roundUp: true })).to.equal(Date.parse('2026-11-24T08:59:59.999Z'));
        expect(lib.evaluate('2026-11-24T08:00:00Z', { now: NOW, roundUp: true })).to.equal(Date.parse('2026-11-24T08:00:00.999Z'));
        expect(lib.evaluate('2026-11-24T08:00:00.5Z', { now: NOW, roundUp: true })).to.equal(Date.parse('2026-11-24T08:00:00.500Z'));
        expect(lib.evaluate('2026-11-24', { now: NOW, roundUp: true, timeZone: '+05:00' })).to.equal(Date.parse('2026-11-24T18:59:59.999Z'));
        expect(lib.evaluate(2020, { now: NOW, roundUp: true, format: 'yyyy-MM-dd||yyyy' })).to.equal(Date.parse('2020-01-01T23:59:59.999Z'));
      });

      it('leaves a date anchoring math, epoch milliseconds and now as they are', () => {
        expect(lib.evaluate('2026-11-24||+1d', { now: NOW, roundUp: true })).to.equal(Date.parse('2026-11-25T00:00:00Z'));
        expect(lib.evaluate('1700000000000', { now: NOW, roundUp: true })).to.equal(1700000000000);
        expect(lib.evaluate(1700000000000, { now: NOW, roundUp: true })).to.equal(1700000000000);
        expect(lib.evaluate('now', { now: NOW, roundUp: true })).to.equal(NOW);
      });

      it('reads epoch values as instants, refusing them with a time zone other than UTC, as Elasticsearch does', () => {
        expect(lib.evaluate('1700000000000', { now: NOW, timeZone: 'UTC' })).to.equal(1700000000000);
        expect(lib.evaluate('1700000000000', { now: NOW, timeZone: '+05:00' })).to.equal(null);
        expect(lib.evaluate(1700000000000, { now: NOW, timeZone: '-05:00' })).to.equal(null);
        expect(lib.evaluate('1700000000', { now: NOW, format: 'epoch_second' })).to.equal(1700000000000);
        expect(lib.evaluate(1700000000, { now: NOW, format: 'epoch_second', roundUp: true })).to.equal(1700000000000);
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
