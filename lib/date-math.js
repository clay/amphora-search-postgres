'use strict';

/**
 * Elasticsearch date math for range bounds: `now`, `now-2d`, `now-7d/d`, `2026-11-01||+1M/M`, epoch milliseconds,
 * and dates in a range's `format`. Rounding follows Elasticsearch: `gt` and `lte` round up to the end of the unit,
 * `gte` and `lt` round down to its start, and a `gt` or `lte` date that leaves out time fields reads them as their
 * last value (`lte: 2026-11-24` means its last millisecond). Only UTC and fixed-offset time zones are supported;
 * anything else is refused by the caller.
 */

const { readDate } = require('./values');

const UNITS = { y: 'year', M: 'month', w: 'week', d: 'day', h: 'hour', H: 'hour', m: 'minute', s: 'second' };
// A zone only ever follows a time, so a date's trailing `-25` is its day, not an offset.
const EXPLICIT_ZONE = /T[\d:.,]*(Z|[+-]\d{2}(:?\d{2})?)$/;
const MS = { week: 6048e5, day: 864e5, hour: 36e5, minute: 6e4, second: 1e3 };
const OPERATION = /^([+-]\d+|\/)([yMwdhHms])/;

/**
 * Reads a fixed-offset time zone such as `+05:00`, `-0400`, `Z` or `UTC`.
 *
 * @param {string} [zone] - the range's time_zone
 * @returns {number|null} offset east of UTC in ms, or null when not a fixed offset
 */
function zoneOffset(zone) {
  if (!zone || zone === 'Z' || zone === 'UTC' || zone === 'Etc/UTC' || zone === 'GMT') {
    return 0;
  }

  const match = /^([+-])(\d{2}):?(\d{2})?$/.exec(zone);

  if (!match) {
    return null;
  }

  return (match[1] === '-' ? -1 : 1) * (Number(match[2]) * 60 + Number(match[3] || 0)) * 6e4;
}

/**
 * The number of days in a month.
 *
 * @param {number} year - any year
 * @param {number} month - 0 to 11
 * @returns {number} 28 to 31
 */
function daysInMonth(year, month) {
  const date = new Date(Date.UTC(2000, 0, 1));

  // setUTCFullYear, not Date.UTC, which maps years 0-99 to 1900-1999; day 0 is the month's last day.
  date.setUTCFullYear(year, month + 1, 0);

  return date.getUTCDate();
}

/**
 * Adds an amount of a unit. Months and years follow the calendar and keep the day of the month, moved back to the
 * month's last day when the month is shorter (Jan 31 + 1M is Feb 28), as Elasticsearch does.
 *
 * @param {number} time - epoch ms, already shifted into the zone
 * @param {number} amount - signed amount
 * @param {string} unit - year, month, week, day, hour, minute or second
 * @returns {number} epoch ms
 */
function add(time, amount, unit) {
  if (unit === 'year' || unit === 'month') {
    const date = new Date(time);
    const target = date.getUTCMonth() + (unit === 'year' ? amount * 12 : amount);
    const year = date.getUTCFullYear() + Math.floor(target / 12);
    const month = (target % 12 + 12) % 12;

    date.setUTCFullYear(year, month, Math.min(date.getUTCDate(), daysInMonth(year, month)));

    return date.getTime();
  }

  return time + amount * MS[unit];
}

/**
 * Rounds down to the start of a unit, or up to its last millisecond.
 *
 * @param {number} time - epoch ms, already shifted into the zone
 * @param {string} unit - year, month, week, day, hour, minute or second
 * @param {boolean} up - round up instead of down
 * @returns {number} epoch ms
 */
function round(time, unit, up) {
  const date = new Date(time);
  let start;

  if (unit === 'year') {
    start = Date.UTC(date.getUTCFullYear(), 0, 1);
  } else if (unit === 'month') {
    start = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), 1);
  } else if (unit === 'week') {
    // Elasticsearch weeks start on Monday.
    const day = Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());

    start = day - (date.getUTCDay() + 6) % 7 * MS.day;
  } else {
    start = Math.floor(time / MS[unit]) * MS[unit];
  }

  return up ? add(start, 1, unit) - 1 : start;
}

/**
 * Splits a bound into its anchor time and the math after it.
 *
 * @param {string} text - e.g. `now-1d/d` or `2026-01-01||+1M`
 * @param {Object} options - `{ now, format, offset, roundUp }`
 * @returns {Object} `{ anchor, math }`, anchor null when the date does not parse, or is an epoch value with a time
 *   zone other than UTC, which Elasticsearch rejects
 */
function anchorOf(text, { now, format, offset, roundUp }) {
  if (text.startsWith('now')) {
    return { anchor: now, math: text.slice(3) };
  }

  const split = text.indexOf('||');
  const datePart = split === -1 ? text : text.slice(0, split);
  // Elasticsearch fills missing time fields with their last value only for a bound without math.
  const read = readDate(datePart, format, roundUp && split === -1);

  if (!read || read.epoch && offset) {
    return { anchor: null, math: '' };
  }

  // A date without a zone is read in the range's time_zone.
  const zoned = offset && !read.epoch && !EXPLICIT_ZONE.test(datePart) ? read.time - offset : read.time;

  return { anchor: zoned, math: split === -1 ? '' : text.slice(split + 2) };
}

/**
 * Evaluates one range bound.
 *
 * @param {*} value - `now-1d/d`, a date string, `2026-01-01||+1M` or epoch ms
 * @param {Object} options - how to read the bound
 * @param {number} options.now - epoch ms for `now`
 * @param {boolean} options.roundUp - true for `gt` and `lte`
 * @param {string} [options.format] - the range's `format`
 * @param {string} [options.timeZone] - the range's `time_zone`
 * @returns {number|null} epoch ms, or null when it cannot be evaluated
 */
function evaluate(value, { now, roundUp, format, timeZone }) {
  const offset = zoneOffset(timeZone);

  if (offset === null) {
    return null;
  }

  // Elasticsearch reads a number as its text, with the same formats.
  const { anchor, math: expression } = anchorOf(String(value), { now, format, offset, roundUp });

  if (anchor === null) {
    return null;
  }

  // Arithmetic and rounding happen in the zone's local time.
  let time = anchor + offset;
  let math = expression;

  while (math) {
    const match = OPERATION.exec(math);

    if (!match) {
      return null;
    }

    const unit = UNITS[match[2]];

    time = match[1] === '/' ? round(time, unit, roundUp) : add(time, Number(match[1]), unit);
    math = math.slice(match[0].length);
  }

  return time - offset;
}

module.exports.evaluate = evaluate;
module.exports.zoneOffset = zoneOffset;
module.exports.round = round;
module.exports.add = add;
