// The node repository's MySQL statements (database/repositories/mysql/node.js)
// give the same answer, or leave the same rows, as its SQLite ones, on the
// fixture. Run on the Starlink mini through ~/keel/rig/node-mysql.sh node.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const cache                 = require('../../core/cache').default;
const {Database}            = require('../../database/database');
require('../../database/database');
const NodeSqlite            = require('../../database/repositories/node').default;
const NodeMysql             = require('../../database/repositories/mysql/node').default;
const {equal, sameAfter, fixture} = require('./equal');

// the fixture holds no node attributes: these, planted by this test only,
// put one there on each engine before the method under test runs
const PLANTED   = ['selfTestTypeTwice', 'selfTestGetAttribute', 'selfTestGetAttributeByID', 'selfTestAttributeTwice', 'selfTestStatistics', 'selfTestWithNodes', 'selfTestCheckup'];
const ATTRIBUTE = {nodeID: 'engine_test_node', typeID: 'engine_test_type_id0', type: 'engine_test_attr', value: '{"a":1}'};
const ADD_TYPE  = 'INSERT INTO node_attribute_type (attribute_type_id, attribute_type) VALUES (?, ?)';
const ADD_VALUE = 'INSERT INTO node_attribute (node_id, attribute_type_id, value) VALUES (?, ?, ?)';
const ADD_NODE  = 'INSERT INTO node (node_id, node_prefix, node_address, node_port, node_port_api, update_date) VALUES (?, ?, ?, ?, ?, ?)';
// nodes heard from 30 seconds, 30 minutes, 2 hours and 2 days ago
const NODE_AGES = [30, 1800, 7200, 172800];
const saved     = {};

before(async() => {
    await fixture();
    NodeSqlite.prototype.selfTestTypeTwice = function(type) {
        return this.addNodeAttributeType(type).then(() => this.addNodeAttributeType(type));
    };
    NodeMysql.prototype.selfTestTypeTwice  = NodeSqlite.prototype.selfTestTypeTwice;
    const sqliteRun = (database, sql, parameters) => new Promise((resolve, reject) => database.run(sql, parameters, err => err ? reject(err) : resolve()));
    NodeSqlite.prototype.selfTestGetAttribute = function(nodeID, type) {
        return sqliteRun(this.database, ADD_TYPE, [ATTRIBUTE.typeID, ATTRIBUTE.type])
            .then(() => sqliteRun(this.database, ADD_VALUE, [ATTRIBUTE.nodeID, ATTRIBUTE.typeID, ATTRIBUTE.value]))
            .then(() => this.getNodeAttribute(nodeID, type));
    };
    NodeMysql.prototype.selfTestGetAttribute  = function(nodeID, type) {
        return this.database.query(ADD_TYPE, [ATTRIBUTE.typeID, ATTRIBUTE.type])
                   .then(() => this.database.query(ADD_VALUE, [ATTRIBUTE.nodeID, ATTRIBUTE.typeID, ATTRIBUTE.value]))
                   .then(() => this.getNodeAttribute(nodeID, type));
    };
    NodeSqlite.prototype.selfTestGetAttributeByID = function(nodeID, typeID) {
        return sqliteRun(this.database, ADD_VALUE, [ATTRIBUTE.nodeID, ATTRIBUTE.typeID, ATTRIBUTE.value])
            .then(() => this.getNodeAttributeByAttributeID(nodeID, typeID));
    };
    NodeMysql.prototype.selfTestGetAttributeByID  = function(nodeID, typeID) {
        return this.database.query(ADD_VALUE, [ATTRIBUTE.nodeID, ATTRIBUTE.typeID, ATTRIBUTE.value])
                   .then(() => this.getNodeAttributeByAttributeID(nodeID, typeID));
    };
    NodeSqlite.prototype.selfTestAttributeTwice = function(nodeID, type, first, second) {
        return this.addNodeAttribute(nodeID, type, first).then(() => this.addNodeAttribute(nodeID, type, second));
    };
    NodeMysql.prototype.selfTestAttributeTwice  = NodeSqlite.prototype.selfTestAttributeTwice;
    const nodeRow = (age, i) => [`engine_test_node_${i}`, 'test', `10.0.0.${i}`, 10000, 5500, Math.floor(Date.now() / 1000) - age];
    NodeSqlite.prototype.selfTestStatistics = function() {
        return NODE_AGES.reduce((done, age, i) => done.then(() => sqliteRun(this.database, ADD_NODE, nodeRow(age, i))), Promise.resolve())
                        .then(() => this.getConnectionStatistics());
    };
    NodeMysql.prototype.selfTestStatistics  = function() {
        return NODE_AGES.reduce((done, age, i) => done.then(() => this.database.query(ADD_NODE, nodeRow(age, i))), Promise.resolve())
                        .then(() => this.getConnectionStatistics());
    };
    // the nodes above, the last one not active, each but the first with
    // the test attribute; then method(...args)
    const nodeStatements = () => [
        ...NODE_AGES.map((age, i) => [ADD_NODE, nodeRow(age, i)]),
        ['UPDATE node SET status = 0 WHERE node_id = ?', [`engine_test_node_${NODE_AGES.length - 1}`]],
        [ADD_TYPE, [ATTRIBUTE.typeID, ATTRIBUTE.type]],
        ...NODE_AGES.slice(1).map((age, i) => [ADD_VALUE, [`engine_test_node_${i + 1}`, ATTRIBUTE.typeID, `{"a":${i + 1}}`]])
    ];
    NodeSqlite.prototype.selfTestWithNodes = function(method, ...args) {
        return nodeStatements().reduce((done, [sql, parameters]) => done.then(() => sqliteRun(this.database, sql, parameters)), Promise.resolve())
                               .then(() => this[method](...args));
    };
    // an attribute of a type that is gone, then checkup
    NodeSqlite.prototype.selfTestCheckup = function() {
        return sqliteRun(this.database, ADD_VALUE, ['engine_test_node_1', 'engine_test_gone', '1']).then(() => this.checkup());
    };
    NodeMysql.prototype.selfTestCheckup  = function() {
        return this.database.query(ADD_VALUE, ['engine_test_node_1', 'engine_test_gone', '1']).then(() => this.checkup());
    };
    NodeMysql.prototype.selfTestWithNodes  = function(method, ...args) {
        return nodeStatements().reduce((done, [sql, parameters]) => done.then(() => this.database.query(sql, parameters)), Promise.resolve())
                               .then(() => this[method](...args));
    };
    // each engine's call reaches its database: the node's attribute type
    // cache would answer the second engine from the first one's call
    saved.getCacheItem    = cache.getCacheItem;
    cache.getCacheItem    = function(store, key) {
        return store === 'node_repository' ? null : saved.getCacheItem.call(this, store, key);
    };
    // a new type's id is the same on both engines
    saved.generateID      = Database.generateID;
    Database.generateID   = length => 'T'.repeat(length);
});

