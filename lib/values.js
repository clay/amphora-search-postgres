'use strict';

/**
 * How Elasticsearch reads values out of a document: dotted paths through objects and arrays, dates in its default
 * `strict_date_optional_time||epoch_millis` format, and keyword normalizers (`lowercase`, `uppercase`, `asciifolding`). The
 * writer uses these to precompute each row's `norm` column; the translator uses them on query values, so both
 * sides of a comparison are normalized the same way.
 */

const { foldToAscii } = require('./ascii-folding');

const ISO_DATE = /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:T(\d{2})(?::(\d{2})(?::(\d{2})(?:[.,](\d{1,9}))?)?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?)?)?$/;
// What Elasticsearch's epoch parser reads, as Java's BigDecimal does: a sign, digits with or without a point, an
// exponent.
const EPOCH = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/;
const DAY_MS = 864e5;
const READABLE_FORMATS = ['strict_date_optional_time', 'epoch_millis', 'epoch_second', 'yyyy', 'yyyy-MM-dd'];
const NORMALIZER_FILTERS = ['lowercase', 'uppercase', 'asciifolding'];
// Lucene's LowerCaseFilter and UpperCaseFilter change one code point at a time, by Java's simple case mapping
// (Character.toLowerCase(int)): never by context, where JavaScript lowers a final Σ to ς, and never into several
// characters, where JavaScript lowers İ to i̇ and raises ß to SS. A code point JavaScript maps to several takes its
// simple mapping from these, or stays as it is: only İ lowers to one, and only the Greek letters with ypogegrammeni
// raise to one, the same letter with prosgegrammeni.
const SIMPLE_LOWER = { [String.fromCodePoint(0x130)]: 'i' };
const SIMPLE_UPPER = Object.fromEntries([0x1F80, 0x1F90, 0x1FA0].flatMap(start => Array.from({ length: 8 }, (value, at) => start + at))
  .map(code => [String.fromCodePoint(code), String.fromCodePoint(code + 8)])
  .concat([[0x1FB3, 0x1FBC], [0x1FC3, 0x1FCC], [0x1FF3, 0x1FFC]].map(([from, to]) => [String.fromCodePoint(from), String.fromCodePoint(to)])));

/**
 * Reads the values at a dotted path the way Elasticsearch flattens them: arrays anywhere along the path, at any depth,
 * contribute every element.
 *
 * @param {*} doc - the document or a sub-object
 * @param {string[]} source - path segments
 * @returns {Array} every value found, arrays flattened, nulls dropped
 */
function valuesAt(doc, source) {
  let level = [doc];

  for (const key of source) {
    level = flatten(level).filter(value => typeof value === 'object' && key in value).map(value => value[key]);
  }

  return flatten(level);
}

/**
 * Flattens nested arrays and drops null and undefined.
 *
 * @param {Array} values - values that may contain arrays
 * @returns {Array} leaf values
 */
function flatten(values) {
  const out = [];

  values.forEach(value => {
    if (Array.isArray(value)) {
      out.push(...flatten(value));
    } else if (value !== null && value !== undefined) {
      out.push(value);
    }
  });

  return out;
}

/**
 * Folds characters to ASCII as Lucene's ASCIIFoldingFilter does, by its own table (ascii-folding.js): accented and
 * special Latin letters, and some symbols and punctuation. A Greek or Cyrillic letter keeps its accent.
 *
 * @param {string} value - any string
 * @returns {string} the folded string
 */
function asciiFold(value) {
  return foldToAscii(value);
}

/**
 * Changes the case of a text one code point at a time, as Lucene's lowercase and uppercase filters do.
 *
 * @param {string} text - any string
 * @param {boolean} upper - true to raise, false to lower
 * @returns {string} the text
 */
function changeCase(text, upper) {
  return [...text].map(char => {
    const mapped = upper ? char.toUpperCase() : char.toLowerCase();

    return [...mapped].length === 1 ? mapped : (upper ? SIMPLE_UPPER : SIMPLE_LOWER)[char] || char;
  }).join('');
}

/**
 * Lowercases a text as Lucene's LowerCaseFilter does, one code point at a time (`ΟΣ` is `οσ`).
 *
 * @param {string} text - any string
 * @returns {string} the lowercase text
 */
