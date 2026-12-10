// getTransactionObject's consistency fix (_verifyTransactionDataConsistency):
// a transaction whose outputs and inputs are out of step with it gets them
// put back in step, stored on SQLite and on MySQL alike, and the node keeps
// running. The fix's dates (stable_date, double_spend_date) are unix seconds
// in the object; before node-147 they reached updateTransactionOutput as
// numbers: on MySQL getTime() threw out of an async callback and ended the
// node, on SQLite the fix was silently lost; and SQLite's
// updateTransactionInput with no date wrote "SET, status = ?", so the
// inputs' fix was lost too. Run on the Starlink mini through
// ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
require('../setup');
const {test, before} = require('node:test');
const assert         = require('node:assert');
const database       = require('../../database/database').default;
const {Database}     = require('../../database/database');
const {SHARD_ZERO_NAME} = require('../../core/config/config');
const Transaction    = require('../../database/repositories/transaction').default;
const TransactionMysql = require('../../database/repositories/mysql/transaction').default;
const {sameAfter, fixture} = require('./equal');

// how long the fix, which runs after getTransactionObject answers, may take
const FIX_WAIT_MS = 15000;

let made;
const seen = {};

function shardZeroOf(own) {
    const zero = new own.constructor(own.addressRepository.database);
    zero.setNormalizationRepository(own.normalizationRepository);
    zero.setAddressRepository(own.addressRepository);
    return zero;
}

function rowsOf(own) {
    if (own instanceof TransactionMysql) {
        return (sql, parameters) => own.database.query(sql, parameters);
    }
    return (sql, parameters) => new Promise((resolve, reject) => own.database.all(sql, parameters, (err, rows) => err ? reject(err) : resolve(rows)));
}

/**
 * runs fn while the node's database is this copy's shard zero and shard, with
 * the node's own applyShards (async.mapSeries, as a running node has it)
 */
async function withShards(own, zero, fn) {
    const saved  = {applyShards: database.applyShards, getRepository: database.getRepository};
    const shards = {[SHARD_ZERO_NAME]: zero, [made.ledger.shardID]: own};
    database.getRepository = function(name, shardID) {
        return name === 'transaction' ? shards[shardID || SHARD_ZERO_NAME] : saved.getRepository.call(this, name, shardID);
    };
    database.applyShards   = (func, orderBy, limit, shardID) => Database.prototype.applyShards.call({shards}, func, orderBy, limit, shardID);
    try {
        return await fn();
    }
    finally {
        Object.assign(database, saved);
    }
}

