'use strict';

/**
 * Reads Elasticsearch 6 mappings, as amphora-search keeps them, so the engine treats each field the way
 * Elasticsearch indexes it: exact keywords, analyzed text, dates, normalized subfields, dynamic objects, and fields
 * the mapping leaves out (`dynamic: false`), which no query can match.
 */

const fs = require('fs');
const path = require('path');
const yaml = require('js-yaml');

const TYPE = '_doc';
const INTEGERS = ['long', 'integer', 'short', 'byte'];
// Elasticsearch rounds these as it indexes them (to single or half precision, or to the scaling factor), which the
// engine does not reproduce.
const ROUNDED_NUMBERS = ['float', 'half_float', 'scaled_float'];
const NUMBERS = INTEGERS.concat(['double'], ROUNDED_NUMBERS);
const RANGES = ['integer_range', 'float_range', 'long_range', 'double_range', 'date_range', 'ip_range'];
// The types Elasticsearch 6.8 lets leave out a value it can't parse; the index's default reaches these only.
const MALFORMED_TYPES = NUMBERS.concat(['date', 'ip', 'geo_point', 'geo_shape']);
// The normalizer Elasticsearch defines itself, which a keyword may name without the settings defining it.
const BUILT_IN_NORMALIZERS = { lowercase: { type: 'custom', filter: ['lowercase'] } };

/**
 * Reads every mapping file in a folder, the way amphora-search finds them: one YAML or JSON file per index.
 *
 * @param {string} dir - the folder, e.g. a site's `search/mappings`
 * @returns {Object} index name -> the file's contents
 */
function readMappings(dir) {
  const loaded = {};

  fs.readdirSync(dir)
    .filter(file => /\.(ya?ml|json)$/.test(file))
    .sort()
    .forEach(file => {
      const text = fs.readFileSync(path.join(dir, file), 'utf8');

      loaded[file.replace(/\.(ya?ml|json)$/, '')] = (/\.json$/.test(file) ? JSON.parse(text) : yaml.load(text)) || {};
    });

  return loaded;
}

/**
 * Turns a mapping file's contents into what field resolution needs.
 *
 * @param {Object} raw - `{ settings, _doc: { dynamic, properties } }`, a full index body with `mappings`, or a bare
 *   `{ dynamic, properties }`
 * @returns {Object} `{ properties, dynamic, enabled, normalizers, analyzers, copyTargets, templates, sourceLimit,
 *   ignoreMalformed, coerce }`
 */
function compile(raw = {}) {
  const mappings = raw.mappings || raw;
  const body = mappings[TYPE] || (mappings.properties ? mappings : {});
  const settings = raw.settings || {};
  const analysis = settings.analysis || settings.index && settings.index.analysis || {};

  return {
    properties: body.properties || {},
    dynamic: body.dynamic,
    enabled: !disabled(body),
    normalizers: analysis.normalizer || {},
    analyzers: analysis.analyzer || {},
    copyTargets: copyTargetsOf(body.properties || {}),
    templates: [].concat(body.dynamic_templates || []).map(entry => Object.values(entry || {})[0] || {}),
    sourceLimit: sourceLimitOf(body._source),
    ignoreMalformed: isTrue(indexSetting(settings, 'mapping.ignore_malformed')),
    coerce: !isFalse(indexSetting(settings, 'mapping.coerce'))
  };
}

/**
 * An index setting, however a mapping file writes it: flattened (`index.mapping.ignore_malformed`), nested under
 * `index`, or without the `index.` prefix Elasticsearch adds.
 *
 * @param {Object} settings - the file's `settings`
 * @param {string} name - the setting without its `index.` prefix, e.g. `mapping.ignore_malformed`
 * @returns {*} its value, or undefined
 */
