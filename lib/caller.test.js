'use strict';

const expect = require('chai').expect;
const path = require('path');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

// The way a site might label the rest of its code: plugins and services by file.
const SITE = {
  skip: [/[\\/]services[\\/]server[\\/]query(\.js)?:/],
  frames: [
    { pattern: /[\\/]plugins[\\/]([\w.-]+?)(?:\.js)?:\d+:\d+/, label: 'plugin' },
    { pattern: /[\\/]services[\\/][a-z-]+[\\/]([\w.-]+?)(?:\.js)?:\d+:\d+/, label: 'service' }
  ]
};

/**
 * A fake stack whose frames are these files.
 *
 * @param {string[]} files - paths, relative to the app or absolute
 * @returns {string} the stack
 */
function stack(files) {
  return ['Error'].concat(files.map((file, at) => `    at fn${at} (${path.isAbsolute(file) ? file : `/app/${file}`}:10:5)`)).join('\n');
}

describe(dirname, () => {
  describe(filename, () => {
    describe('fromStack', () => {
      const caller = lib.create(SITE);

      it('names the first component on the stack', () => {
        expect(caller.fromStack(stack([
          'services/server/query.js',
          'services/universal/recirculation.js',
          'components/article-list/model.js'
        ]))).to.equal('article-list');
      });

      it('falls back to the first frame the site labels, outside the frames it skips', () => {
        expect(caller.fromStack(stack(['services/server/query.js', 'plugins/mobile-feed.js']))).to.equal('plugin:mobile-feed');
        expect(caller.fromStack(stack(['services/server/query.js', 'services/server/top-stories.js']))).to.equal('service:top-stories');
      });

      it('never names its own frames or a dependency\'s', () => {
        expect(caller.fromStack(stack([path.join(__dirname, 'routing.js'), 'node_modules/services/x/y.js', 'plugins/feed.js'])))
          .to.equal('plugin:feed');
      });

      it('says unknown when nothing matches, and without frames names only components', () => {
        expect(caller.fromStack(stack(['node_modules/express/lib/router.js']))).to.equal('unknown');
        expect(lib.create().fromStack(stack(['plugins/feed.js']))).to.equal('unknown');
        expect(lib.create().fromStack(stack(['components/hero/model.js']))).to.equal('hero');
      });

      it('reads a real stack', () => {
        expect(caller.fromStack()).to.be.a('string');
      });
    });
  });
});
