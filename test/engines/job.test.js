// database/repositories/mysql/job.js on the fixture: each method answers, or
// leaves the job engine's rows, as the SQLite repository does. Run on the
// Starlink mini through ~/keel/rig/node-mysql.sh job, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const {Database}            = require('../../database/database');
const Job                   = require('../../database/repositories/job').default;
const {equal, sameAfter, fixture} = require('./equal');

// a new row's id and date the same on both engines, so its rows compare
const ID   = 'jobtest0000000000000a';
const DATE = 1765238400;
let generateID;

before(async() => {
    await fixture();
    generateID          = Database.generateID;
    Database.generateID = () => ID;
});

after(() => {
    Database.generateID = generateID;
    delete Job.prototype.jobTestAnswer;
    delete Job.prototype.jobTestAfter;
    delete Job.prototype.jobTestSteps;
});

// planted by this test only, on both engines (JobMysql extends Job): what a
// method answers, a refusal included, so equal() compares a refusal too
Job.prototype.jobTestAnswer = function(method, ...args) {
    return this[method](...args).then(answer => ({answer}), err => ({refused: err === undefined ? 'nothing' : String(err.message || err)}));
};
// a read after a write on the same copy, so the read meets a row
Job.prototype.jobTestAfter = function([write, writeArgs], [read, readArgs]) {
    return this[write](...writeArgs).then(() => this.jobTestAnswer(read, ...readArgs));
};
// calls one after another on the same copy, so a later one meets the rows;
// answers what the last one answers
Job.prototype.jobTestSteps = async function(...steps) {
    let answer;
    for (const [method, args] of steps) {
        answer = await this.jobTestAnswer(method, ...args);
    }
    return answer;
};

// ---- node-099 ----

test('getObject', async() => {
    await equal('job', 'getObject', 'transaction');
    await equal('job', 'getObject', 'no_such_object');
});

test('addObject', async() => {
    await sameAfter('job', 'addObject', ['transaction_output', {object_type: 'table', create_date: DATE}], ['object']);
});

test('getJobObject', async() => {
    await equal('job', 'getJobObject', 'no_such_job', 'no_such_object');
});

// ---- node-100 ----

test('addJobObject', async() => {
    await sameAfter('job', 'addJobObject', ['jobtest_job', 'jobtest_object'], ['job_object']);
});

test('lockJobObject', async() => {
    await sameAfter('job', 'lockJobObject', ['jobtest_job'], ['job_object']);
});

test('unlockJobObject', async() => {
    await sameAfter('job', 'unlockJobObject', ['jobtest_job'], ['job_object']);
});

// ---- node-101 ----

test('addJobType', async() => {
    await sameAfter('job', 'addJobType', ['jobtest_type'], ['job_type']);
});

test('getJobTypeID', async() => {
    await equal('job', 'getJobTypeID', 'function');
    await equal('job', 'getJobTypeID', 'no_such_type');
});

test('addJobGroup', async() => {
    await sameAfter('job', 'addJobGroup', ['jobtest_group'], ['job_group']);
});

// ---- node-102 ----

test('getJobGroup', async() => {
    await equal('job', 'getJobGroup', 'no_such_group');
    await equal('job', 'jobTestAfter', ['addJobGroup', ['jobtest_group']], ['getJobGroup', ['jobtest_group']]);
});

test('addJobProcessor', async() => {
    await sameAfter('job', 'addJobProcessor', ['10.0.0.1', 10000, 'jobtest_user', 'jobtest_password'], ['job_processor']);
});

test('getJobProcessor', async() => {
    await equal('job', 'jobTestAnswer', 'getJobProcessor', 'no_such_address');
    await equal('job', 'jobTestAfter', ['addJobProcessor', ['10.0.0.1', 10000, 'jobtest_user', 'jobtest_password']], ['getJobProcessor', ['10.0.0.1']]);
});

// ---- node-103 ----

