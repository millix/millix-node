// The shard repository's MySQL statements (database/repositories/mysql/shard.js)
// give the same answer, or leave the same rows, as its SQLite ones, on the
// fixture. Run on the Starlink mini through ~/keel/rig/node-mysql.sh node.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
require('../../database/database');
const ShardSqlite           = require('../../database/repositories/shard').default;
const ShardMysql            = require('../../database/repositories/mysql/shard').default;
const {equal, sameAfter, fixture} = require('./equal');

// each engine's copy of the fixture names its own folder in schema_path
// (test/engines/equal.js): this, planted by this test only, gives the
// shards one path on both engines before the method under test runs
const PLANTED   = ['selfTestOnePath'];
const ONE_PATH  = 'UPDATE shard SET schema_path = ?';
const FIXED     = ['/engine/test/fixture/shard/'];

const NEW_SHARD = ['engine_test_shard_id', 'engine_test_shard', 'protocol', 'engine_test_schema', '/engine/test/', 1, 'engine_test_node', 1735689600, 'engine_test_signature'];
let made;

before(async() => {
    made = await fixture();
    ShardSqlite.prototype.selfTestOnePath = function(method, ...args) {
        return new Promise((resolve, reject) => this.database.run(ONE_PATH, FIXED, err => err ? reject(err) : resolve()))
            .then(() => this[method](...args));
    };
    ShardMysql.prototype.selfTestOnePath  = function(method, ...args) {
        return this.database.query(ONE_PATH, FIXED).then(() => this[method](...args));
    };
});

after(() => {
    for (const method of PLANTED) {
        delete ShardSqlite.prototype[method];
        delete ShardMysql.prototype[method];
    }
});

test('listShard lists the shards', async(t) => {
    const listed = await equal('shard', 'selfTestOnePath', 'listShard');
    t.diagnostic(`shards: ${listed.map(row => row.shard_id).join(', ')}`);
    assert.ok(listed.some(row => row.shard_id === made.ledger.shardID));
    assert.strictEqual((await equal('shard', 'selfTestOnePath', 'listShard', {is_required: 1}, 'shard_date desc, shard_id', 10)).length, listed.filter(row => row.is_required === 1).length);
});

test('addShard adds a shard, and refuses one there already', async() => {
    const rows = await sameAfter('shard', 'selfTestOnePath', ['addShard', ...NEW_SHARD], ['shard']);
    assert.ok(rows.shard.some(row => row.shard_id === NEW_SHARD[0]));
    await assert.rejects(sameAfter('shard', 'selfTestOnePath', ['addShard', made.ledger.shardID, ...NEW_SHARD.slice(1)], ['shard']), /failed/);
});

test('getShard answers one shard', async() => {
    assert.strictEqual((await equal('shard', 'selfTestOnePath', 'getShard', {shard_id: made.ledger.shardID})).shard_id, made.ledger.shardID);
    assert.strictEqual(await equal('shard', 'selfTestOnePath', 'getShard', {shard_id: 'no-such-shard'}), undefined);
});

test('updateShardRequired sets whether a shard is required', async() => {
    const rows = await sameAfter('shard', 'selfTestOnePath', ['updateShardRequired', made.ledger.shardID, 0], ['shard']);
    assert.strictEqual(rows.shard.find(row => row.shard_id === made.ledger.shardID).is_required, 0);
    await sameAfter('shard', 'selfTestOnePath', ['updateShardRequired', 'no-such-shard', 0], ['shard']);
});

