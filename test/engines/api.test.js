// The api repository's MySQL statements (database/repositories/mysql/api.js)
// leave the same rows as its SQLite ones, on the fixture. Run on the
// Starlink mini through ~/keel/rig/node-mysql.sh node.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, after} = require('node:test');
const assert        = require('node:assert');
require('../../database/database');
const ApiRepository = require('../../database/repositories/api').default;
const {equal, sameAfter} = require('./equal');

// the fixture holds no api: this, planted by this test only, adds one and
// then the one under test
ApiRepository.prototype.selfTestAddTwice = function(first, second) {
    return this.addAPI(first).then(() => this.addAPI(second));
};

// adds two, then takes the first out
ApiRepository.prototype.selfTestAddThenRemove = function(first, second) {
    return this.addAPI(first).then(() => this.addAPI(second)).then(() => this.removeAPI(first.id));
};

after(() => {
    delete ApiRepository.prototype.selfTestAddTwice;
    delete ApiRepository.prototype.selfTestAddThenRemove;
});

const API = {id: 'engineTestApi001', name: 'engine test', description: 'an api of the engine test', method: 'GET', version_released: '1.0.0', permission: '{"require_identity": true}', enable: true};

test('addAPI adds an api, and leaves one there already as it is', async(t) => {
    const rows = await sameAfter('api', 'addAPI', [API], ['api']);
    t.diagnostic(`${rows.api.length} apis`);
    const added = rows.api.find(row => row.api_id === API.id);
    assert.deepStrictEqual([added.name, added.status], [API.name, 1]);
    const again = await sameAfter('api', 'selfTestAddTwice', [API, {...API, name: 'renamed'}], ['api']);
    assert.deepStrictEqual(again.api.filter(row => row.api_id === API.id).map(row => row.name), [API.name]);
    await sameAfter('api', 'addAPI', [{...API, id: 'engineTestApi002', enable: false}], ['api']);
});

test('list answers every api, as SQLite does', async(t) => {
    const apis = await equal('api', 'list');
    t.diagnostic(`${apis.length} apis`);
});

test('removeAPI takes out the api of an id, and only it', async() => {
    const rows = await sameAfter('api', 'selfTestAddThenRemove', [API, {...API, id: 'engineTestApi003'}], ['api']);
    assert.deepStrictEqual(rows.api.filter(row => row.api_id.startsWith('engineTestApi')).map(row => row.api_id), ['engineTestApi003']);
});
