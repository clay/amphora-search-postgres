'use strict';

/**
 * Typo correction for `multi_match` with `fuzziness: AUTO` and `max_expansions: 1`, the way Elasticsearch picks a
 * spelling: a typed term stays as typed when the field holds it, and otherwise becomes the one closest word the field
 * holds. The reader looks the candidates up in search.words (lib/lists.js); this module measures and chooses.
 * Elasticsearch chooses per shard, so for a word only a few documents use it can differ from this.
 */

// Letters a typo usually brings in. Lowercase only: word lists hold lowercase words except for keyword values, where a
// capital in the query is the typo, and a substitution with the lowercase letter fixes it.
const ALPHABET = [...'abcdefghijklmnopqrstuvwxyz0123456789 \'-&.éèáàíìóòúùñöüçâêîôûäëïøåæœ'];

/**
 * The edits fuzziness AUTO allows a term: none up to 2 characters, one up to 5, two from 6.
 *
 * @param {string} term - an analyzed term
 * @returns {number} 0, 1 or 2
 */
function autoEdits(term) {
  const length = [...term].length;

  if (length < 3) {
    return 0;
  }

  return length < 6 ? 1 : 2;
}

/**
 * The edit distance Lucene's fuzzy query counts: insertions, deletions, substitutions and swaps of neighbors, one
 * edit each (optimal string alignment), over code points.
 *
 * @param {string} a - one string
 * @param {string} b - the other
 * @returns {number} the distance
 */
function editDistance(a, b) {
  const s = [...a];
  const t = [...b];
  let before = null;
  let previous = Array.from({ length: t.length + 1 }, (value, j) => j);

  for (let i = 1; i <= s.length; i++) {
    const row = [i];

    for (let j = 1; j <= t.length; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      const swap = i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1] ? before[j - 2] + 1 : Infinity;

      row.push(Math.min(previous[j] + 1, row[j - 1] + 1, previous[j - 1] + cost, swap));
    }
    before = previous;
    previous = row;
  }

  return previous[t.length];
}

/**
 * How Lucene ranks a spelling: one minus the edits over the shorter length, in single precision as Lucene does.
 *
 * @param {string} term - the typed term
 * @param {string} word - a word the field holds
 * @param {number} edits - their distance
 * @returns {number} the similarity, 1 for the term itself
 */
function similarity(term, word, edits) {
  return Math.fround(1 - Math.fround(edits / Math.min([...term].length, [...word].length)));
}

/**
 * Picks the spelling Elasticsearch would: the term itself when the field holds it, else the candidate within the edits
 * AUTO allows with the highest similarity, a tie going to the first in byte order.
 *
 * @param {string} term - the typed term
 * @param {string[]} candidates - words the field holds
 * @returns {string|null} the spelling, or null when no candidate is close enough
 */
function choose(term, candidates) {
  const limit = autoEdits(term);
  let best = null;

  for (const word of new Set(candidates)) {
    const edits = word === term ? 0 : editDistance(term, word);
    const score = edits <= limit ? similarity(term, word, edits) : -1;

    if (score >= 0 && (!best || score > best.score
      || score === best.score && Buffer.compare(Buffer.from(word), Buffer.from(best.word)) < 0)) {
      best = { word, score };
    }
  }

  return best && best.word;
}

/**
 * Every string one edit from a term: each deletion and swap of neighbors, and each substitution and insertion of a
 * letter typos bring in or of the term's own. A field holding one of these has a spelling one edit away, which
 * Elasticsearch prefers to any two edits away.
 *
 * @param {string} term - the typed term
 * @returns {string[]} the strings, without the term
 */
function oneEditAway(term) {
  const chars = [...term];
  const letters = [...new Set(ALPHABET.concat(chars))];
  const found = new Set();

  /**
   * The term with `skip` characters at `at` replaced by `middle`.
   *
   * @param {number} at - where
   * @param {number} skip - how many characters go
   * @param {string[]} middle - what comes in
   * @returns {string} the string
   */
  function around(at, skip, middle) {
    return chars.slice(0, at).concat(middle, chars.slice(at + skip)).join('');
  }

  chars.forEach((char, at) => {
    found.add(around(at, 1, []));
    if (at + 1 < chars.length) {
      found.add(around(at, 2, [chars[at + 1], char]));
    }
    letters.forEach(letter => found.add(around(at, 1, [letter])));
  });
  for (let at = 0; at <= chars.length; at++) {
    letters.forEach(letter => found.add(around(at, 0, [letter])));
  }
  found.delete(term);

  return [...found];
}

module.exports.autoEdits = autoEdits;
module.exports.editDistance = editDistance;
module.exports.similarity = similarity;
module.exports.choose = choose;
module.exports.oneEditAway = oneEditAway;