function indexSetting(settings, name) {
  const flat = {};

  /**
   * Flattens a settings object into dotted keys.
   *
   * @param {Object} node - settings, or part of them
   * @param {string} prefix - the dotted path so far
   */
  function walk(node, prefix) {
    Object.keys(node || {}).forEach(key => {
      const value = node[key];
      const path = prefix ? `${prefix}.${key}` : key;

      if (value && typeof value === 'object' && !Array.isArray(value)) {
        walk(value, path);
      } else {
        flat[path] = value;
      }
    });
  }

  walk(settings, '');

  return flat[`index.${name}`] !== undefined ? flat[`index.${name}`] : flat[name];
}

/**
 * How a mapping limits the `_source` Elasticsearch stores: not at all, or off (`enabled: false`), or filtered by
 * `includes` and `excludes`. Elasticsearch then answers with that source, and merges an update onto it, so what it
 * searches changes too; the copy keeps the whole document.
 *
 * @param {Object} [source] - the mapping's `_source`
 * @returns {string|null} `disabled`, `filtered`, or null when Elasticsearch stores the whole document
 */
function sourceLimitOf(source) {
  const setting = source || {};

  if (isFalse(setting.enabled)) {
    return 'disabled';
  }

  return [].concat(setting.includes || [], setting.excludes || []).length ? 'filtered' : null;
}

/**
 * Whether an object node indexes subfields it does not list. Elasticsearch inherits `dynamic` from the parent and
 * defaults to true.
 *
 * @param {Object} node - a mapping node
 * @param {boolean} inherited - the parent's setting
 * @returns {boolean} true when unlisted subfields are indexed
 */
function dynamicOf(node, inherited) {
  if (node.dynamic === undefined) {
    return inherited;
  }

  return node.dynamic === true || node.dynamic === 'true';
}

/**
 * Names the kind of a mapped leaf.
 *
 * @param {Object} node - a mapping node with a `type`
 * @returns {string} keyword, text, date, boolean, number, geo, nested or object
 */
function kindOf(node) {
  const type = node.type || 'object';

  if (NUMBERS.includes(type)) {
    return 'number';
  }

  if (type === 'geo_shape' || type === 'geo_point') {
    return 'geo';
  }

  return type;
}

/**
 * Describes how Elasticsearch indexes one field.
 *
 * @param {Object|null} mapping - from compile(), or null when the index has none
 * @param {string} field - a dotted path such as `tags`, `authors.normalized` or `flags.breaking`
 * @param {boolean} [throughAlias] - set when resolving an alias's target, which may not be another alias
 * @returns {Object} `{ kind, source, normalizer, format }`: `kind` is one of id, keyword, text, date, boolean,
 *   number, geo, nested, object, dynamic, unmapped, unknownIndex, alias (one the translator refuses), or another
 *   mapping type; `source` is the path of the value in `_source`
 */
function resolveField(mapping, field, throughAlias = false) {
  if (field === '_id') {
    return { kind: 'id', source: [] };
  }

  if (!mapping) {
    return { kind: 'unknownIndex', source: field.split('.') };
  }

  const parts = field.split('.');
  const source = [];
  let node = { properties: mapping.properties };
  let dynamic = dynamicOf(mapping, true);

  if (disabled(mapping)) {
    return { kind: 'unmapped', source: parts };
  }

  // Values copied in by other fields' copy_to are indexed here, and in the target's multi-fields, but held elsewhere in
  // the document. (Elasticsearch 6 ignores copy_to written on a multi-field itself.)
  if ((mapping.copyTargets || []).some(target => field === target || field.startsWith(`${target}.`))) {
    return { kind: 'copied', source: parts };
  }

  for (let at = 0; at < parts.length; at++) {
    const child = node.properties && node.properties[parts[at]];

    if (!child) {
      return unlisted({ mapping, node, parts, at, source, dynamic });
    }

    const end = endsAt({ mapping, child, parts, at, source, throughAlias });

    if (end) {
      return end;
    }

    source.push(parts[at]);
    dynamic = dynamicOf(child, dynamic);
    node = child;
  }

  return leaf(mapping, node, source, dynamic);
}

