'use strict';

const path = require('path');
const { readMappings } = require('../../lib/mappings');

const MAPPINGS = readMappings(path.join(__dirname, 'mappings'));

/**
 * The example site the tests use: articles with stored columns, authors with a full-text column, and products with
 * none.
 *
 * @returns {Object} index name -> options, as a site passes them to create()
 */
function indices() {
  return {
    articles: {
      mapping: MAPPINGS.articles,
      singleValued: ['site', 'subsite', 'canonicalUrl', 'pageUri', 'code'],
      columns: [
        'date', 'publishTime', 'site', 'subsite', 'canonicalUrl', 'pageUri', 'tags', 'normalizedTags', 'syndicatedUrl',
        { field: 'syndicatedUrl', as: 'exists' }, 'authors.normalized', 'secondaryAttribution.normalized',
        { field: 'crosspost', as: 'flags' }, { field: 'feeds', as: 'flags' }, 'code', 'codes', { field: 'codes', as: 'exists' }, 'headline'
      ],
      arrayPrefix: false,
      termLists: ['tags'],
      wordLists: ['headline', 'tags', 'authors.normalized'],
      indexedFlags: ['featureTypes'],
      multiValuedDates: ['eventDates']
    },
    authors: {
      mapping: MAPPINGS.authors,
      columns: ['name']
    },
    products: {
      mapping: MAPPINGS.products,
      singleValued: ['pageUri']
    }
  };
}

/**
 * The same indices with no stored columns declared, so the translator reads every field from the document.
 *
 * @returns {Object} index name -> options
 */
function withoutColumns() {
  const plain = indices();

  Object.keys(plain).forEach(name => {
    plain[name] = Object.assign({}, plain[name], { columns: [] });
  });

  return plain;
}

module.exports.MAPPINGS = MAPPINGS;
module.exports.MIGRATIONS = path.join(__dirname, 'migrations');
module.exports.indices = indices;
module.exports.withoutColumns = withoutColumns;
