// test/engines/equal.js on the fixture: equal and sameAfter pass on a method
// both engines answer alike and fail on a planted difference. The methods are
// planted on the transaction repository by this test only. Run on the
// Starlink mini through ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const sqlite3               = require('sqlite3');
require('../../database/database');
const TransactionSqlite     = require('../../database/repositories/transaction').default;
const TransactionMysql      = require('../../database/repositories/mysql/transaction').default;
const {equal, sameAfter, fixture} = require('./equal');

const OUTPUTS = 'SELECT COUNT(*) AS output_count, SUM(amount) AS amount FROM transaction_output WHERE address_key_identifier = ?';
const PLANTED = ['selfTestOutputs', 'selfTestOutputsPlanted', 'selfTestUnstable', 'selfTestUnstablePlanted'];

let made, transactionID;

before(async() => {
    made          = await fixture();
    transactionID = await new Promise((resolve, reject) => {
        const database = new sqlite3.Database(made.sqlite.shards[made.ledger.shardID], sqlite3.OPEN_READONLY);
        database.get('SELECT transaction_id FROM `transaction` ORDER BY transaction_date DESC LIMIT 1', (err, row) => database.close(() => err ? reject(err) : resolve(row.transaction_id)));
    });
    // on SQLite, the statements as the node's SQLite repository sends them
    const sqliteGet = function(sql, parameters) {
        return new Promise((resolve, reject) => this.database.get(sql, parameters, (err, row) => err ? reject(err) : resolve(row)));
    };
    const sqliteRun = function(sql, parameters) {
        return new Promise((resolve, reject) => this.database.run(sql, parameters, err => err ? reject(err) : resolve()));
    };
    TransactionSqlite.prototype.selfTestOutputs         = function(key) {
        return sqliteGet.call(this, OUTPUTS, [key]);
    };
    TransactionSqlite.prototype.selfTestOutputsPlanted  = TransactionSqlite.prototype.selfTestOutputs;
    TransactionSqlite.prototype.selfTestUnstable        = function(id) {
        return sqliteRun.call(this, 'UPDATE `transaction` SET is_stable = 0, stable_date = NULL WHERE transaction_id = ?', [id]);
    };
    TransactionSqlite.prototype.selfTestUnstablePlanted = TransactionSqlite.prototype.selfTestUnstable;
    // on MySQL, the same written for MySQL, and each with a planted difference
    TransactionMysql.prototype.selfTestOutputs          = function(key) {
        return this.database.query(OUTPUTS, [key]).then(rows => rows[0]);
    };
    TransactionMysql.prototype.selfTestOutputsPlanted   = function(key) {
        return this.database.query(OUTPUTS + ' AND is_spent = 0', [key]).then(rows => rows[0]);
    };
    TransactionMysql.prototype.selfTestUnstable         = function(id) {
        return this.database.query('UPDATE `transaction` SET is_stable = 0, stable_date = NULL WHERE transaction_id = ?', [id]);
    };
    TransactionMysql.prototype.selfTestUnstablePlanted  = function(id) {
        return this.database.query('UPDATE `transaction` SET is_stable = 0, stable_date = NULL, status = 2 WHERE transaction_id = ?', [id]);
    };
});

after(() => {
    for (const method of PLANTED) {
        delete TransactionSqlite.prototype[method];
        delete TransactionMysql.prototype[method];
    }
});

test('equal passes when both engines answer alike', async(t) => {
    const answer = await equal({name: 'transaction', shard: 'shard_zero'}, 'selfTestOutputs', made.ledger.busyWallet);
    t.diagnostic(`the busy wallet's outputs in shard zero: ${JSON.stringify(answer)}`);
    assert.ok(answer.output_count > 0);
});

test('equal fails on a planted difference', async() => {
    await assert.rejects(equal({name: 'transaction', shard: 'shard_zero'}, 'selfTestOutputsPlanted', made.ledger.busyWallet), /answers differently on MySQL/);
});

test('sameAfter passes when both engines leave the same rows', async() => {
    const rows = await sameAfter('transaction', 'selfTestUnstable', [transactionID], ['transaction']);
    assert.strictEqual(rows.transaction.find(row => row.transaction_id === transactionID).is_stable, 0);
});

test('sameAfter fails on a planted difference', async() => {
    await assert.rejects(sameAfter('transaction', 'selfTestUnstablePlanted', [transactionID], ['transaction']), /leaves transaction differently on MySQL/);
});

test('each call runs on a fresh copy: the write above left the fixture as it was', async() => {
    await equal('transaction', 'selfTestOutputs', made.ledger.busyWallet);
    const rows = await sameAfter('transaction', 'selfTestOutputs', [made.ledger.busyWallet], ['transaction']);
    assert.strictEqual(rows.transaction.find(row => row.transaction_id === transactionID).is_stable, 1);
});
