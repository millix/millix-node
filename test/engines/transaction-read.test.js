// The transaction repository's reading methods on MySQL
// (database/repositories/mysql/transaction-read.js) answer as the SQLite
// repository does, on the fixture. Run on the Starlink mini through
// ~/keel/rig/node-mysql.sh transaction-read, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before} = require('node:test');
const assert         = require('node:assert');
const sqlite3        = require('sqlite3');
const {equal, fixture} = require('./equal');

// the fixture's wallets hold their outputs in shard zero (the main database)
const SHARD_ZERO = {name: 'transaction', shard: 'shard_zero'};

let made, busyAddress;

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
