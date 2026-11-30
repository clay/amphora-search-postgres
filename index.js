'use strict';

const engine = require('./lib/engine');
const mappings = require('./lib/mappings');
const settings = require('./lib/settings');
const translator = require('./lib/translator');

module.exports.create = engine.create;
module.exports.readMappings = mappings.readMappings;
module.exports.normalizeSettings = settings.normalize;
module.exports.Refusal = translator.Refusal;
module.exports.clay = require('./lib/clay');