/**
 * Where a path ends at a property before its last segment would: inside a nested object, inside a disabled one, or at
 * a field alias, which is read as the field its `path` names, the way Elasticsearch runs every query on it (the
 * alias's own path holds nothing, and Elasticsearch requires that field to exist and not be an alias itself).
 *
 * @param {Object} where - `{ mapping, child, parts, at, source, throughAlias }`: the property and where it sits
 * @returns {Object|null} the field description, or null to go on down the path
 */
function endsAt({ mapping, child, parts, at, source, throughAlias }) {
  // A field inside a nested object is only reachable through a `nested` query, which the translator refuses.
  if (child.type === 'nested') {
    return { kind: 'nested', source: source.concat(parts.slice(at)) };
  }

  if (disabled(child)) {
    return { kind: 'unmapped', source: parts };
  }

  if (child.type !== 'alias') {
    return null;
  }

  return at === parts.length - 1 && !throughAlias && typeof child.path === 'string'
    ? resolveField(mapping, child.path, true)
    : { kind: 'alias', source: source.concat(parts.slice(at)) };
}

/**
 * Describes a path segment the mapping does not list as a property: a multi-field of the parent (such as
 * `authors.normalized`, which indexes the parent's value with its own type and normalizer), a dynamic field, or an
 * unmapped one.
 *
 * @param {Object} where - `{ mapping, node, parts, at, source, dynamic }`
 * @returns {Object} the field description
 */
function unlisted({ mapping, node, parts, at, source, dynamic }) {
  const sub = node.fields && node.fields[parts[at]];

  if (sub && at === parts.length - 1) {
    return describe(mapping, sub, source, source.concat(parts[at]).join('.'));
  }

  if (!dynamic) {
    return { kind: 'unmapped', source: parts };
  }

  // Elasticsearch maps a field it adds, and each object it adds on the way, by the first dynamic template matching it,
  // which the translator doesn't apply.
  const templated = parts.slice(at).some((name, offset) => (mapping.templates || []).some(template =>
    templateMayMap(template, name, parts.slice(0, at + offset + 1).join('.'), at + offset < parts.length - 1)));

  return { kind: templated ? 'templated' : 'dynamic', source: source.concat(parts.slice(at)) };
}

/**
 * Whether a dynamic template may map a field Elasticsearch adds: its `match` and `path_match` admit the field's name
 * and full path, and its `unmatch` and `path_unmatch` don't exclude them, as globs or, with `match_pattern: regex`, as
 * regular expressions (one JavaScript can't read counts as matching). An object on the way to the field is mapped only
 * by a template for objects or any type; the field's own type is unknown until a document holds it.
 *
 * @param {Object} template - a dynamic template's body
 * @param {string} name - the field's own name
 * @param {string} path - its full dotted path
 * @param {boolean} object - whether it is an object on the way to the queried field
 * @returns {boolean} true when the template may map it
 */
function templateMayMap(template, name, path, object) {
  const type = template.match_mapping_type;

  if (object && type !== undefined && type !== '*' && type !== 'object') {
    return false;
  }

  return patternMatches(template, template.match, name) !== false && patternMatches(template, template.path_match, path) !== false
    && patternMatches(template, template.unmatch, name) !== true && patternMatches(template, template.path_unmatch, path) !== true;
}

/**
 * Whether a template's pattern matches a whole name or path: a glob with `*`, or a regular expression.
 *
 * @param {Object} template - the template, for its `match_pattern`
 * @param {string} [pattern] - the pattern
 * @param {string} value - the name or path
 * @returns {boolean|null} whether it matches, or null without a pattern or when JavaScript can't read the expression
 */
