// The transaction repository's reading methods on MySQL
// (database/repositories/mysql/transaction-read.js) answer as the SQLite
// repository does, on the fixture. Run on the Starlink mini through
// ~/keel/rig/node-mysql.sh transaction-read, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert         = require('node:assert');
const sqlite3        = require('sqlite3');
require('../../database/database');
const TransactionSqlite = require('../../database/repositories/transaction').default;
const TransactionMysql  = require('../../database/repositories/mysql/transaction').default;
const {equal, fixture} = require('./equal');

// every output of the fixture is stable: to read unstable ones, a case first
// makes the busy wallet's later outputs unstable, by the same statement on
// both engines (planted on the repositories by this test only), then calls
// the method
const MAKE_UNSTABLE = 'UPDATE transaction_output SET is_stable = 0, stable_date = NULL WHERE address_key_identifier = ? AND create_date >= ?';

// the fixture's wallets hold their outputs in shard zero (the main database)
const SHARD_ZERO = {name: 'transaction', shard: 'shard_zero'};

let made, busyAddress, unstableFrom, recentFrom;

function sqliteGet(file, sql, parameters = []) {
    return new Promise((resolve, reject) => {
        const database = new sqlite3.Database(file, sqlite3.OPEN_READONLY);
        database.get(sql, parameters, (err, row) => database.close(() => err ? reject(err) : resolve(row)));
    });
}

before(async() => {
    made        = await fixture();
    // the busy wallet's address holding the most unspent outputs
    busyAddress = (await sqliteGet(made.sqlite.main,
        'SELECT address FROM transaction_output WHERE address_key_identifier = ? AND is_spent = 0 GROUP BY address ORDER BY COUNT(*) DESC, address LIMIT 1',
        [made.ledger.busyWallet])).address;
    // the busy wallet's outputs from the middle of its dates on
    unstableFrom = (await sqliteGet(made.sqlite.main,
        'SELECT (MIN(create_date) + MAX(create_date)) / 2 AS middle FROM transaction_output WHERE address_key_identifier = ?',
        [made.ledger.busyWallet])).middle;
    // the date after which 50 transactions pay the busy address
    recentFrom   = (await sqliteGet(made.sqlite.main,
        'SELECT DISTINCT t.transaction_date FROM transaction_output o JOIN `transaction` t ON t.transaction_id = o.transaction_id WHERE o.address = ? ORDER BY t.transaction_date DESC LIMIT 1 OFFSET 50',
        [busyAddress])).transaction_date;
    TransactionSqlite.prototype.selfTestUnstableThen = function(method, ...args) {
        return new Promise((resolve, reject) => this.database.run(MAKE_UNSTABLE, [made.ledger.busyWallet, unstableFrom], err => err ? reject(err) : resolve()))
            .then(() => this[method](...args));
    };
    // the planted statement is the test's, not the repository's: it is kept
    // out of the log the explain check reads
    TransactionMysql.prototype.selfTestUnstableThen  = async function(method, ...args) {
        const log = process.env.MILLIX_SQL_LOG;
        delete process.env.MILLIX_SQL_LOG;
        try {
            await this.database.query(MAKE_UNSTABLE, [made.ledger.busyWallet, unstableFrom]);
        }
        finally {
            if (log) {
                process.env.MILLIX_SQL_LOG = log;
            }
        }
        return this[method](...args);
    };
});

after(() => {
    delete TransactionSqlite.prototype.selfTestUnstableThen;
    delete TransactionMysql.prototype.selfTestUnstableThen;
});

test('getSuggestedNetworkFee', async(t) => {
    const fee     = await equal('transaction', 'getSuggestedNetworkFee', 0.5);
    const feeZero = await equal(SHARD_ZERO, 'getSuggestedNetworkFee', 0.25);
    t.diagnostic(`fee at 0.5: ${fee}; in shard zero at 0.25: ${feeZero}`);
    assert.ok(fee > 0 && feeZero > 0);
    assert.strictEqual(await equal('transaction', 'getSuggestedNetworkFee', 0), 0);
});

test('getWalletBalance', async(t) => {
    const stable  = await equal(SHARD_ZERO, 'getWalletBalance', made.ledger.busyWallet, true);
    const pending = await equal(SHARD_ZERO, 'getWalletBalance', made.ledger.busyWallet, false);
    t.diagnostic(`busy wallet: stable ${stable}, pending ${pending}`);
    assert.ok(stable > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'getWalletBalance', 'no-such-wallet', true), 0);
});

test('getAddressBalance', async(t) => {
    const stable  = await equal(SHARD_ZERO, 'getAddressBalance', busyAddress, true);
    const pending = await equal(SHARD_ZERO, 'getAddressBalance', busyAddress, false);
    t.diagnostic(`${busyAddress}: stable ${stable}, pending ${pending}`);
    assert.ok(stable > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'getAddressBalance', 'no-such-address', true), 0);
});

test('getAllWalletBalance', async(t) => {
    const stable  = await equal('transaction', 'getAllWalletBalance', true);
    const pending = await equal('transaction', 'getAllWalletBalance', false);
    t.diagnostic(`wallets: ${stable.length} stable, ${pending.length} pending`);
    assert.ok(stable.length > 0);
    assert.ok(stable.some(row => row.address_key_identifier === made.ledger.busyWallet && row.balance_stable > 0));
});

test('getAllAddressBalance', async(t) => {
    const stable  = await equal('transaction', 'getAllAddressBalance', true);
    const pending = await equal('transaction', 'getAllAddressBalance', false);
    t.diagnostic(`addresses: ${stable.length} stable, ${pending.length} pending`);
    assert.ok(stable.some(row => row.address === busyAddress && row.balance_stable > 0));
});

test('getWalletUnstableTransactions', async(t) => {
    const [first] = await equal(SHARD_ZERO, 'selfTestUnstableThen', 'getWalletUnstableTransactions', made.ledger.busyWallet);
    assert.ok(first && first.transaction_id);
    const [second] = await equal(SHARD_ZERO, 'selfTestUnstableThen', 'getWalletUnstableTransactions', made.ledger.busyWallet, [first.transaction_id]);
    assert.ok(second && second.transaction_id !== first.transaction_id);
    t.diagnostic(`first unstable ${first.transaction_id}, next ${second.transaction_id}`);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getWalletUnstableTransactions', made.ledger.busyWallet, []), []);
});

test('countWalletUnstableTransactions', async(t) => {
    const count = await equal(SHARD_ZERO, 'selfTestUnstableThen', 'countWalletUnstableTransactions', made.ledger.busyWallet);
    t.diagnostic(`unstable outputs: ${count}`);
    assert.ok(count > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'countWalletUnstableTransactions', made.ledger.busyWallet), 0);
});

test('getTransactionByOutputAddress', async(t) => {
    const all   = await equal(SHARD_ZERO, 'getTransactionByOutputAddress', busyAddress, new Date(0));
    const later = await equal(SHARD_ZERO, 'getTransactionByOutputAddress', busyAddress, new Date(recentFrom * 1000));
    t.diagnostic(`transactions paying the address: ${all.length} from the start, ${later.length} recent`);
    assert.strictEqual(all.length, 100);
    assert.strictEqual(later.length, 50);
});
