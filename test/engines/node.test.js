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
const PLANTED   = ['selfTestTypeTwice', 'selfTestGetAttribute'];
const ATTRIBUTE = {nodeID: 'engine_test_node', typeID: 'engine_test_type_id0', type: 'engine_test_attr', value: '{"a":1}'};
const ADD_TYPE  = 'INSERT INTO node_attribute_type (attribute_type_id, attribute_type) VALUES (?, ?)';
const ADD_VALUE = 'INSERT INTO node_attribute (node_id, attribute_type_id, value) VALUES (?, ?, ?)';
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