after(() => {
    for (const method of PLANTED) {
        delete NodeSqlite.prototype[method];
        delete NodeMysql.prototype[method];
    }
    cache.getCacheItem  = saved.getCacheItem;
    Database.generateID = saved.generateID;
});

test('addNodeAttributeType adds a new type', async() => {
    const rows = await sameAfter('node', 'addNodeAttributeType', ['engine_test_type'], ['node_attribute_type']);
    assert.ok(rows.node_attribute_type.some(row => row.attribute_type === 'engine_test_type'));
});

test('addNodeAttributeType answers a type already there', async() => {
    assert.strictEqual(await equal('node', 'selfTestTypeTwice', 'engine_test_type'), 'T'.repeat(20));
    await sameAfter('node', 'selfTestTypeTwice', ['engine_test_type'], ['node_attribute_type']);
});

test('getNodeAttribute answers a node\'s attribute', async() => {
    assert.strictEqual(await equal('node', 'selfTestGetAttribute', ATTRIBUTE.nodeID, ATTRIBUTE.type), ATTRIBUTE.value);
    assert.strictEqual(await equal('node', 'selfTestGetAttribute', 'no-such-node', ATTRIBUTE.type), undefined);
    assert.strictEqual(await equal('node', 'getNodeAttribute', ATTRIBUTE.nodeID, 'no-such-type'), undefined);
});

test('getNodeAttributeByAttributeID answers a node\'s attribute', async() => {
    assert.strictEqual(await equal('node', 'selfTestGetAttributeByID', ATTRIBUTE.nodeID, ATTRIBUTE.typeID), ATTRIBUTE.value);
    assert.strictEqual(await equal('node', 'selfTestGetAttributeByID', ATTRIBUTE.nodeID, 'no-such-type'), undefined);
});

test('addNodeAttribute adds a node\'s attribute, and replaces it', async() => {
    const tables = ['node_attribute', 'node_attribute_type'];
    const rows   = await sameAfter('node', 'addNodeAttribute', [ATTRIBUTE.nodeID, ATTRIBUTE.type, ATTRIBUTE.value], tables);
    assert.strictEqual(rows.node_attribute.find(row => row.node_id === ATTRIBUTE.nodeID).value, ATTRIBUTE.value);
    const replaced = await sameAfter('node', 'selfTestAttributeTwice', [ATTRIBUTE.nodeID, ATTRIBUTE.type, ATTRIBUTE.value, '{"a":2}'], tables);
    assert.deepStrictEqual(replaced.node_attribute.filter(row => row.node_id === ATTRIBUTE.nodeID).map(row => row.value), ['{"a":2}']);
});

