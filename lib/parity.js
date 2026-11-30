'use strict';

/**
 * The parity report: how closely Postgres matches Elasticsearch for one index. Counts both sides, then takes the
 * newest documents from each side and looks them up on the other, comparing `_source` field by field. Time fields
 * stamped by different clocks count as equal within their slack (compare.js).
 */

const compare = require('./compare');
const sql = require('./sql');

const MAX_EXAMPLES = 10;

/**
 * Builds the report.
 *
 * @param {Object} options - what to compare
 * @param {Object} options.catalog - the site's indices
 * @param {string} options.index - logical index, e.g. `articles`
 * @param {Object} options.es - the Elasticsearch client (`search`, `mget`, `count`)
 * @param {Object} options.client - pg client
 * @param {number} [options.sample] - documents to take from each side
 * @param {string[]} [options.ignoreFields] - fields a copied environment's Elasticsearch documents may differ in;
 *   documents differing only in those count as `sameIgnoringFields`
 * @param {Object} [options.slack] - time field -> milliseconds they may differ by
 * @returns {Promise<Object>} the report
 */
async function report({ catalog, index, es, client, sample = 200, ignoreFields = [], slack = compare.DEFAULT_SLACK }) {
  const table = catalog.tableOf(index);

  if (!table) {
    throw new Error(`Index ${index} is not copied`);
  }

  const prefixedIndex = catalog.prefixed(index);
  const dateField = catalog.dateField(index);
  const sort = dateField ? [{ [dateField]: { order: 'desc' } }] : [];
  // The stored date column where the index declares one, so the sort uses its index.
  const orderBy = dateField ? `ORDER BY ${catalog.column(index, sql.date(dateField))} DESC NULLS LAST, d.id` : 'ORDER BY d.id';
  const [esCount, pgCount, esSample, pgSample] = await Promise.all([
    es.count({ index: prefixedIndex }).then(result => result.count),
    client.query(`SELECT count(*)::bigint AS total FROM ${table}`).then(result => Number(result.rows[0].total)),
    es.search({ index: prefixedIndex, type: '_doc', body: { size: sample, sort, query: { match_all: {} } } })
      .then(result => result.hits.hits),
    client.query(`SELECT d.id, d.doc FROM ${table} AS d ${orderBy} LIMIT $1`, [sample]).then(result => result.rows)
  ]);
  const pgForEs = await client.query(`SELECT id, doc FROM ${table} WHERE id = ANY($1::text[])`, [esSample.map(hit => hit._id)]);
  const pgById = new Map(pgForEs.rows.map(row => [row.id, row.doc]));
  const esForPg = pgSample.length
    ? await es.mget({ index: prefixedIndex, type: '_doc', body: { ids: pgSample.map(row => row.id) } })
    : { docs: [] };
  const foundInEs = new Set(esForPg.docs.filter(doc => doc.found).map(doc => doc._id));
  const result = {
    index,
    esCount,
    pgCount,
    sampled: esSample.length,
    same: 0,
    sameIgnoringFields: 0,
    ignoreFields,
    differ: 0,
    missingInPg: [],
    missingInEs: pgSample.filter(row => !foundInEs.has(row.id)).map(row => row.id).slice(0, MAX_EXAMPLES),
    missingInEsCount: pgSample.filter(row => !foundInEs.has(row.id)).length,
    missingInPgCount: 0,
    fieldDiffs: {},
    examples: []
  };

  esSample.forEach(hit => tally(result, hit, pgById, { ignoreFields, slack }));
  result.identicalShare = result.sampled ? Math.round(result.same / result.sampled * 10000) / 100 : null;

  return result;
}

/**
 * Counts one Elasticsearch document into the report.
 *
 * @param {Object} result - the report so far
 * @param {Object} hit - Elasticsearch's hit
 * @param {Map} pgById - Postgres's documents by id
 * @param {Object} options - `{ ignoreFields, slack }`
 */
function tally(result, hit, pgById, { ignoreFields, slack }) {
  if (!pgById.has(hit._id)) {
    result.missingInPgCount++;
    if (result.missingInPg.length < MAX_EXAMPLES) {
      result.missingInPg.push(hit._id);
    }

    return;
  }

  const diff = compare.differingFields(hit._source, pgById.get(hit._id), slack);

  if (!diff.length) {
    result.same++;

    return;
  }

  result.differ++;
  if (diff.every(field => ignoreFields.includes(field))) {
    result.sameIgnoringFields++;
  }
  diff.forEach(field => {
    result.fieldDiffs[field] = (result.fieldDiffs[field] || 0) + 1;
  });
  if (result.examples.length < MAX_EXAMPLES) {
    result.examples.push({
      id: hit._id,
      fields: diff.slice(0, 5),
      es: diff.slice(0, 3).map(field => ({ [field]: hit._source[field] })),
      pg: diff.slice(0, 3).map(field => ({ [field]: pgById.get(hit._id)[field] }))
    });
  }
}

module.exports.report = report;
