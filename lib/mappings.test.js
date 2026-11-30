'use strict';

const expect = require('chai').expect;
const path = require('path');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);
const { MAPPINGS } = require('../test/fixtures/indices');

const ARTICLES = lib.compile(MAPPINGS.articles);
const PRODUCTS = lib.compile(MAPPINGS.products);

describe(dirname, () => {
  describe(filename, () => {
    describe('readMappings', () => {
      it('reads YAML and JSON mapping files by index name', () => {
        const all = lib.readMappings(path.join(__dirname, '../test/fixtures/mappings'));

        expect(Object.keys(all)).to.eql(['articles', 'authors', 'products']);
        expect(all.articles._doc.properties.tags).to.eql({ type: 'keyword' });
        expect(all.products._doc.properties.snapshots.type).to.equal('nested');
      });
    });

    describe('compile', () => {
      it('reads a mapping file, a full index body or bare properties', () => {
        const body = { settings: { index: { analysis: { normalizer: { n: { filter: ['lowercase'] } } } } },
          mappings: { _doc: { dynamic: false, properties: { a: { type: 'keyword' } } } } };

        expect(lib.compile(body)).to.eql({ properties: { a: { type: 'keyword' } }, dynamic: false, enabled: true,
          normalizers: { n: { filter: ['lowercase'] } }, analyzers: {}, copyTargets: [], templates: [], sourceLimit: null,
          ignoreMalformed: false, coerce: true });
        expect(lib.compile({ _doc: { enabled: false, properties: {} } }).enabled).to.equal(false);
        expect(lib.compile({ properties: { a: { type: 'text' } } }).properties).to.eql({ a: { type: 'text' } });
        expect(ARTICLES.normalizers.folded.filter).to.eql(['asciifolding', 'lowercase']);
      });

      it('reads ignore_malformed from the field, else from the index setting however it is written', () => {
        const flat = lib.compile({ settings: { 'index.mapping.ignore_malformed': true }, _doc: { properties: {
          price: { type: 'integer' }, strict: { type: 'integer', ignore_malformed: false }, address: { type: 'ip' } } } });
        const nested = lib.compile({ settings: { index: { mapping: { ignore_malformed: 'true' } } }, _doc: { properties: {} } });
        const unprefixed = lib.compile({ settings: { mapping: { ignore_malformed: true } }, _doc: { properties: {} } });
        const own = lib.compile({ properties: { price: { type: 'integer', ignore_malformed: true }, address: { type: 'ip' } } });

        expect([flat, nested, unprefixed, own].map(mapping => mapping.ignoreMalformed)).to.eql([true, true, true, false]);
        expect(lib.resolveField(flat, 'price').ignoreMalformed).to.equal(true);
        // Only numbers, dates, ip and geo fields take the setting.
        expect(lib.resolveField(lib.compile({ settings: { 'index.mapping.ignore_malformed': true }, _doc: { properties: {
          body: { type: 'text' }, tag: { type: 'keyword' } } } }), 'tag').ignoreMalformed).to.equal(false);
        expect(lib.resolveField(flat, 'strict').ignoreMalformed).to.equal(false);
        expect(lib.resolveField(own, 'price').ignoreMalformed).to.equal(true);
        // An ip that leaves out malformed values notes none of them, which the package can't tell from good ones.
        expect(lib.resolveField(flat, 'address').existence).to.equal(null);
        expect(lib.resolveField(own, 'address').existence).to.equal('value');
      });

      it('marks a number that leaves out what it would coerce: coerce off and malformed values ignored, each by field or index', () => {
        const strict = lib.compile({ settings: { index: { mapping: { coerce: false, ignore_malformed: true } } }, _doc: { properties: {
          count: { type: 'integer' }, lenient: { type: 'integer', coerce: true }, kept: { type: 'integer', ignore_malformed: false },
          tag: { type: 'keyword' } } } });
        const own = lib.compile({ properties: { count: { type: 'double', coerce: 'false', ignore_malformed: true }, plain: { type: 'double', coerce: false } } });

        expect(['count', 'lenient', 'kept', 'tag'].map(field => lib.resolveField(strict, field).dropsUncoerced)).to.eql([true, false, false, false]);
        expect(['count', 'plain'].map(field => lib.resolveField(own, field).dropsUncoerced)).to.eql([true, false]);
      });

      it('reads whether the mapping turns off or filters the _source Elasticsearch stores', () => {
        expect(lib.compile({ _doc: { _source: { enabled: false } } }).sourceLimit).to.equal('disabled');
        expect(lib.compile({ _doc: { _source: { enabled: 'false', excludes: ['note'] } } }).sourceLimit).to.equal('disabled');
        expect(lib.compile({ _doc: { _source: { excludes: ['note'] } } }).sourceLimit).to.equal('filtered');
        expect(lib.compile({ _doc: { _source: { includes: 'title' } } }).sourceLimit).to.equal('filtered');
        expect(lib.compile({ _doc: { _source: { enabled: true, includes: [], excludes: [] } } }).sourceLimit).to.equal(null);
      });
    });

    describe('resolveField', () => {
      it('names mapped kinds', () => {
        expect(lib.resolveField(ARTICLES, 'tags')).to.include({ kind: 'keyword' });
        expect(lib.resolveField(ARTICLES, 'teaser')).to.include({ kind: 'text' });
        expect(lib.resolveField(ARTICLES, 'date')).to.include({ kind: 'date' });
        expect(lib.resolveField(ARTICLES, 'wordCount')).to.include({ kind: 'number' });
        expect(lib.resolveField(ARTICLES, 'hasAudio')).to.include({ kind: 'boolean' });
        expect(lib.resolveField(ARTICLES, '_id')).to.include({ kind: 'id' });
        expect(lib.resolveField(PRODUCTS, 'location')).to.include({ kind: 'geo' });
      });

      it('carries the mapping type and a keyword\'s ignore_above', () => {
        expect(lib.resolveField(ARTICLES, 'wordCount')).to.include({ kind: 'number', type: 'integer' });
        expect(lib.resolveField(ARTICLES, 'codes')).to.include({ kind: 'keyword', ignoreAbove: 4 });
        expect(lib.resolveField(ARTICLES, 'authors.normalized')).to.include({ type: 'keyword' });
        expect(lib.resolveField(ARTICLES, 'tags').ignoreAbove).to.equal(undefined);
        expect(lib.resolveField(lib.compile({ properties: { odd: { type: 'keyword', ignore_above: 'lots' } } }), 'odd').ignoreAbove)
          .to.equal(undefined);
      });

      it('leaves a disabled object and everything in it unmapped, as Elasticsearch indexes none of it', () => {
        const off = lib.compile({ _doc: { enabled: false, properties: { tags: { type: 'keyword' } } } });

        expect(lib.resolveField(ARTICLES, 'extra')).to.eql({ kind: 'unmapped', source: ['extra'] });
        expect(lib.resolveField(ARTICLES, 'extra.note')).to.eql({ kind: 'unmapped', source: ['extra', 'note'] });
        expect(lib.resolveField(off, 'tags')).to.eql({ kind: 'unmapped', source: ['tags'] });
        expect(lib.resolveField(off, '_id')).to.include({ kind: 'id' });
        expect(lib.derivedFields(off)).to.eql({ dates: [], normalized: [] });
      });

      it('marks a field a dynamic template may map, by its name and path, as Elasticsearch matches templates', () => {
        const mapping = lib.compile({ _doc: { dynamic_templates: [
          { labels: { match: 'label_*', mapping: { type: 'keyword', normalizer: 'lowercase' } } },
          { meta: { path_match: 'meta.*', path_unmatch: 'meta.raw', match_mapping_type: 'string', mapping: { type: 'keyword' } } },
          { codes: { match_pattern: 'regex', match: '^code_\\d+$', mapping: { type: 'long' } } }
        ], properties: { meta: { properties: { raw: { type: 'keyword' } } }, flags: { dynamic: true }, plain: { dynamic: false } } } });

        expect(mapping.templates).to.have.length(3);
        expect(lib.resolveField(mapping, 'label_category')).to.eql({ kind: 'templated', source: ['label_category'] });
        expect(lib.resolveField(mapping, 'label_x.inner')).to.include({ kind: 'templated' });
        expect(lib.resolveField(mapping, 'code_12')).to.include({ kind: 'templated' });
        expect(lib.resolveField(mapping, 'code_x')).to.include({ kind: 'dynamic' });
        expect(lib.resolveField(mapping, 'meta.note')).to.include({ kind: 'templated' });
        expect(lib.resolveField(mapping, 'meta.raw')).to.include({ kind: 'keyword' });
        expect(lib.resolveField(mapping, 'other.note')).to.include({ kind: 'dynamic' });
        expect(lib.resolveField(mapping, 'plain.label_x')).to.include({ kind: 'unmapped' });
        expect(lib.resolveField(mapping, 'flags')).to.include({ kind: 'object', templated: true });
      });

      it('describes any object, typed or not, with its children and their multi-fields', () => {
        const mapping = lib.compile({ properties: { meta: {}, flags: { dynamic: true },
          info: { properties: { code: { type: 'keyword', fields: { day: { type: 'date' } } }, note: { type: 'text' } } } } });

        expect(lib.resolveField(mapping, 'meta')).to.eql({ kind: 'object', source: ['meta'], dynamic: true, children: [], subfields: [],
          templated: false });
        expect(lib.resolveField(mapping, 'flags')).to.include({ kind: 'object', dynamic: true });
        expect(lib.resolveField(mapping, 'info')).to.include({ kind: 'object' });
        expect(lib.resolveField(mapping, 'info').children).to.eql(['code', 'note']);
        expect(lib.resolveField(mapping, 'info').subfields).to.eql(['code.day']);
      });

      it('marks the fields other fields copy_to, whose indexed values their own source doesn\'t hold', () => {
        const mapping = lib.compile({ properties: { first: { type: 'keyword', copy_to: 'all' }, last: { type: 'keyword', copy_to: ['all', 'info.names'] },
          all: { type: 'keyword' }, info: { properties: { names: { type: 'keyword' } } } } });

        expect(mapping.copyTargets).to.eql(['all', 'all', 'info.names']);
        expect(lib.resolveField(mapping, 'all')).to.eql({ kind: 'copied', source: ['all'] });
        expect(lib.resolveField(mapping, 'info.names')).to.include({ kind: 'copied' });
        expect(lib.resolveField(lib.compile({ properties: { first: { type: 'keyword', copy_to: 'all' },
          all: { type: 'text', fields: { raw: { type: 'keyword' } } } } }), 'all.raw')).to.include({ kind: 'copied' });
        expect(lib.resolveField(mapping, 'first')).to.include({ kind: 'keyword' });
      });

      it('carries whether Elasticsearch indexes a field and keeps its doc values', () => {
        const mapping = lib.compile({ properties: { hidden: { type: 'keyword', index: false }, plain: { type: 'keyword', doc_values: 'false' } } });

        expect(lib.resolveField(mapping, 'hidden')).to.include({ indexed: false, docValues: true });
        expect(lib.resolveField(mapping, 'plain')).to.include({ indexed: true, docValues: false });
      });

      it('names the analyzers other than standard a text field goes through, its own or the index\'s defaults', () => {
        const own = lib.compile({ properties: { body: { type: 'text', analyzer: 'english' }, plain: { type: 'text', analyzer: 'standard' } } });
        const defaults = lib.compile({ settings: { analysis: { analyzer: { default: { type: 'english' } } } },
          _doc: { properties: { body: { type: 'text' }, tags: { type: 'keyword' } } } });

        expect(lib.resolveField(own, 'body').analyzers).to.eql(['english']);
        expect(lib.resolveField(own, 'plain').analyzers).to.eql([]);
        expect(lib.resolveField(defaults, 'body').analyzers).to.eql(['default']);
        expect(lib.resolveField(defaults, 'tags').analyzers).to.eql([]);
      });

      it('reads a text field\'s position_increment_gap, 100 when it names none', () => {
        const mapping = lib.compile({ properties: { plain: { type: 'text' }, joined: { type: 'text', position_increment_gap: '0' }, tag: { type: 'keyword' } } });

        expect(['plain', 'joined', 'tag'].map(field => lib.resolveField(mapping, field).positionGap)).to.eql([100, 0, undefined]);
      });

      it('leaves out the index\'s default_search for a field that names an analyzer, which then searches with it', () => {
        // Elasticsearch 6.8 gives such a field its own analyzer as the search analyzer, ahead of default_search.
        const mapping = lib.compile({ settings: { analysis: { analyzer: { default_search: { type: 'english' } } } },
          _doc: { properties: { named: { type: 'text', analyzer: 'standard' }, unnamed: { type: 'text' } } } });

        expect(lib.resolveField(mapping, 'named').analyzers).to.eql([]);
        expect(lib.resolveField(mapping, 'unnamed').analyzers).to.eql(['default_search']);
      });

      it('reads a field alias as the field its path names, and refuses one that names an alias or goes deeper', () => {
        const mapping = lib.compile({ properties: {
          canonical: { type: 'keyword', fields: { folded: { type: 'keyword', normalizer: 'lowercase' } } },
          alternate: { type: 'alias', path: 'canonical' },
          meta: { properties: { folded: { type: 'alias', path: 'canonical.folded' } } },
          looped: { type: 'alias', path: 'alternate' }
        } });

        expect(lib.resolveField(mapping, 'alternate')).to.include({ kind: 'keyword', key: 'canonical' }).and.deep.include({ source: ['canonical'] });
        expect(lib.resolveField(mapping, 'meta.folded')).to.include({ kind: 'keyword', key: 'canonical.folded' })
          .and.deep.include({ source: ['canonical'] });
        expect(lib.resolveField(mapping, 'looped')).to.include({ kind: 'alias' });
        expect(lib.resolveField(mapping, 'alternate.x')).to.include({ kind: 'alias' });
      });

      it('carries a null_value, unless it is null', () => {
        const mapping = lib.compile({ properties: { status: { type: 'keyword', null_value: 'NONE' }, plain: { type: 'keyword', null_value: null } } });

        expect(lib.resolveField(mapping, 'status')).to.include({ nullValue: 'NONE' });
        expect(lib.resolveField(mapping, 'plain').nullValue).to.equal(undefined);
      });

      it('reads Elasticsearch\'s built-in lowercase normalizer, and marks a name nothing defines', () => {
        const mapping = lib.compile({ properties: { tag: { type: 'keyword', normalizer: 'lowercase' }, odd: { type: 'keyword', normalizer: 'mine' } } });

        expect(lib.resolveField(mapping, 'tag').normalizer).to.eql({ type: 'custom', filter: ['lowercase'] });
        expect(lib.resolveField(mapping, 'odd').normalizer).to.eql({ unresolved: 'mine' });
        expect(lib.resolveField(ARTICLES, 'edition').normalizer.filter).to.eql(['lowercase']);
      });

      it('reads a keyword field\'s own normalizer', () => {
        expect(lib.resolveField(ARTICLES, 'section').normalizer.filter).to.eql(['asciifolding', 'lowercase']);
        expect(lib.resolveField(ARTICLES, 'tags').normalizer).to.equal(null);
      });

      it('reads a normalized multi-field from its parent value', () => {
        const field = lib.resolveField(ARTICLES, 'authors.normalized');

        expect(field.kind).to.equal('keyword');
        expect(field.source).to.eql(['authors']);
        expect(field.normalizer.filter).to.eql(['asciifolding', 'lowercase']);
      });

      it('treats unlisted fields under a dynamic object as dynamic, and others as unmapped', () => {
        expect(lib.resolveField(ARTICLES, 'crosspost.sports')).to.eql({ kind: 'dynamic', source: ['crosspost', 'sports'] });
        expect(lib.resolveField(ARTICLES, 'slug')).to.eql({ kind: 'unmapped', source: ['slug'] });
        expect(lib.resolveField(ARTICLES, 'feeds')).to.include({ kind: 'object', dynamic: true });
      });

      it('flags nested fields, any path through them, and indices without a mapping', () => {
        expect(lib.resolveField(PRODUCTS, 'snapshots')).to.include({ kind: 'nested' });
        expect(lib.resolveField(PRODUCTS, 'snapshots.price')).to.eql({ kind: 'nested', source: ['snapshots', 'price'] });
        expect(lib.resolveField(null, 'x')).to.include({ kind: 'unknownIndex' });
      });
    });

    describe('derivedFields', () => {
      it('lists dates and normalized subfields, leaving nested fields out', () => {
        const derived = lib.derivedFields(ARTICLES);

        expect(derived.dates.map(date => date.field)).to.eql(['date', 'publishTime', 'modifiedAt', 'eventDates', 'code.day']);
        expect(derived.dates[4]).to.eql({ field: 'code.day', source: ['code'], format: 'yyyy-MM-dd' });
        expect(lib.resolveField(ARTICLES, 'code.day')).to.include({ kind: 'date', key: 'code.day' });
        expect(lib.resolveField(ARTICLES, 'date')).to.include({ key: 'date' });
        expect(derived.dates[2].format).to.equal('epoch_second');
        expect(derived.normalized.map(item => item.field)).to.eql(['authors.normalized', 'secondaryAttribution.normalized', 'section', 'label',
          'edition']);
        expect(derived.normalized[3].ignoreAbove).to.equal(4);
        expect(lib.derivedFields(PRODUCTS).dates.map(date => date.field)).to.eql(['date']);
        expect(lib.derivedFields(null)).to.eql({ dates: [], normalized: [] });
      });
    });
  });
});
