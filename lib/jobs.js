'use strict';

/**
 * Long admin jobs (backfills, parity reports, repair runs), one at a time per engine, kept until the next one starts
 * so their progress and result can be read back.
 */

/**
 * Builds the job tracker for one engine.
 *
 * @param {Function} log - `(level, message, data)`
 * @returns {Object} `{ start, current, reset }`
 */
function create(log) {
  let job = null;

  /**
   * Starts a background job, unless one is running.
   *
   * @param {string} kind - for the status
   * @param {Object} params - for the status
   * @param {Function} work - `(progress) => Promise<Object>`; `progress` is an object the work updates in place
   * @returns {Object} the job
   */
  function start(kind, params, work) {
    if (job && job.state === 'running') {
      throw Object.assign(new Error(`A ${job.kind} job is running`), { status: 409 });
    }

    const progress = {};
    const current = { kind, params, state: 'running', startedAt: new Date().toISOString(), progress, result: null, error: null };

    job = current;
    Promise.resolve()
      .then(() => work(progress))
      .then(result => {
        current.state = 'done';
        current.result = result;
      })
      .catch(err => {
        current.state = 'failed';
        current.error = err.message;
      })
      .finally(() => {
        current.finishedAt = new Date().toISOString();
        log('info', `[SEARCH][READ_MODEL][ADMIN] ${kind} job ${current.state}`, { params, error: current.error });
      });

    return current;
  }

  return {
    start,
    current: () => job,
    reset: () => {
      job = null;
    }
  };
}

module.exports.create = create;
