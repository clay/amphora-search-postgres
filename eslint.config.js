'use strict';

const globals = require('globals');
const stylistic = require('@stylistic/eslint-plugin');
const jsdoc = require('eslint-plugin-jsdoc');

module.exports = [
  {
    ignores: ['node_modules/', 'coverage/']
  },
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'commonjs',
      globals: Object.assign({}, globals.node, globals.mocha)
    },
    plugins: {
      '@stylistic': stylistic,
      jsdoc
    },
    rules: {
      // best practices
      complexity: ['error', 14],
      'default-case': 'error',
      'guard-for-in': 'error',
      'no-self-compare': 'error',
      'no-throw-literal': 'error',
      'no-void': 'error',
      'vars-on-top': 'error',
      'max-depth': ['error', 4],
      'max-params': ['error', 4],
      'max-nested-callbacks': ['error', 5],
      'no-nested-ternary': 'error',
      'no-unneeded-ternary': 'warn',
      // variables
      'no-unused-vars': 'error',
      'no-undef': 'error',
      // one const per statement, named functions as declarations, arrows for inline callbacks
      'one-var': ['error', 'never'],
      'func-style': ['error', 'declaration'],
      // JSDoc on every named function
      'jsdoc/require-jsdoc': ['error', { require: { FunctionDeclaration: true } }],
      'jsdoc/require-description': ['error', { contexts: ['FunctionDeclaration'] }],
      'jsdoc/require-param': ['error', { checkDestructured: false }],
      'jsdoc/require-param-type': 'error',
      'jsdoc/require-param-description': 'error',
      'jsdoc/check-param-names': ['error', { checkDestructured: false }],
      'jsdoc/require-returns': 'error',
      'jsdoc/require-returns-type': 'error',
      'jsdoc/require-returns-description': 'error',
      // stylistic issues
      '@stylistic/arrow-spacing': ['error', { before: true, after: true }],
      '@stylistic/brace-style': ['error', '1tbs', { allowSingleLine: true }],
      '@stylistic/comma-style': ['error', 'last'],
      '@stylistic/eol-last': ['error', 'always'],
      '@stylistic/generator-star-spacing': ['error', 'before'],
      '@stylistic/indent': ['error', 2, { SwitchCase: 1 }],
      '@stylistic/keyword-spacing': 'error',
      '@stylistic/no-floating-decimal': 'warn',
      '@stylistic/no-multi-spaces': 'error',
      '@stylistic/no-trailing-spaces': 'error',
      '@stylistic/quote-props': ['error', 'as-needed'],
      '@stylistic/quotes': ['error', 'single', { avoidEscape: true }],
      '@stylistic/semi': ['error', 'always'],
      '@stylistic/space-before-blocks': ['error', 'always'],
      '@stylistic/space-before-function-paren': ['error', { anonymous: 'always', named: 'never', asyncArrow: 'always' }],
      '@stylistic/space-infix-ops': 'warn',
      '@stylistic/spaced-comment': ['error', 'always'],
      '@stylistic/wrap-iife': 'error'
    }
  }
];