function patternMatches(template, pattern, value) {
  if (pattern === undefined) {
    return null;
  }

  if (template.match_pattern !== 'regex') {
    return new RegExp(`^${String(pattern).split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`, 's').test(value);
  }

  try {
    return new RegExp(`^(?:${pattern})$`).test(value);
  } catch {
    return null;
  }
}

/**
 * Describes a mapped node.
 *
 * @param {Object} mapping - from compile(), for normalizers
 * @param {Object} node - the mapping node
 * @param {string[]} source - its path
 * @param {boolean} dynamic - whether unlisted children are indexed
 * @returns {Object} the field description
 */
function leaf(mapping, node, source, dynamic) {
  if (kindOf(node) === 'object') {
    const properties = node.properties || {};
    const children = Object.keys(properties);

    // A child's multi-fields are indexed beneath the object too. A dynamic template may map a child it doesn't list.
    return { kind: 'object', source, dynamic, children,
      subfields: children.flatMap(child => Object.keys(properties[child].fields || {}).map(sub => `${child}.${sub}`)),
      templated: dynamic && (mapping.templates || []).length > 0 };
  }

  return describe(mapping, node, source, source.join('.'));
}

/**
 * The fields other fields `copy_to`, by full dotted name: Elasticsearch indexes the copied values in them too, which
 * their own `_source` path doesn't hold.
 *
 * @param {Object} properties - a properties block
 * @returns {string[]} the target fields
 */
function copyTargetsOf(properties) {
  return Object.keys(properties).reduce((targets, name) => {
    const node = properties[name] || {};

    return targets.concat([].concat(node.copy_to || []), copyTargetsOf(node.properties || {}));
  }, []);
}

/**
 * Whether a mapping node, an object or the mapping type itself, is disabled (`enabled: false`): Elasticsearch keeps
 * its contents in `_source` but indexes none of them, so no query matches anything inside it.
 *
 * @param {Object} node - the mapping node
 * @returns {boolean} true when disabled
 */
function disabled(node) {
  return isFalse(node.enabled);
}

/**
 * Whether a mapping parameter is true, as Elasticsearch reads `true` or `"true"`.
 *
 * @param {*} value - the parameter
 * @returns {boolean} true when true
 */
function isTrue(value) {
  return value === true || value === 'true';
}

/**
 * Whether a mapping parameter is false, as Elasticsearch reads `false` or `"false"`.
 *
 * @param {*} value - the parameter
 * @returns {boolean} true when false
 */
function isFalse(value) {
  return value === false || value === 'false';
}

/**
 * Describes a leaf or a multi-field: its kind, how its values normalize, its date format, its mapping type (which
 * numbers truncate), its ignore_above (which keywords go unindexed), its null_value (what Elasticsearch indexes for an
 * explicit null), whether Elasticsearch indexes it (`index`) and keeps doc values to sort it by (`doc_values`), and
 * the analyzers other than `standard` its text goes through and the positions between its values, whether
 * Elasticsearch leaves out values it can't parse
 * (`ignoreMalformed`) or, for a number, the values it would have to coerce (`dropsUncoerced`), and for a type the
 * translator doesn't compare, whether it notes a value held (`existence`). Its `key` is its own dotted name, which the writer keeps
 * a date or normalized value under: a multi-field reads its parent's value but keeps its own.
 *
 * @param {Object} mapping - from compile(), for normalizers and analyzers
 * @param {Object} node - the field's mapping node
 * @param {string[]} source - the path of its value in `_source`
 * @param {string} key - the field's dotted name
 * @returns {Object} `{ kind, source, key, normalizer, format, type, ignoreAbove, nullValue, indexed, docValues,
 *   analyzers, positionGap, ignoreMalformed, dropsUncoerced, existence }`
 */
