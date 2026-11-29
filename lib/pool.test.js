'use strict';

const expect = require('chai').expect;
const sinon = require('sinon');
const dirname = __dirname.split('/').pop();
const filename = __filename.split('/').pop().split('.').shift();
const lib = require('./' + filename);

/**
 * A driver shaped like `pg` that records what it was asked to open.
 *
 * @returns {Object} `{ Pool, Client, opened }`
 */
function fakeDriver() {
  const opened = [];

  /**
   * A pool that remembers its options.
   *
   * @param {Object} options - the pool's options
   */
  function Pool(options) {
    this.options = options;
    this.on = sinon.spy();
    this.end = sinon.spy(() => Promise.resolve());
    opened.push(this);
  }

  /**
   * A client that remembers its options.
   *
   * @param {Object} options - the client's options
   */
  function Client(options) {
    this.options = options;
    this.connect = sinon.spy(() => Promise.resolve());
    opened.push(this);
  }

  return { Pool, Client, opened };
}

describe(dirname, () => {
  describe(filename, () => {
    let pools;

    afterEach(() => pools && pools.end());

    it('passes only the connection settings given, and names each pool', () => {
      const driver = fakeDriver();

      pools = lib.create({ config: { host: 'db.local', port: 6543, readPool: 2, driver, applicationName: 'site-search' }, log: sinon.stub() });

      expect(pools.connection()).to.eql({ host: 'db.local', port: 6543 });
      expect(pools.readPool(1500).options).to.include({ host: 'db.local', max: 2, statement_timeout: 1500,
        application_name: 'site-search-read' });
      expect(pools.writePool().options).to.include({ max: 3, statement_timeout: 5000, application_name: 'site-search-write' });
    });

    it('refuses to build a pool or a client without a database', async () => {
      pools = lib.create({ config: {}, log: sinon.stub() });

      expect(pools.configured()).to.equal(false);
      expect(() => pools.writePool()).to.throw('No Postgres connection is configured');

      const error = await pools.connectClient('job', 1000).catch(err => err);

      expect(error.message).to.include('No Postgres connection is configured');
    });

    it('reuses a pool, and rebuilds the read pool when its timeout changes', () => {
      pools = lib.create({ config: { connectionString: 'postgres://db.local/site' }, log: sinon.stub() });

      const first = pools.readPool(1000);

      expect(pools.readPool(1000)).to.equal(first);
      expect(pools.readPool(2000)).to.not.equal(first);
      expect(pools.writePool()).to.equal(pools.writePool());
    });

    it('opens dedicated clients with their own timeout', async () => {
      const driver = fakeDriver();

      pools = lib.create({ config: { driver }, log: sinon.stub() });

      const client = await pools.connectClient('migrate', 9000);

      expect(client.options).to.include({ statement_timeout: 9000, application_name: 'amphora-search-postgres-migrate' });
      sinon.assert.calledOnce(client.connect);
    });

    it('logs an idle client error instead of crashing', () => {
      const driver = fakeDriver();
      const log = sinon.stub();

      pools = lib.create({ config: { driver }, log });
      pools.writePool().on.firstCall.args[1](new Error('connection reset'));

      sinon.assert.calledWith(log, 'warn', sinon.match('write idle client error'), { error: 'connection reset' });
    });
  });
});