// a job as core/config/job.json gives one to the job engine
const JOB = ['jobtest_job', 'jobtest_processor', 'jobtest_group', 'jobtest_type', '{"module":"peer","function":"jobtest"}', 1, {timeout: 0, run_always: 1, run_every: 60000, run_delay: 0, create_date: DATE}];

test('getJobs', async() => {
    await equal('job', 'getJobs');
    await equal('job', 'jobTestAfter', ['addJob', JOB], ['getJobs', []]);
});

test('getJob', async() => {
    await equal('job', 'jobTestAnswer', 'getJob', 'no_such_job');
    await equal('job', 'jobTestAfter', ['addJob', JOB], ['getJob', ['jobtest_job']]);
});

test('addJob', async() => {
    await sameAfter('job', 'addJob', JOB, ['job']);
});

// ---- node-104 ----

test('getJobReadyToRun', async() => {
    await equal('job', 'getJobReadyToRun', 'jobtest_processor');
    await equal('job', 'jobTestAfter', ['addJob', JOB], ['getJobReadyToRun', ['jobtest_processor']]);
    // a job sharing an object with a locked job object is not ready
    const locked = await equal('job', 'jobTestSteps', ['addJob', JOB], ['addJobObject', [ID, 'jobtest_object']], ['lockJobObject', [ID]], ['getJobReadyToRun', ['jobtest_processor']]);
    assert.deepStrictEqual(locked, {answer: []});
});

test('updateJobProgressStatus', async() => {
    await sameAfter('job', 'jobTestSteps', [['addJob', JOB], ['updateJobProgressStatus', [ID, 1, {last_date_begin: DATE, last_response: 'jobtest'}]]], ['job']);
    // the job engine passes its dates as Date objects (ntp.now()): kept as
    // their milliseconds on both engines, as SQLite's driver binds them
    const rows = await sameAfter('job', 'jobTestSteps', [['addJob', JOB], ['updateJobProgressStatus', [ID, 1, {last_date_begin: new Date(DATE * 1000), last_date_end: new Date(DATE * 1000 + 1500)}]]], ['job']);
    const job  = rows.job.find(row => row.job_id === ID);
    assert.deepStrictEqual([job.last_date_begin, job.last_date_end], [DATE * 1000, DATE * 1000 + 1500]);
});

test('updateJobStatus', async() => {
    await sameAfter('job', 'jobTestSteps', [['addJob', JOB], ['updateJobStatus', [ID, 0]]], ['job']);
});

// ---- node-105 ----

test('resetAllJobProgress', async() => {
    await sameAfter('job', 'resetAllJobProgress', [], ['job']);
    await sameAfter('job', 'jobTestSteps', [['addJob', JOB], ['updateJobProgressStatus', [ID, 1, {}]], ['resetAllJobProgress', []]], ['job']);
});

test('resetAllJobObjectLock', async() => {
    await sameAfter('job', 'resetAllJobObjectLock', [], ['job_object']);
    await sameAfter('job', 'jobTestSteps', [['addJobObject', [ID, 'jobtest_object']], ['lockJobObject', [ID]], ['resetAllJobObjectLock', []]], ['job_object']);
});

// ---- node-107 (node-106's case, the procedure's first 3 statements, is in it) ----

test('cleanAll, by the procedure job_clean_all', async() => {
    const TABLES = ['job_group', 'job', 'object', 'job_type', 'job_processor', 'job_object'];
    await sameAfter('job', 'cleanAll', [], TABLES);
    const rows = await sameAfter('job', 'jobTestSteps', [['addObject', ['transaction', {object_type: 'table', create_date: DATE}]], ['addJobGroup', ['jobtest_group']], ['addJob', JOB], ['addJobType', ['jobtest_type']], ['addJobProcessor', ['10.0.0.1', 10000, 'jobtest_user', 'jobtest_password']], ['cleanAll', []]], TABLES);
    for (const table of ['job_group', 'job', 'object', 'job_type', 'job_processor']) {
        assert.strictEqual(rows[table].length, 0, `cleanAll leaves ${table} empty`);
    }
});