before(async() => {
    made = await fixture();
    /**
     * puts transactionID's outputs and inputs out of step with it (status and
     * stability), reads its object as a node does, and waits for the fix to
     * reach the rows; throws if the fix does not land or anything went
     * uncaught on the way
     */
    Transaction.prototype.testConsistencyFix = async function(transactionID) {
        const engine = this instanceof TransactionMysql ? 'mysql' : 'sqlite';
        const rows   = rowsOf(this);
        const [tx]   = await rows('SELECT status, is_stable, stable_date FROM `transaction` WHERE transaction_id = ?', [transactionID]);
        assert.ok(tx.stable_date, `${transactionID} is stable in the fixture`);
        const otherStatus = tx.status === 2 ? 1 : 2;
        await rows('UPDATE transaction_output SET status = ?, is_stable = 0, stable_date = NULL WHERE transaction_id = ?', [otherStatus, transactionID]);
        await rows('UPDATE transaction_input SET status = ? WHERE transaction_id = ?', [otherStatus, transactionID]);
        this.clearTransactionObjectCache(transactionID);

        const uncaught = [];
        const onError  = err => uncaught.push(err);
        process.on('uncaughtException', onError);
        process.on('unhandledRejection', onError);
        const started = Date.now();
        try {
            await withShards(this, shardZeroOf(this), async() => {
                const object = await this.getTransactionObject(transactionID);
                assert.ok(object, `${transactionID} is read`);
                assert.ok(object.transaction_output_list.every(output => output.status === tx.status), 'the object answered is in step');
                for (;;) {
                    const outputs = await rows('SELECT status, is_stable, stable_date FROM transaction_output WHERE transaction_id = ?', [transactionID]);
                    const inputs  = await rows('SELECT status FROM transaction_input WHERE transaction_id = ?', [transactionID]);
                    const inStep  = outputs.every(output => Number(output.status) === Number(tx.status) && Number(output.is_stable) === 1 && Number(output.stable_date) === Number(tx.stable_date))
                                    && inputs.every(input => Number(input.status) === Number(tx.status));
                    if (inStep || uncaught.length > 0 || Date.now() - started > FIX_WAIT_MS) {
                        seen[engine] = {transactionID, outputs: outputs.length, inputs: inputs.length, inStep, ms: Date.now() - started, uncaught: uncaught.map(err => `${err && (err.stack || err)}`.split('\n')[0]), rows: {tx, outputs, inputs}};
                        break;
                    }
                    await new Promise(resolve => setTimeout(resolve, 100));
                }
            });
        }
        finally {
            process.off('uncaughtException', onError);
            process.off('unhandledRejection', onError);
        }
        assert.deepStrictEqual(seen[engine].uncaught, [], `${engine}: nothing went uncaught while the fix ran`);
        assert.ok(seen[engine].inStep, `${engine}: the fix reached the rows within ${FIX_WAIT_MS} ms: ${JSON.stringify(seen[engine].rows)}`);
    };
});

// a transaction of the fixture's shard, stable, spent and a parent
async function fixtureTransaction() {
    const sqlite3  = require('sqlite3');
    const ledgerDB = new sqlite3.Database(made.sqlite.shards[made.ledger.shardID], sqlite3.OPEN_READONLY);
    return new Promise((resolve, reject) => ledgerDB.get('SELECT transaction_id FROM `transaction` ORDER BY transaction_date LIMIT 1 OFFSET 1000', (err, row) => ledgerDB.close(() => err ? reject(err) : resolve(row.transaction_id))));
}

test('getTransactionObject\'s consistency fix stores the stable date and status on SQLite and on MySQL alike, and the node keeps running', async(t) => {
    const transactionID = await fixtureTransaction();
    const rows          = await sameAfter('transaction', 'testConsistencyFix', [transactionID], ['transaction_output', 'transaction_input']);
    for (const engine of ['sqlite', 'mysql']) {
        const s = seen[engine];
        t.diagnostic(`${engine}: ${s.transactionID}'s ${s.outputs} outputs and ${s.inputs} inputs put back in step in ${s.ms} ms, nothing uncaught`);
    }
    const outputs = rows.transaction_output.filter(row => row.transaction_id === transactionID);
    assert.ok(outputs.length > 0 && outputs.every(row => row.is_stable === 1 && row.stable_date), 'the stable date is stored');
});

test('a value that is not a Date makes MySQL\'s updates reject, never throw', async(t) => {
    await fixture();
    const calls = [
        ['updateTransactionOutput', ['x', 0, undefined, 1767225600]],
        ['updateTransactionInput', ['x', 0, 1767225600]],
        ['updateAllTransactionInput', ['x', 1767225600]],
        ['updateAllTransactionOutput', ['x', undefined, 1767225600]]
    ];
    for (const [method, args] of calls) {
        let answer;
        assert.doesNotThrow(() => {
            answer = TransactionMysql.prototype[method].apply({database: {query: () => Promise.resolve()}}, args);
        }, `${method} does not throw`);
        await assert.rejects(answer, TypeError, `${method} rejects`);
    }
    t.diagnostic(`MySQL ${calls.map(([method]) => method).join(', ')}: a number for a date rejects into the caller's handling (as on SQLite), never thrown`);
});