function lowerCase(text) {
  return changeCase(String(text), false);
}

/**
 * Whether normalizeKeyword applies every step of a normalizer: no character filters, and only `lowercase`,
 * `uppercase` and `asciifolding`.
 *
 * @param {Object} normalizer - `{ filter, char_filter }`
 * @returns {boolean} true when the engine normalizes exactly as Elasticsearch does
 */
function canNormalize(normalizer) {
  const charFilters = [].concat(normalizer.char_filter || []);

  return !normalizer.unresolved && !charFilters.length && [].concat(normalizer.filter || []).every(filter => NORMALIZER_FILTERS.includes(filter));
}

/**
 * Applies a keyword normalizer's filters, in order.
 *
 * @param {*} value - a keyword value
 * @param {Object} normalizer - `{ filter: ['asciifolding', 'lowercase'] }`
 * @returns {string} the normalized keyword
 */
function normalizeKeyword(value, normalizer) {
  return (normalizer && normalizer.filter || []).reduce((text, filter) => {
    if (filter === 'lowercase') {
      return changeCase(text, false);
    }

    if (filter === 'uppercase') {
      return changeCase(text, true);
    }

    if (filter === 'asciifolding') {
      return asciiFold(text);
    }

    return text;
  }, keywordOf(value));
}

/**
 * Turns a leaf into the keyword Elasticsearch indexes for it.
 *
 * @param {*} value - a string, number or boolean
 * @returns {string} the keyword
 */
function keywordOf(value) {
  return typeof value === 'string' ? value : String(value);
}

/**
 * Parses an ISO 8601 date the way Elasticsearch's `strict_date_optional_time` does; no zone means UTC.
 *
 * @param {string} value - the date string
 * @param {boolean} [roundUp] - read time fields the value leaves out as their last value (23:59:59.999), as
 *   Elasticsearch reads a `gt` or `lte` bound
 * @returns {number|null} epoch milliseconds, or null when it is not a valid date
 */
function parseIsoDate(value, roundUp = false) {
  const match = ISO_DATE.exec(value);

  if (!match) {
    return null;
  }

  const missing = roundUp ? ['23', '59', '59', 999] : ['00', '00', '00', 0];
  const [, year, month = '01', day = '01', hour = missing[0], minute = missing[1], second = missing[2], fraction, zone] = match;
  const parts = [year, month, day, hour, minute, second].map(Number);
  const millis = fraction === undefined ? missing[3] : Number(`${fraction}000`.slice(0, 3));
  const utc = Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3], parts[4], parts[5], millis);

  return isRealDate(parts, utc) ? utc - zoneOffsetMs(zone) : null;
}

/**
 * Whether a date's parts name a real moment. Date.UTC rolls 2024-02-30 over to March; Elasticsearch rejects it.
 *
 * @param {number[]} parts - year, month, day, hour, minute, second
 * @param {number} utc - Date.UTC of those parts
 * @returns {boolean} true when nothing rolled over
 */
function isRealDate(parts, utc) {
  const check = new Date(utc);

  return check.getUTCFullYear() === parts[0] && check.getUTCMonth() === parts[1] - 1 && check.getUTCDate() === parts[2]
    && parts[3] <= 23 && parts[4] <= 59 && parts[5] <= 59;
}

/**
 * Reads a zone designator.
 *
 * @param {string} [zone] - `Z`, `+05:00`, `-0400`, `+02` or nothing
 * @returns {number} the offset east of UTC, in milliseconds
 */
function zoneOffsetMs(zone) {
  if (!zone || zone === 'Z') {
    return 0;
  }

  const sign = zone[0] === '-' ? -1 : 1;
  const digits = zone.slice(1).replace(':', '');
  const hours = Number(digits.slice(0, 2));
  const minutes = Number(digits.slice(2) || 0);

  return sign * (hours * 60 + minutes) * 60000;
}

/**
 * Whether the engine reads every date a format allows exactly as Elasticsearch does: each of its `||` alternatives is
 * `strict_date_optional_time`, `epoch_millis`, `epoch_second`, `yyyy` or `yyyy-MM-dd`. No format means Elasticsearch's
 * default, `strict_date_optional_time||epoch_millis`.
 *
 * @param {string|null} [format] - a mapping's or a query's format
 * @returns {boolean} true when the engine reads it
 */
