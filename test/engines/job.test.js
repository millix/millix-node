// database/repositories/mysql/job.js on the fixture: each method answers, or
// leaves the job engine's rows, as the SQLite repository does. Run on the
// Starlink mini through ~/keel/rig/node-mysql.sh job, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const {Database}            = require('../../database/database');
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
});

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