function describe(mapping, node, source, key) {
  return {
    kind: kindOf(node),
    source,
    key,
    normalizer: normalizerOf(mapping, node),
    format: node.format || null,
    type: node.type || null,
    ignoreAbove: limitOf(node),
    nullValue: node.null_value === null ? undefined : node.null_value,
    indexed: !isFalse(node.index),
    docValues: !isFalse(node.doc_values),
    analyzers: kindOf(node) === 'text' ? customAnalyzers(mapping, node) : [],
    positionGap: kindOf(node) === 'text' ? positionGapOf(node) : undefined,
    ignoreMalformed: ignoresMalformed(mapping, node),
    dropsUncoerced: dropsUncoerced(mapping, node),
    existence: existenceOf(mapping, node)
  };
}

/**
 * Whether a number field leaves out the values it would have to coerce: with `coerce: false` (on the field, or as the
 * index's default), Elasticsearch won't read a string or, for an integer type, a fraction (AbstractXContentParser),
 * and under ignore_malformed it keeps the document without them, where the engine reads them as numbers. Without
 * ignore_malformed it refuses the document, so a document Elasticsearch holds has no such value.
 *
 * @param {Object} mapping - from compile()
 * @param {Object} node - the field's mapping node
 * @returns {boolean} true when it does
 */
function dropsUncoerced(mapping, node) {
  const coerce = node.coerce === undefined ? mapping.coerce !== false : !isFalse(node.coerce);

  return kindOf(node) === 'number' && !coerce && ignoresMalformed(mapping, node);
}

/**
 * The positions Elasticsearch leaves between the values of a text field's array (`position_increment_gap`, 100 by
 * default), which decides whether a phrase can run from one value into the next.
 *
 * @param {Object} node - a text field's mapping node
 * @returns {number} the gap
 */
function positionGapOf(node) {
  return node.position_increment_gap === undefined ? 100 : Number(node.position_increment_gap);
}

/**
 * Whether Elasticsearch leaves out a value of the field it can't parse, keeping the document (`ignore_malformed`, set
 * on the field or as the index's default): a number, a date, an ip or a geo field then holds values in `_source` it
 * never noted. No other type takes the setting, so the index's default doesn't reach a text or keyword field.
 *
 * @param {Object} mapping - from compile()
 * @param {Object} node - the field's mapping node
 * @returns {boolean} true when it does
 */
function ignoresMalformed(mapping, node) {
  if (!MALFORMED_TYPES.includes(node.type)) {
    return false;
  }

  return node.ignore_malformed === undefined ? Boolean(mapping.ignoreMalformed) : isTrue(node.ignore_malformed);
}

/**
 * Whether Elasticsearch 6.8 notes that a field of a type the translator doesn't compare holds a value, which is what
 * `exists` matches: `value` when it notes every value present, `never` when it notes none, null for another type,
 * which the package doesn't know. From its mappers: an ip or a range notes a value it indexes, keeps doc values for
 * or stores, though an ip ignoring malformed values notes none of those, which the package can't tell apart; a
 * completion, every value; a token_count, a value it keeps doc values for (it indexes the count without noting the
 * field otherwise); a binary, a value it stores or keeps doc values for, neither of which it does by default.
 *
 * @param {Object} mapping - from compile()
 * @param {Object} node - the field's mapping node
 * @returns {string|null} `value`, `never` or null
 */
function existenceOf(mapping, node) {
  const indexed = !isFalse(node.index);
  const docValues = !isFalse(node.doc_values);
  const stored = isTrue(node.store);

  if (node.type === 'ip' || RANGES.includes(node.type)) {
    if (!indexed && !docValues && !stored) {
      return 'never';
    }

    return node.type === 'ip' && ignoresMalformed(mapping, node) ? null : 'value';
  }

  if (node.type === 'completion') {
    return 'value';
  }

  if (node.type === 'token_count') {
    return docValues ? 'value' : 'never';
  }

  if (node.type === 'binary') {
    return stored || isTrue(node.doc_values) ? 'value' : 'never';
  }

  return null;
}