test('getConnectionStatistics counts the nodes heard from in the last day, hour and minute', async() => {
    assert.deepStrictEqual({...await equal('node', 'getConnectionStatistics')}, {peer_connection_count_day: 0, peer_connection_count_hour: 0, peer_connection_count_minute: 0});
    const counts = await equal('node', 'selfTestStatistics');
    assert.deepStrictEqual([counts.peer_connection_count_day, counts.peer_connection_count_hour, counts.peer_connection_count_minute].map(Number), [3, 2, 1]);
});

test('listNodeAttribute lists the attributes of a type, of a node', async() => {
    const listed = await equal('node', 'selfTestWithNodes', 'listNodeAttribute', {attribute_type: ATTRIBUTE.type}, 'value desc', 2);
    assert.deepStrictEqual(listed.map(row => row.value), [{a: 3}, {a: 2}]);
    assert.strictEqual((await equal('node', 'selfTestWithNodes', 'listNodeAttribute', {attribute_type: ATTRIBUTE.type, node_id: 'engine_test_node_1'})).length, 1);
    await equal('node', 'selfTestWithNodes', 'listNodeAttribute', {node_id: 'engine_test_node_2', 'node_attribute.status': 1}, 'node_attribute.create_date desc', 1000);
});

test('listNodes lists the active nodes', async() => {
    assert.strictEqual((await equal('node', 'selfTestWithNodes', 'listNodes', {status: 1}, 'update_date desc', 1000)).length, NODE_AGES.length - 1);
    assert.strictEqual((await equal('node', 'selfTestWithNodes', 'listNodes', {status: 1, node_id: 'engine_test_node_2'}, 'RANDOM()', 1)).length, 1);
    await equal('node', 'selfTestWithNodes', 'listNodes');
});

test('getNode answers one node', async() => {
    assert.strictEqual((await equal('node', 'selfTestWithNodes', 'getNode', {node_id: 'engine_test_node_1', status: 1})).node_address, '10.0.0.1');
    assert.strictEqual(await equal('node', 'selfTestWithNodes', 'getNode', {node_id: `engine_test_node_${NODE_AGES.length - 1}`, status: 1}), undefined);
});

test('listNodesExtended lists every node with its attributes', async() => {
    assert.deepStrictEqual(await equal('node', 'listNodesExtended'), []);
    const listed = await equal('node', 'selfTestWithNodes', 'listNodesExtended');
    assert.strictEqual(listed.length, NODE_AGES.length);
    assert.strictEqual(listed.filter(row => row.attribute_type === ATTRIBUTE.type).length, NODE_AGES.length - 1);
});

test('addNode adds a node, updates one already there, and refuses one without an id', async() => {
    const node  = {node_prefix: 'wss://', node_address: '10.0.1.1', node_port: 10000, node_port_api: 5500, node_id: 'engine_test_node_new'};
    const added = await sameAfter('node', 'addNode', [node], ['node']);
    assert.strictEqual(added.node.find(row => row.node_id === node.node_id).status, 1);
    // node 1 of the planted nodes, given a new address, port API and status
    const updated = await sameAfter('node', 'selfTestWithNodes', ['addNode', {node_id: 'engine_test_node_1', node_address: '10.0.2.2', node_port_api: 6600, status: 2}], ['node']);
    const row     = updated.node.find(row => row.node_id === 'engine_test_node_1');
    assert.deepStrictEqual([row.node_address, row.node_port_api, row.status], ['10.0.2.2', 5500, 2]);
    await assert.rejects(sameAfter('node', 'addNode', [{...node, node_id: undefined}], ['node']), /failed/);
});

test('updateNode updates a node', async() => {
    const rows = await sameAfter('node', 'selfTestWithNodes', ['updateNode', {node_id: 'engine_test_node_2', node_address: '10.0.3.3', status: 2}], ['node']);
    const row  = rows.node.find(row => row.node_id === 'engine_test_node_2');
    assert.deepStrictEqual([row.node_address, row.status], ['10.0.3.3', 2]);
});

test('resetNodeState makes every node active', async() => {
    const rows = await sameAfter('node', 'selfTestWithNodes', ['resetNodeState'], ['node']);
    assert.ok(rows.node.length === NODE_AGES.length && rows.node.every(row => row.status === 1));
});

test('checkup deletes the attributes of a type that is gone', async() => {
    const rows = await sameAfter('node', 'selfTestWithNodes', ['selfTestCheckup'], ['node_attribute', 'node_attribute_type']);
    assert.deepStrictEqual(rows.node_attribute.map(row => row.attribute_type_id), Array(NODE_AGES.length - 1).fill(ATTRIBUTE.typeID));
});

