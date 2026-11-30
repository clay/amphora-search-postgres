'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

/**
 * Waits for work started in the background.
 *
 * @returns {Promise} resolves on the next turn
 */
function tick() {
  return new Promise(resolve => setImmediate(resolve));
}

describe(dirname, () => {
  describe(filename, () => {
    it('runs one job at a time', () => {
      const jobs = lib.create(sinon.stub());

      jobs.start('backfill', {}, () => new Promise(() => {}));

      expect(() => jobs.start('parity', {}, () => Promise.resolve())).to.throw('A backfill job is running');
    });

    it('keeps the result, its progress, or the error', async () => {
      const jobs = lib.create(sinon.stub());
      const done = jobs.start('parity', { index: 'articles' }, progress => {
        progress.read = 3;

        return Promise.resolve({ same: 3 });
      });

      await tick();
      expect(done).to.include({ state: 'done', kind: 'parity' });
      expect(done.result).to.eql({ same: 3 });
      expect(done.progress).to.eql({ read: 3 });

      const failed = jobs.start('backfill', {}, () => Promise.reject(new Error('no source')));

      await tick();
      expect(failed).to.include({ state: 'failed', error: 'no source' });
      expect(jobs.current()).to.equal(failed);
    });

    it('catches work that throws before it returns a promise', async () => {
      const jobs = lib.create(sinon.stub());
      const job = jobs.start('reconcile', {}, () => {
        throw new Error('bad options');
      });

      await tick();
      expect(job).to.include({ state: 'failed', error: 'bad options' });
    });
  });
});
