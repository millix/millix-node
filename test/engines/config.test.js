// The config repository's MySQL statements (database/repositories/mysql/config.js)
// give the same answer, or leave the same rows, as its SQLite ones, on the
// fixture. Run on the Starlink mini through ~/keel/rig/node-mysql.sh node.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
require('../../database/database');
const ConfigSqlite          = require('../../database/repositories/config').default;
const ConfigMysql           = require('../../database/repositories/mysql/config').default;
const {equal, sameAfter, fixture} = require('./equal');

// the fixture holds no config: these, planted by this test only, put two
// there on each engine before the method under test runs
const PLANTED    = ['selfTestWithConfig'];
const CONFIGS    = [['engine_test_cfg_id0', 'engine_test_one', '1', 'number'], ['engine_test_cfg_id1', 'engine_test_two', 'two', 'string']];
const ADD_CONFIG = 'INSERT INTO config (config_id, config_name, value, type) VALUES (?, ?, ?, ?)';

before(async() => {
    await fixture();
    const sqliteRun = (database, sql, parameters) => new Promise((resolve, reject) => database.run(sql, parameters, err => err ? reject(err) : resolve()));
    ConfigSqlite.prototype.selfTestWithConfig = function(method, ...args) {
        return CONFIGS.reduce((done, row) => done.then(() => sqliteRun(this.database, ADD_CONFIG, row)), Promise.resolve())
                      .then(() => this[method](...args));
    };
    ConfigMysql.prototype.selfTestWithConfig  = function(method, ...args) {
        return CONFIGS.reduce((done, row) => done.then(() => this.database.query(ADD_CONFIG, row)), Promise.resolve())
                      .then(() => this[method](...args));
    };
});

after(() => {
    for (const method of PLANTED) {
        delete ConfigSqlite.prototype[method];
        delete ConfigMysql.prototype[method];
    }
});

test('deleteAll deletes every config', async() => {
    const rows = await sameAfter('config', 'selfTestWithConfig', ['deleteAll'], ['config']);
    assert.strictEqual(rows.config.length, 0);
});

test('getConfig answers a config by its name', async() => {
    assert.strictEqual((await equal('config', 'selfTestWithConfig', 'getConfig', 'ENGINE_TEST_TWO')).config_name, 'ENGINE_TEST_TWO');
    assert.strictEqual(await equal('config', 'selfTestWithConfig', 'getConfig', 'NO_SUCH_CONFIG'), undefined);
});

test('get answers a config by the columns given', async() => {
    assert.strictEqual((await equal('config', 'selfTestWithConfig', 'get', {config_id: 'engine_test_cfg_id0'})).config_name, 'ENGINE_TEST_ONE');
    assert.strictEqual((await equal('config', 'selfTestWithConfig', 'get', {config_name: 'engine_test_two'})).config_id, 'engine_test_cfg_id1');
    assert.strictEqual(await equal('config', 'selfTestWithConfig', 'get', {config_id: 'no-such-config'}), undefined);
});
