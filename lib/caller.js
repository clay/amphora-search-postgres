'use strict';

/**
 * Names the code that made a query, so each component can be switched and measured on its own without passing its
 * name in. Read from the stack when the site's query helper calls `route`, before any await: the first
 * `components/<name>/` frame wins, then the first frame a site's own patterns label, else `unknown`.
 */

const path = require('path');

const COMPONENT = /[\\/]components[\\/]([^\\/]+)[\\/]/;
const SKIP = [
  /node_modules/,
  /^\s*at (new )?Promise/,
  /internal[\\/]/,
  new RegExp(`${path.dirname(__dirname).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\\\/]lib[\\\\/]`)
];
const STACK_DEPTH = 25;

/**
 * Captures a deeper stack than the default ten frames.
 *
 * @param {number} depth - frames to keep
 * @returns {string} the stack
 */
function capture(depth) {
  const limit = Error.stackTraceLimit;

  Error.stackTraceLimit = depth;
  try {
    return new Error().stack || '';
  } finally {
    Error.stackTraceLimit = limit;
  }
}

/**
 * Labels a frame with the first pattern that matches it.
 *
 * @param {string} line - one stack frame
 * @param {Object[]} frames - `{ pattern, label }`: the pattern's first group names the file
 * @returns {string|null} `<label>:<file>`, or null
 */
function labelOf(line, frames) {
  for (const { pattern, label } of frames) {
    const match = pattern.exec(line);

    if (match) {
      return `${label}:${match[1]}`;
    }
  }

  return null;
}

/**
 * Builds a caller detector.
 *
 * @param {Object} [options] - how to read the stack
 * @param {RegExp} [options.components] - matches a component's frame, its first group the component's name
 * @param {RegExp[]} [options.skip] - frames that are never the caller, such as the site's own query helper
 * @param {Object[]} [options.frames] - `{ pattern, label }` for other callers, e.g. `{ pattern:
 *   /[\\/]services[\\/]([\w.-]+?)(?:\.js)?:\d+:\d+/, label: 'service' }`
 * @param {number} [options.depth] - stack frames to read
 * @returns {Object} `{ fromStack }`
 */
function create({ components = COMPONENT, skip = [], frames = [], depth = STACK_DEPTH } = {}) {
  const skipped = SKIP.concat(skip);

  /**
   * Labels the caller of the current call.
   *
   * @param {string} [stack] - a stack trace, for tests
   * @returns {string} a component name, `<label>:<file>` from the site's frames, or `unknown`
   */
  function fromStack(stack) {
    const lines = (stack || capture(depth)).split('\n').slice(1);
    const component = components && lines.map(line => components.exec(line)).find(Boolean);

    if (component) {
      return component[1];
    }

    for (const line of lines) {
      const label = skipped.some(pattern => pattern.test(line)) ? null : labelOf(line, frames);

      if (label) {
        return label;
      }
    }

    return 'unknown';
  }

  return { fromStack };
}

module.exports.create = create;