function canReadFormat(format) {
  return !format || String(format).split('||').every(name => READABLE_FORMATS.includes(name.trim()));
}

/**
 * Reads a date value with a mapping's format, defaulting to Elasticsearch's `strict_date_optional_time||epoch_millis`,
 * and says whether an epoch format read it: an epoch is an instant, which no time zone shifts. Besides ISO dates it
 * knows `epoch_millis`, `epoch_second`, `yyyy` and `yyyy-MM-dd`; any other format reads as ISO. A number reads as its
 * text, as Elasticsearch reads it.
 *
 * @param {*} value - a string, number or Date
 * @param {string} [format] - e.g. `epoch_millis` or `yyyy-MM-dd||yyyy`
 * @param {boolean} [roundUp] - read time fields the value leaves out as their last value, as for a `gt` or `lte` bound
 * @returns {Object|null} `{ time, epoch }`: epoch milliseconds, and whether an epoch format read them; null when
 *   unparseable
 */
function readDate(value, format, roundUp = false) {
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? null : { time: value.getTime(), epoch: true };
  }

  if (value === null || value === undefined || value === '' || typeof value === 'boolean') {
    return null;
  }

  const text = String(value).trim();
  const formats = (format || 'strict_date_optional_time||epoch_millis').split('||').map(name => name.trim());

  for (const name of formats) {
    const parsed = parseWithFormat(text, name, roundUp);

    if (parsed !== null) {
      return { time: parsed, epoch: name.startsWith('epoch_') };
    }
  }

  return null;
}

/**
 * Parses a date value; see readDate.
 *
 * @param {*} value - a string, number or Date
 * @param {string} [format] - e.g. `epoch_millis` or `yyyy-MM-dd||yyyy`
 * @param {boolean} [roundUp] - read time fields the value leaves out as their last value, as for a `gt` or `lte` bound
 * @returns {number|null} epoch milliseconds, or null when unparseable
 */
function parseDate(value, format, roundUp = false) {
  const read = readDate(value, format, roundUp);

  return read ? read.time : null;
}

/**
 * Reads an epoch value as Elasticsearch 6.8's EpochTimeParser does: Java's BigDecimal of the text, decimals and
 * scientific notation included, truncated toward zero to a long (`1700000000000.5` is 1700000000000), and for
 * epoch_second truncated before it becomes milliseconds; Java's long arithmetic wraps, as it does there. A positive
 * value with more than 19 digits before its point (16 for seconds) is refused, as there. A time a JavaScript number
 * doesn't hold exactly, past the year 285,000, is left unread.
 *
 * @param {string} text - the value
 * @param {boolean} seconds - true for epoch_second
 * @returns {number|null} epoch milliseconds, or null
 */
function parseEpoch(text, seconds) {
  const match = EPOCH.exec(text);

  // BigDecimal holds its exponent in an int.
  if (!match || !`${match[2]}${match[3] || ''}` || epochTooLong(text, seconds) || Math.abs(Number(match[4] || 0)) > 2147483647) {
    return null;
  }

  const millis = BigInt.asIntN(64, BigInt.asIntN(64, epochWhole(match)) * (seconds ? 1000n : 1n));

  return millis >= -BigInt(Number.MAX_SAFE_INTEGER) && millis <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(millis) : null;
}

/**
 * Whether Elasticsearch's epoch parser refuses a value as too long: positive, with more than 19 characters before its
 * point (16 for seconds), a sign included.
 *
 * @param {string} text - the value
 * @param {boolean} seconds - true for epoch_second
 * @returns {boolean} true when refused
 */
function epochTooLong(text, seconds) {
  const dot = text.indexOf('.');

  return !text.startsWith('-') && (dot === -1 ? text.length : dot) > (seconds ? 16 : 19);
}

/**
 * The whole part of a value EPOCH matched, truncated toward zero, as BigDecimal.longValue takes it before it wraps to
 * 64 bits: 10^64 is a multiple of 2^64, so a long keeps 0 of anything that large, and a fraction under 1 is 0.
 *
 * @param {Array} match - from EPOCH
 * @returns {bigint} the whole part, or 0 where a long would keep nothing of it
 */