/**
 * The analyzers other than `standard` a text field's values or queries may go through: the ones it names, or, when it
 * names no analyzer, the index's defaults (`default`, `default_search`, `default_search_quoted`). A field that names
 * an `analyzer` but no `search_analyzer` searches with that analyzer too: Elasticsearch 6.8 sets its search analyzers
 * from it when it reads the mapping (TypeParsers.parseTextField), and turns to the index's `default_search` only for a
 * field with no search analyzer of its own (QueryShardContext.getSearchAnalyzer).
 *
 * @param {Object} mapping - from compile()
 * @param {Object} node - the field's mapping node
 * @returns {string[]} analyzer names, empty when only `standard` applies
 */
function customAnalyzers(mapping, node) {
  const named = [node.analyzer, node.search_analyzer, node.search_quote_analyzer].filter(Boolean);
  const defaults = node.analyzer ? [] : ['default', 'default_search', 'default_search_quoted']
    .filter(name => (mapping.analyzers || {})[name]);

  return named.concat(defaults).filter(name => name !== 'standard');
}

/**
 * A keyword's ignore_above.
 *
 * @param {Object} node - the field's mapping node
 * @returns {number|undefined} the longest value Elasticsearch indexes, or undefined for no limit
 */
function limitOf(node) {
  const limit = Number(node.ignore_above);

  return node.ignore_above !== undefined && Number.isInteger(limit) && limit >= 0 ? limit : undefined;
}

/**
 * The normalizer a keyword field or subfield declares: the settings' definition, else Elasticsearch's built-in one of
 * that name. A name neither defines comes back `{ unresolved }`, which the engine cannot apply.
 *
 * @param {Object} mapping - from compile()
 * @param {Object} node - the field's mapping node
 * @returns {Object|null} the normalizer's definition, or null
 */
function normalizerOf(mapping, node) {
  if (!node.normalizer) {
    return null;
  }

  return mapping.normalizers[node.normalizer] || BUILT_IN_NORMALIZERS[node.normalizer] || { unresolved: node.normalizer };
}

/**
 * Lists every mapped date field and normalized keyword field or subfield, which the writer precomputes.
 *
 * @param {Object|null} mapping - from compile()
 * @returns {Object} `{ dates: [{ field, source, format }], normalized: [{ field, source, normalizer, ignoreAbove }] }`
 */
function derivedFields(mapping) {
  const dates = [];
  const normalized = [];

  /**
   * Walks a properties block.
   *
   * @param {Object} properties - the block
   * @param {string[]} prefix - the path so far
   */
  function walk(properties, prefix) {
    Object.keys(properties || {}).forEach(name => {
      const node = properties[name];
      const source = prefix.concat(name);

      if (node.type === 'nested' || disabled(node)) {
        return;
      }

      if (node.type === 'date') {
        dates.push({ field: source.join('.'), source, format: node.format || null });
      }

      if (node.normalizer) {
        normalized.push({ field: source.join('.'), source, normalizer: normalizerOf(mapping, node), ignoreAbove: limitOf(node) });
      }

      Object.keys(node.fields || {}).forEach(sub => {
        const field = node.fields[sub];

        // A date multi-field reads its parent's value, kept under its own name.
        if (field.type === 'date') {
          dates.push({ field: source.concat(sub).join('.'), source, format: field.format || null });
        }

        if (field.normalizer) {
          normalized.push({ field: source.concat(sub).join('.'), source, normalizer: normalizerOf(mapping, field), ignoreAbove: limitOf(field) });
        }
      });

      if (node.properties) {
        walk(node.properties, source);
      }
    });
  }

  if (mapping && !disabled(mapping)) {
    walk(mapping.properties, []);
  }

  return { dates, normalized };
}

module.exports.readMappings = readMappings;
module.exports.compile = compile;
module.exports.resolveField = resolveField;
module.exports.derivedFields = derivedFields;
module.exports.INTEGERS = INTEGERS;
module.exports.ROUNDED_NUMBERS = ROUNDED_NUMBERS;