function epochWhole(match) {
  const digits = `${match[2]}${match[3] || ''}`;
  const exponent = Number(match[4] || 0) - (match[3] || '').length;
  let whole = 0n;

  if (exponent >= 0 && exponent < 64) {
    whole = BigInt(digits) * 10n ** BigInt(exponent);
  } else if (exponent < 0 && -exponent <= digits.length) {
    whole = BigInt(digits) / 10n ** BigInt(-exponent);
  }

  return match[1] === '-' ? -whole : whole;
}

/**
 * Parses with one named or pattern format.
 *
 * @param {string} text - the value as a string
 * @param {string} format - one format name or pattern
 * @param {boolean} roundUp - read time fields the text leaves out as their last value
 * @returns {number|null} epoch milliseconds, or null
 */
function parseWithFormat(text, format, roundUp) {
  if (format === 'epoch_millis' || format === 'epoch_second') {
    return parseEpoch(text, format === 'epoch_second');
  }

  if (format === 'yyyy') {
    return /^\d{1,4}$/.test(text) ? startOfYear(Number(text)) + (roundUp ? DAY_MS - 1 : 0) : null;
  }

  if (format === 'yyyy-MM-dd') {
    return /^\d{4}-\d{2}-\d{2}$/.test(text) ? parseIsoDate(text, roundUp) : null;
  }

  return parseIsoDate(text, roundUp);
}

/**
 * January 1st of a year, UTC. setUTCFullYear because Date.UTC maps years 0-99 to 1900-1999.
 *
 * @param {number} year - any year
 * @returns {number} epoch milliseconds
 */
function startOfYear(year) {
  const date = new Date(Date.UTC(2000, 0, 1));

  date.setUTCFullYear(year);

  return date.getTime();
}

/**
 * Precomputes what the translator needs from a document that plain SQL on `doc` cannot do well: every mapped date
 * as epoch milliseconds and every normalized keyword subfield's normalized values.
 *
 * @param {Object} derived - the index's `{ dates, normalized }` (catalog.derivedFields); a date marked `all` keeps every
 *   date, any other its first
 * @param {Object} doc - the `_source`
 * @returns {Object} field -> value: a number (dates) or an array of strings (normalized keywords)
 */
function computeNorm(derived, doc) {
  const { dates, normalized } = derived;
  const norm = {};

  dates.forEach(({ field, source, format, all }) => {
    const parsed = valuesAt(doc, source).map(value => parseDate(value, format)).filter(value => value !== null);

    if (parsed.length) {
      norm[field] = all ? parsed : parsed[0];
    }
  });

  // ignore_above measures a value before it is normalized, in UTF-16 units as Java does (so does JavaScript).
  normalized.forEach(({ field, source, normalizer, ignoreAbove }) => {
    const values = valuesAt(doc, source)
      .filter(value => typeof value !== 'object' && (ignoreAbove === undefined || keywordOf(value).length <= ignoreAbove))
      .map(value => normalizeKeyword(value, normalizer));

    if (values.length) {
      norm[field] = values;
    }
  });

  return norm;
}

/**
 * The date fields keeping one date that hold several in a document, so the writer can say a field needs declaring.
 *
 * @param {Object} derived - the index's `{ dates }`
 * @param {Object} doc - the `_source`
 * @returns {string[]} the fields
 */
function extraDates(derived, doc) {
  return derived.dates
    .filter(({ source, format, all }) => !all && valuesAt(doc, source).filter(value => parseDate(value, format) !== null).length > 1)
    .map(({ field }) => field);
}

module.exports.valuesAt = valuesAt;
module.exports.flatten = flatten;
module.exports.asciiFold = asciiFold;
module.exports.normalizeKeyword = normalizeKeyword;
module.exports.lowerCase = lowerCase;
module.exports.canNormalize = canNormalize;
module.exports.keywordOf = keywordOf;
module.exports.parseIsoDate = parseIsoDate;
module.exports.readDate = readDate;
module.exports.canReadFormat = canReadFormat;
module.exports.parseDate = parseDate;
module.exports.computeNorm = computeNorm;
module.exports.extraDates = extraDates;
