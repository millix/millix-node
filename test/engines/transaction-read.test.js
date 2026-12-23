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
const {equal, sameAfter, fixture} = require('./equal');
const cache = require('../../core/cache').default;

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

function sqliteAll(file, sql, parameters = []) {
    return new Promise((resolve, reject) => {
        const database = new sqlite3.Database(file, sqlite3.OPEN_READONLY);
        database.all(sql, parameters, (err, rows) => database.close(() => err ? reject(err) : resolve(rows)));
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
    TransactionSqlite.prototype.selfTestPlantThen = async function(plants, method, ...args) {
        for (const [sql, parameters] of plants) {
            await new Promise((resolve, reject) => this.database.run(sql, parameters, err => err ? reject(err) : resolve()));
        }
        return this[method](...args);
    };
    // the planted statements are the test's, not the repository's: they are
    // kept out of the log the explain check reads
    TransactionMysql.prototype.selfTestPlantThen  = async function(plants, method, ...args) {
        const log = process.env.MILLIX_SQL_LOG;
        delete process.env.MILLIX_SQL_LOG;
        try {
            for (const [sql, parameters] of plants) {
                await this.database.query(sql, parameters);
            }
        }
        finally {
            if (log) {
                process.env.MILLIX_SQL_LOG = log;
            }
        }
        return this[method](...args);
    };
});

// the busy wallet's later outputs made unstable
function unstable() {
    return [[MAKE_UNSTABLE, [made.ledger.busyWallet, unstableFrom]]];
}

after(() => {
    delete TransactionSqlite.prototype.selfTestPlantThen;
    delete TransactionMysql.prototype.selfTestPlantThen;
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

// each counts this shard's and shard zero's
test('countAllTransactions, countAllUnstableTransactions', async(t) => {
    const all     = await equal('transaction', 'countAllTransactions');
    const pending = await equal('transaction', 'countAllUnstableTransactions');
    t.diagnostic(`${all} transactions, ${pending} unstable`);
    assert.ok(all > 0);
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
    const [first] = await equal(SHARD_ZERO, 'selfTestPlantThen', unstable(), 'getWalletUnstableTransactions', made.ledger.busyWallet);
    assert.ok(first && first.transaction_id);
    const [second] = await equal(SHARD_ZERO, 'selfTestPlantThen', unstable(), 'getWalletUnstableTransactions', made.ledger.busyWallet, [first.transaction_id]);
    assert.ok(second && second.transaction_id !== first.transaction_id);
    t.diagnostic(`first unstable ${first.transaction_id}, next ${second.transaction_id}`);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getWalletUnstableTransactions', made.ledger.busyWallet, []), []);
});

test('countWalletUnstableTransactions', async(t) => {
    const count = await equal(SHARD_ZERO, 'selfTestPlantThen', unstable(), 'countWalletUnstableTransactions', made.ledger.busyWallet);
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

test('getTransactionByAddressKeyIdentifier', async(t) => {
    const all   = await equal(SHARD_ZERO, 'getTransactionByAddressKeyIdentifier', made.ledger.busyWallet);
    const valid = await equal(SHARD_ZERO, 'selfTestPlantThen', unstable(), 'getTransactionByAddressKeyIdentifier', made.ledger.busyWallet, true);
    t.diagnostic(`busy wallet's transactions: ${all.length}, ${valid.length} once its later outputs are unstable`);
    assert.ok(all.length > valid.length && valid.length > 0);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getTransactionByAddressKeyIdentifier', 'no-such-wallet'), []);
});

test('getProxyCandidates', async(t) => {
    const all  = await equal(SHARD_ZERO, 'getProxyCandidates', 1000, 'no-such-node');
    const five = await equal(SHARD_ZERO, 'getProxyCandidates', 5, 'no-such-node');
    t.diagnostic(`proxy candidates: ${all.length}, first five ${five.map(row => row.address_key_identifier).join(' ')}`);
    assert.ok(all.length > 5);
    assert.strictEqual(five.length, 5);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getProxyCandidates', 1000, all[0].node_id_origin), []);
});

test('getPeersAsProxyCandidate', async(t) => {
    // node_attribute of three nodes, by the node's normalized attribute types
    const plants = [];
    const types  = {};
    await equal(SHARD_ZERO, 'selfTestPlantThen', [], 'getPeersAsProxyCandidate', []);
    for (const name of ['address_default', 'transaction_fee']) {
        types[name] = (await sqliteGet(made.sqlite.main, 'SELECT normalization_id FROM normalization WHERE normalization_name = ?', [name])).normalization_id;
    }
    const PLANT = 'INSERT INTO node_attribute (node_id, attribute_type_id, value, status, create_date) VALUES (?, ?, ?, 1, 1735689600)';
    plants.push([PLANT, ['nodeA', types.address_default, 'nodeA.example:30000']]);
    plants.push([PLANT, ['nodeA', types.transaction_fee, JSON.stringify({transaction_fee_proxy: 1000})]]);
    plants.push([PLANT, ['nodeB', types.address_default, 'nodeB.example:30000']]);
    plants.push([PLANT, ['nodeB', types.transaction_fee, 'not json']]);
    plants.push([PLANT, ['nodeC', types.address_default, 'nodeC.example:30000']]);
    const peers = await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'getPeersAsProxyCandidate', ['nodeA', 'nodeB', 'nodeC', 'nodeD']);
    t.diagnostic(`peers: ${JSON.stringify(peers)}`);
    assert.strictEqual(peers.length, 2);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getPeersAsProxyCandidate', []), []);
});

test('getTransactionsByAddressKeyIdentifier', async(t) => {
    const all    = await equal(SHARD_ZERO, 'getTransactionsByAddressKeyIdentifier', made.ledger.busyWallet);
    const latest = await equal(SHARD_ZERO, 'getTransactionsByAddressKeyIdentifier', made.ledger.busyWallet, 20);
    t.diagnostic(`busy wallet's transactions: ${all.length}; with a limit of 20: ${latest.length}`);
    assert.ok(all.length > 20 && all.some(row => row.withdrawal > 0) && all.some(row => row.withdrawal === 0));
    assert.ok(latest.length > 0 && latest.length <= 20);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getTransactionsByAddressKeyIdentifier', 'no-such-wallet'), []);
});

test('getReceivedTransactionOutputCountByAddressKeyIdentifier', async(t) => {
    const count = await equal(SHARD_ZERO, 'getReceivedTransactionOutputCountByAddressKeyIdentifier', made.ledger.busyWallet);
    t.diagnostic(`busy wallet's outputs: ${count}`);
    assert.ok(count > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'getReceivedTransactionOutputCountByAddressKeyIdentifier', 'no-such-wallet'), 0);
});

test('getTransactionCountByAddressKeyIdentifier', async(t) => {
    const count = await equal(SHARD_ZERO, 'getTransactionCountByAddressKeyIdentifier', made.ledger.busyWallet);
    t.diagnostic(`busy wallet's transactions: ${count}`);
    assert.ok(count > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'getTransactionCountByAddressKeyIdentifier', 'no-such-wallet'), 0);
});

// ten transactions the busy wallet spent in
async function spentIn() {
    return (await sqliteAll(made.sqlite.main,
        'SELECT DISTINCT transaction_id FROM transaction_input WHERE address_key_identifier = ? ORDER BY transaction_id LIMIT 10',
        [made.ledger.busyWallet])).map(row => row.transaction_id);
}

test('listTransactionOutputOf', async(t) => {
    const transactionIDList = await spentIn();
    const outputs = await equal(SHARD_ZERO, 'listTransactionOutputOf', transactionIDList);
    const change  = await equal(SHARD_ZERO, 'listTransactionOutputOf', transactionIDList, made.ledger.busyWallet);
    t.diagnostic(`outputs of ${transactionIDList.length} transactions: ${outputs.length}, ${change.length} to the busy wallet`);
    assert.ok(outputs.length > change.length && change.length > 0);
});

test('listTransactionInputOf', async(t) => {
    const transactionIDList = await spentIn();
    const inputs = await equal(SHARD_ZERO, 'listTransactionInputOf', transactionIDList);
    const own    = await equal(SHARD_ZERO, 'listTransactionInputOf', transactionIDList, made.ledger.busyWallet);
    t.diagnostic(`inputs of ${transactionIDList.length} transactions: ${inputs.length}, ${own.length} from the busy wallet`);
    assert.ok(own.length > 0 && inputs.length >= own.length);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listTransactionInputOf', transactionIDList, 'no-such-wallet'), []);
});

test('listTransactionHeaderOf', async(t) => {
    const transactionIDList = await spentIn();
    const headers = await equal(SHARD_ZERO, 'listTransactionHeaderOf', transactionIDList);
    t.diagnostic(`headers: ${headers.length}`);
    assert.strictEqual(headers.length, transactionIDList.length);
});

test('listTransactionParentOf', async(t) => {
    const transactionIDList = await spentIn();
    const parents  = await equal(SHARD_ZERO, 'listTransactionParentOf', transactionIDList, 'parent');
    const children = await equal(SHARD_ZERO, 'listTransactionParentOf', transactionIDList, 'child');
    t.diagnostic(`parent links: ${parents.length}, child links: ${children.length}`);
    assert.ok(parents.length > 0 && children.length > 0);
});

test('listTransactionSpender', async(t) => {
    // a transaction whose outputs were spent
    const spent    = (await sqliteGet(made.sqlite.main,
        'SELECT output_transaction_id FROM transaction_input WHERE address_key_identifier = ? ORDER BY output_transaction_id LIMIT 1',
        [made.ledger.busyWallet])).output_transaction_id;
    const spenders = await equal(SHARD_ZERO, 'listTransactionSpender', spent);
    t.diagnostic(`spenders of ${spent}: ${spenders.length}`);
    assert.ok(spenders.length > 0);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listTransactionSpender', 'no-such-transaction'), []);
});

test('listCounterpartyPaid', async(t) => {
    const transactionIDList = await spentIn();
    const paid = await equal(SHARD_ZERO, 'listCounterpartyPaid', transactionIDList, made.ledger.busyWallet);
    t.diagnostic(`counterparties paid in ${transactionIDList.length} transactions: ${paid.length}`);
    assert.ok(paid.length > 0 && paid.every(row => row.address_key_identifier !== made.ledger.busyWallet));
});

// ten transactions that paid the busy wallet
async function paidTo() {
    return (await sqliteAll(made.sqlite.main,
        'SELECT DISTINCT transaction_id FROM transaction_output WHERE address_key_identifier = ? ORDER BY transaction_id LIMIT 10',
        [made.ledger.busyWallet])).map(row => row.transaction_id);
}

test('listCounterpartyRecipient', async(t) => {
    const transactionIDList = await paidTo();
    const recipients = await equal(SHARD_ZERO, 'listCounterpartyRecipient', transactionIDList);
    t.diagnostic(`recipients in ${transactionIDList.length} transactions: ${recipients.length}`);
    assert.ok(recipients.length >= transactionIDList.length);
});

test('listCounterpartyPaidBy', async(t) => {
    const transactionIDList = await paidTo();
    const payers = await equal(SHARD_ZERO, 'listCounterpartyPaidBy', transactionIDList, made.ledger.busyWallet);
    t.diagnostic(`payers in ${transactionIDList.length} transactions: ${payers.length}`);
    assert.ok(payers.length > 0 && payers.every(row => row.address_key_identifier !== made.ledger.busyWallet));
});

test('listTransactionFiltered', async(t) => {
    const {from, to, node} = await sqliteGet(made.sqlite.main,
        'SELECT MIN(transaction_date) + 3600 AS `from`, MIN(transaction_date) + 7200 AS `to`, MIN(node_id_origin) AS node FROM `transaction`');
    const newest  = await equal(SHARD_ZERO, 'listTransactionFiltered', {}, {}, 'create_date desc', 50);
    const hour    = await equal(SHARD_ZERO, 'listTransactionFiltered', {transaction_date_begin: from, transaction_date_end: to, is_stable: 1}, {detail: true}, 'transaction_date asc', 1000);
    const byNode  = await equal(SHARD_ZERO, 'listTransactionFiltered', {}, {nodeID: node, detail: true}, 'create_date desc', 20);
    const counted = await equal(SHARD_ZERO, 'listTransactionFiltered', {}, {nodeID: node, countOnly: true}, 'create_date desc', 1000);
    const inHour  = await equal(SHARD_ZERO, 'listTransactionFiltered', {transaction_date_begin: from, transaction_date_end: to}, {countOnly: true}, 'create_date desc', 1000);
    t.diagnostic(`newest ${newest.length}; in an hour ${hour.length} (${inHour[0].transaction_count} counted); node's ${byNode.length} of ${counted[0].transaction_count}`);
    assert.strictEqual(newest.length, 50);
    assert.ok(hour.length > 0 && hour.every(row => Array.isArray(row.transaction_parent_id_list)));
    assert.strictEqual(byNode.length, 20);
    assert.ok(counted[0].transaction_count >= 20);
});

test('getAttributeCursorMax', async(t) => {
    const ledger = await equal('transaction', 'getAttributeCursorMax');
    // the fixture has no attributes: two planted, the same on both engines
    const {id}    = await sqliteGet(made.sqlite.main, 'SELECT transaction_id AS id FROM `transaction` ORDER BY transaction_id LIMIT 1');
    const PLANT   = 'INSERT INTO transaction_output_attribute (transaction_id, attribute_type_id, shard_id, value, status, create_date) VALUES (?, ?, ?, ?, 1, 1735689600)';
    const planted = await equal(SHARD_ZERO, 'selfTestPlantThen', [
        [PLANT, [id, 'Adl87cz8kC190Nqc', 'shard', '{"file_list":[]}']],
        [PLANT, [id, 'planted0000000000000', 'shard', '{}']]
    ], 'getAttributeCursorMax');
    t.diagnostic(`attribute cursor max: ${ledger} in the ledger's shard, ${planted} in shard zero after two`);
    assert.strictEqual(ledger, 0);
    assert.strictEqual(planted, 2);
});

test('listWalletRowSince', async(t) => {
    for (const table of ['transaction_output', 'transaction_input']) {
        // the busy wallet's 50th row in that table, as SQLite orders them
        const {middle} = await sqliteGet(made.sqlite.main,
            `SELECT rowid AS middle FROM ${table} WHERE address_key_identifier = ? ORDER BY rowid LIMIT 1 OFFSET 50`,
            [made.ledger.busyWallet]);
        const all   = await equal(SHARD_ZERO, 'listWalletRowSince', table, made.ledger.busyWallet, 0);
        const since = await equal(SHARD_ZERO, 'listWalletRowSince', table, made.ledger.busyWallet, middle);
        t.diagnostic(`${table}: ${all.length} rows, ${since.length} after cursor ${middle}`);
        assert.ok(all.length > since.length && since.length > 0);
    }
    await assert.rejects(equal(SHARD_ZERO, 'listWalletRowSince', 'address', made.ledger.busyWallet, 0), /no table address/);
});

test('getTransactionOutputAttributes', async(t) => {
    const [id]    = await spentIn();
    const PLANT   = 'INSERT INTO transaction_output_attribute (transaction_id, attribute_type_id, shard_id, value, status, create_date) VALUES (?, ?, ?, ?, 1, 1735689600)';
    const planted = await equal(SHARD_ZERO, 'selfTestPlantThen', [
        [PLANT, [id, 'Adl87cz8kC190Nqc', 'shard', '{"file_list":[]}']],
        [PLANT, [id, 'planted0000000000000', 'shard', '{}']]
    ], 'getTransactionOutputAttributes', id);
    t.diagnostic(`attributes of ${id}: ${JSON.stringify(planted.map(row => [row.attribute_type_id, row.attribute_type]))}`);
    assert.strictEqual(planted.length, 2);
    assert.ok(planted.every(row => !('row_cursor' in row)));
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getTransactionOutputAttributes', id), []);
});

// a transaction with no signature is deleted by deleteTransaction (the write
// lane's): here the cases that delete nothing
test('_deleteTransactionWithoutSignatures', async() => {
    const [id] = await spentIn();
    assert.strictEqual(await equal(SHARD_ZERO, '_deleteTransactionWithoutSignatures', id), false);
    assert.strictEqual(await equal(SHARD_ZERO, '_deleteTransactionWithoutSignatures', 'no-such-transaction'), false);
});

test('getTransactionParents', async(t) => {
    const [id]    = await spentIn();
    const parents = await equal(SHARD_ZERO, 'getTransactionParents', id);
    t.diagnostic(`parents of ${id}: ${parents.length}`);
    assert.ok(parents.length > 0);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getTransactionParents', 'no-such-transaction'), []);
});

test('getTransactionChildren', async(t) => {
    const {id}     = await sqliteGet(made.sqlite.main, 'SELECT transaction_id_parent AS id FROM transaction_parent ORDER BY transaction_id_parent LIMIT 1');
    const children = await equal(SHARD_ZERO, 'getTransactionChildren', id);
    t.diagnostic(`children of ${id}: ${children.length}`);
    assert.ok(children.length > 0);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getTransactionChildren', 'no-such-transaction'), []);
});

test('findInvalidInputSource', async(t) => {
    // the busy wallet's inputs, as their sources
    const inputs = await sqliteAll(made.sqlite.main,
        'SELECT output_transaction_id, output_position FROM transaction_input WHERE address_key_identifier = ? ORDER BY transaction_id LIMIT 5',
        [made.ledger.busyWallet]);
    const [, second, third] = inputs;
    assert.strictEqual(await equal(SHARD_ZERO, 'findInvalidInputSource', inputs), undefined);
    assert.strictEqual(await equal(SHARD_ZERO, 'findInvalidInputSource', []), undefined);
    // the third's output invalid, then the second's transaction too
    const outputInvalid = [['UPDATE transaction_output SET status = 3 WHERE transaction_id = ? AND output_position = ?', [third.output_transaction_id, third.output_position]]];
    const both          = [...outputInvalid, ['UPDATE `transaction` SET status = 3 WHERE transaction_id = ?', [second.output_transaction_id]]];
    const found         = await equal(SHARD_ZERO, 'selfTestPlantThen', outputInvalid, 'findInvalidInputSource', inputs);
    const first         = await equal(SHARD_ZERO, 'selfTestPlantThen', both, 'findInvalidInputSource', inputs);
    // a sibling output of the first source invalid: found only with includeSiblingOutputs
    const sibling       = [['UPDATE transaction_output SET status = 3 WHERE transaction_id = ? AND output_position <> ?', [inputs[0].output_transaction_id, inputs[0].output_position]]];
    const exact         = await equal(SHARD_ZERO, 'selfTestPlantThen', sibling, 'findInvalidInputSource', inputs);
    const withSiblings  = await equal(SHARD_ZERO, 'selfTestPlantThen', sibling, 'findInvalidInputSource', inputs, true);
    t.diagnostic(`found ${JSON.stringify(found)}, first of two ${JSON.stringify(first)}, sibling ${JSON.stringify(exact)} / ${JSON.stringify(withSiblings)}`);
    assert.strictEqual(found.output_transaction_id, third.output_transaction_id);
    assert.strictEqual(first.output_transaction_id, second.output_transaction_id);
    assert.strictEqual(exact, undefined);
    assert.strictEqual(withSiblings.output_transaction_id, inputs[0].output_transaction_id);
});

test('getTransactionOutputs', async(t) => {
    const [id]    = await spentIn();
    const outputs = await equal(SHARD_ZERO, 'getTransactionOutputs', id);
    t.diagnostic(`outputs of ${id}: ${outputs.length}`);
    assert.ok(outputs.length > 0 && outputs.every(row => !('row_cursor' in row)));
});

test('getTransactionInputs', async(t) => {
    const [id]   = await spentIn();
    const inputs = await equal(SHARD_ZERO, 'getTransactionInputs', id);
    t.diagnostic(`inputs of ${id}: ${inputs.length}`);
    assert.ok(inputs.length > 0 && inputs.every(row => !('row_cursor' in row)));
});

// the where forms the node's callers give (api, wallet, consensus)
test('listTransactionInput', async(t) => {
    const [id]          = await spentIn();
    const {source}      = await sqliteGet(made.sqlite.main, 'SELECT output_transaction_id AS source FROM transaction_input WHERE transaction_id = ?', [id]);
    const byTransaction = await equal(SHARD_ZERO, 'listTransactionInput', {'transaction_input.transaction_id': id});
    const spenders      = await equal(SHARD_ZERO, 'listTransactionInput', {'+`transaction`.status!': 3, '+`transaction`.is_stable': 1, output_transaction_id: source});
    const wallet        = await equal(SHARD_ZERO, 'listTransactionInput', {
        '`transaction`.transaction_date_begin': unstableFrom,
        '`transaction`.transaction_date_end'  : undefined,
        address_key_identifier                : made.ledger.busyWallet,
        input_position                        : 0
    }, 'transaction_date desc, transaction_id', 1000);
    t.diagnostic(`inputs: ${byTransaction.length} of a transaction, ${spenders.length} spending its source, ${wallet.length} of the busy wallet's later`);
    assert.ok(byTransaction.length > 0 && spenders.length > 0 && wallet.length > 0);
    assert.ok(byTransaction.every(row => !('row_cursor' in row)));
});

test('listTransactionOutput', async(t) => {
    const [id]          = await spentIn();
    const byTransaction = await equal(SHARD_ZERO, 'listTransactionOutput', {'transaction_output.transaction_id': id, 'output_position!': -1});
    const unspent       = await equal(SHARD_ZERO, 'listTransactionOutput', {
        address_key_identifier               : made.ledger.busyWallet,
        is_spent                             : 0,
        is_double_spend                      : 0,
        'transaction_output.is_stable'       : 1,
        'transaction_output.status!'         : 3,
        'transaction_output.address_not-like': ['%0c0%', '%0d0%']
    }, 'amount, transaction_output.transaction_id, output_position', 128);
    const free          = await equal(SHARD_ZERO, 'listTransactionOutput', {address_key_identifier: made.ledger.busyWallet, is_spent: 0}, 'amount, transaction_output.transaction_id, output_position', 128, true);
    const everyFree     = await equal(SHARD_ZERO, 'listTransactionOutput', undefined, 'amount, transaction_output.transaction_id, output_position', 128, true);
    const toAddress     = await equal(SHARD_ZERO, 'listTransactionOutput', {'transaction_output.address': busyAddress, is_spent: 0, is_double_spend: 0});
    const like          = await equal(SHARD_ZERO, 'listTransactionOutput', {'`transaction`.transaction_id': id, address_like: '%0A0%', is_spent: 0});
    t.diagnostic(`outputs: ${byTransaction.length} of a transaction, ${unspent.length} unspent of the wallet, ${toAddress.length} to its address, ${like.length} by a pattern`);
    assert.ok(byTransaction.length > 0 && unspent.length > 0 && free.length > 0 && everyFree.length > 0 && toAddress.length > 0 && like.length > 0);
    assert.ok(unspent.every(row => !('row_cursor' in row)));
});

test('countTransactionOutputs', async(t) => {
    const unspent = await equal(SHARD_ZERO, 'countTransactionOutputs', {address_key_identifier: made.ledger.busyWallet, is_spent: 0, is_double_spend: 0, 'status!': 3});
    const all     = await equal(SHARD_ZERO, 'countTransactionOutputs', {address_key_identifier: made.ledger.busyWallet});
    t.diagnostic(`busy wallet's outputs: ${unspent} unspent of ${all}`);
    assert.ok(all > unspent && unspent > 0);
});

test('listWalletLeafTransactions', async(t) => {
    const leaves = await equal(SHARD_ZERO, 'listWalletLeafTransactions', made.ledger.busyWallet);
    t.diagnostic(`busy wallet's leaf outputs: ${leaves.length}`);
    assert.ok(leaves.length > 0);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listWalletLeafTransactions', 'no-such-wallet'), []);
});

test('getTransactionToSyncWallet combines unspent outputs and outgoing payments from both shards', async () => {
    const rows = await equal('transaction', 'getTransactionToSyncWallet', made.ledger.busyWallet);
    assert.ok(rows.length > 0);
    assert.equal(new Set(rows.map(row => row.transaction_id)).size, rows.length);
    assert.deepStrictEqual(await equal('transaction', 'getTransactionToSyncWallet', 'no-such-wallet'), []);
});

test('listWalletTransactionOutputNotSpent', async(t) => {
    // a shard's statement (it reaches shard zero by name): on the ledger's
    // shard, for its wallet holding the most outputs there
    const wallet = await sqliteGet(made.sqlite.shards[made.ledger.shardID],
        'SELECT address_key_identifier, COUNT(*) AS outputs FROM transaction_output GROUP BY address_key_identifier ORDER BY outputs DESC, address_key_identifier LIMIT 1');
    const key    = wallet ? wallet.address_key_identifier : made.ledger.busyWallet;
    const rows   = await equal('transaction', 'listWalletTransactionOutputNotSpent', key);
    t.diagnostic(`wallet's outputs in the ledger's shard: ${wallet ? wallet.outputs : 0}, of transactions with none spent: ${rows.length}`);
    assert.ok(rows.every(row => !('row_cursor' in row)));
    assert.deepStrictEqual(await equal('transaction', 'listWalletTransactionOutputNotSpent', 'no-such-wallet'), []);
});

test('getTransactionInput', async(t) => {
    const [transactionID] = await spentIn();
    const first  = await equal(SHARD_ZERO, 'getTransactionInput', {transaction_id: transactionID, input_position: 0});
    const shard  = await equal(SHARD_ZERO, 'getTransactionInput', {transaction_id: transactionID, input_position: 0, shard_id: first.shard_id});
    t.diagnostic(`input 0 of ${transactionID}: ${first.output_transaction_id}:${first.output_position}`);
    assert.deepStrictEqual(shard, first);
    assert.ok(!('row_cursor' in first));
    assert.strictEqual(await equal(SHARD_ZERO, 'getTransactionInput', {transaction_id: 'no-such-transaction', input_position: 0}), undefined);
});

test('getTransactionOutput', async(t) => {
    const [transactionID] = await spentIn();
    const first  = await equal(SHARD_ZERO, 'getTransactionOutput', {'`transaction`.transaction_id': transactionID, 'output_position': 0});
    const shard  = await equal(SHARD_ZERO, 'getTransactionOutput', {'`transaction`.transaction_id': transactionID, 'output_position': 0, '`transaction`.shard_id': first.shard_id});
    const own    = await equal(SHARD_ZERO, 'getTransactionOutput', {'`transaction`.transaction_id': transactionID, 'address_key_identifier': made.ledger.busyWallet, 'output_position!': -1});
    t.diagnostic(`output 0 of ${transactionID}: ${first.amount} on ${first.transaction_date}; the busy wallet's: ${own && own.output_position}`);
    assert.deepStrictEqual(shard, first);
    assert.ok(own && !('row_cursor' in own));
    assert.strictEqual(await equal(SHARD_ZERO, 'getTransactionOutput', {'`transaction`.transaction_id': 'no-such-transaction', 'output_position': 0}), undefined);
});

test('isTransactionStable', async(t) => {
    const [transactionID] = await spentIn();
    assert.strictEqual(await equal(SHARD_ZERO, 'isTransactionStable', transactionID), true);
    assert.strictEqual(await equal(SHARD_ZERO, 'selfTestPlantThen', [['UPDATE `transaction` SET is_stable = 0 WHERE transaction_id = ?', [transactionID]]], 'isTransactionStable', transactionID), false);
    assert.strictEqual(await equal(SHARD_ZERO, 'isTransactionStable', 'no-such-transaction'), false);
});

test('findUnstableTransaction', async(t) => {
    // ten of the busy wallet's transactions made unstable, the oldest excluded
    const transactionIDList = await spentIn();
    const plants  = [[`UPDATE \`transaction\` SET is_stable = 0 WHERE transaction_id IN (${transactionIDList.map(() => '?').join(', ')})`, transactionIDList]];
    const oldest  = await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'findUnstableTransaction', [], true);
    const next    = await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'findUnstableTransaction', [oldest[0].transaction_id], true);
    const fresh   = await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'findUnstableTransaction', null, false);
    t.diagnostic(`oldest unstable: ${oldest[0].transaction_id}, next ${next[0].transaction_id}; not expired: ${fresh.length}`);
    assert.notStrictEqual(next[0].transaction_id, oldest[0].transaction_id);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'findUnstableTransaction', [], true), []);
});

test('isDoubleSpendTransaction', async(t) => {
    // develop answers false always, a double spent output too: kept
    const [transactionID] = await spentIn();
    const plants = [['UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?', [transactionID]]];
    assert.strictEqual(await equal(SHARD_ZERO, 'isDoubleSpendTransaction', transactionID), false);
    assert.strictEqual(await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'isDoubleSpendTransaction', transactionID), false);
    assert.strictEqual(await equal(SHARD_ZERO, 'isDoubleSpendTransaction', 'no-such-transaction'), false);
});

test('getInputDoubleSpend', async(t) => {
    // an input of a transaction the busy wallet spent in: its spender is
    // left out when it asks, found when another transaction asks
    const [transactionID] = await spentIn();
    const input  = (await sqliteGet(made.sqlite.main, 'SELECT output_transaction_id, output_position FROM transaction_input WHERE transaction_id = ? AND input_position = 0', [transactionID]));
    const own    = await equal(SHARD_ZERO, 'getInputDoubleSpend', input, transactionID);
    const other  = await equal(SHARD_ZERO, 'getInputDoubleSpend', input, 'no-such-transaction');
    t.diagnostic(`spenders of ${input.output_transaction_id}:${input.output_position}: ${own.length} besides ${transactionID}, ${other.length} rows besides another`);
    assert.ok(other.length > 0 && other.every(row => row.transaction_id === transactionID && !('row_cursor' in row)));
});

test('listTransactionSpendingOutput', async(t) => {
    const [transactionID] = await spentIn();
    const input  = (await sqliteGet(made.sqlite.main, 'SELECT output_transaction_id, output_position FROM transaction_input WHERE transaction_id = ? AND input_position = 0', [transactionID]));
    const rows   = await equal(SHARD_ZERO, 'listTransactionSpendingOutput', input.output_transaction_id, input.output_position);
    t.diagnostic(`rows of the transactions spending ${input.output_transaction_id}:${input.output_position}: ${rows.length}`);
    assert.ok(rows.length > 0 && rows.every(row => row.transaction_date instanceof Date));
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listTransactionSpendingOutput', 'no-such-transaction', 0), []);
});

test('getSpendTransactions', async(t) => {
    const [transactionID] = await spentIn();
    const input    = await sqliteGet(made.sqlite.main, 'SELECT output_transaction_id FROM transaction_input WHERE transaction_id = ? AND input_position = 0', [transactionID]);
    const spenders = await equal(SHARD_ZERO, 'getSpendTransactions', input.output_transaction_id);
    t.diagnostic(`spenders of ${input.output_transaction_id}'s outputs: ${spenders.length}`);
    assert.ok(spenders.some(row => row.transaction_id === transactionID));
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getSpendTransactions', 'no-such-transaction'), []);
});

test('getOutputSpendDate', async(t) => {
    const [transactionID] = await spentIn();
    const input = await sqliteGet(made.sqlite.main, 'SELECT output_transaction_id, output_position FROM transaction_input WHERE transaction_id = ? AND input_position = 0', [transactionID]);
    const date  = await equal(SHARD_ZERO, 'getOutputSpendDate', input.output_transaction_id, input.output_position);
    t.diagnostic(`${input.output_transaction_id}:${input.output_position} spent on ${date}`);
    assert.ok(date > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'getOutputSpendDate', 'no-such-transaction', 0), null);
});

test('getFreeOutput', async(t) => {
    const free = await equal(SHARD_ZERO, 'getFreeOutput', made.ledger.busyWallet);
    t.diagnostic(`busy wallet's free outputs: ${free.length}`);
    assert.ok(free.length > 0 && free.every(row => !('row_cursor' in row)));
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getFreeOutput', 'no-such-wallet'), []);
});

test('countWalletFreeOutput', async(t) => {
    const count = await equal(SHARD_ZERO, 'countWalletFreeOutput', made.ledger.busyWallet);
    t.diagnostic(`busy wallet's free outputs counted: ${count}`);
    assert.ok(count > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'countWalletFreeOutput', 'no-such-wallet'), 0);
});

test('listTransactionWithFreeOutput', async(t) => {
    const free = await equal(SHARD_ZERO, 'listTransactionWithFreeOutput', made.ledger.busyWallet);
    const all  = await equal(SHARD_ZERO, 'listTransactionWithFreeOutput', made.ledger.busyWallet, true);
    t.diagnostic(`busy wallet's transactions with free outputs: ${free.length}, with the unspent double spends ${all.length}`);
    assert.ok(free.length > 0 && all.length >= free.length);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listTransactionWithFreeOutput', 'no-such-wallet', true), []);
});

test('getLastTransactionByAddress', async(t) => {
    const last = await equal(SHARD_ZERO, 'getLastTransactionByAddress', busyAddress);
    t.diagnostic(`busy address paid last on ${last.toISOString()}`);
    assert.ok(last instanceof Date);
    assert.strictEqual(await equal(SHARD_ZERO, 'getLastTransactionByAddress', 'no-such-address'), undefined);
});

test('getFreeTransactions', async(t) => {
    // two transactions left as the only ones no transaction names as parent,
    // so the random pick is the same on both engines
    const transactionIDList = (await spentIn()).slice(0, 2);
    const plants = [['UPDATE `transaction` SET is_parent = 1', []], ['UPDATE `transaction` SET is_parent = 0 WHERE transaction_id IN (?, ?)', transactionIDList]];
    const free   = await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'getFreeTransactions');
    t.diagnostic(`free transactions: ${free.map(row => row.transaction_id).join(', ')}`);
    assert.deepStrictEqual(free.map(row => row.transaction_id).sort(), [...transactionIDList].sort());
});

test('getTopNTransactions', async(t) => {
    const top = await equal(SHARD_ZERO, 'getTopNTransactions', 2);
    t.diagnostic(`newest two: ${top.map(row => `${row.transaction_id} ${row.transaction_date}`).join(', ')}`);
    assert.strictEqual(top.length, 2);
});

test('getTransactionCount', async(t) => {
    const count = await equal(SHARD_ZERO, 'getTransactionCount');
    t.diagnostic(`transactions in shard zero: ${count}`);
    assert.ok(count > 0);
});

test('getFreeTransactionsCount', async(t) => {
    const transactionIDList = (await spentIn()).slice(0, 3);
    const plants = [['UPDATE `transaction` SET is_parent = 1', []], ['UPDATE `transaction` SET is_parent = 0 WHERE transaction_id IN (?, ?, ?)', transactionIDList]];
    const count  = await equal(SHARD_ZERO, 'getFreeTransactionsCount');
    t.diagnostic(`transactions no transaction names as parent: ${count}`);
    assert.strictEqual(await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'getFreeTransactionsCount'), 3);
});

test('getIncludedTransactionsCount', async(t) => {
    const transactionIDList = (await spentIn()).slice(0, 3);
    const plants = [['UPDATE `transaction` SET is_parent = 0', []], ['UPDATE `transaction` SET is_parent = 1 WHERE transaction_id IN (?, ?, ?)', transactionIDList]];
    const count  = await equal(SHARD_ZERO, 'getIncludedTransactionsCount');
    t.diagnostic(`transactions some transaction names as parent: ${count}`);
    assert.strictEqual(await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'getIncludedTransactionsCount'), 3);
});

test('getStableTransactionsCount', async(t) => {
    const transactionIDList = (await spentIn()).slice(0, 3);
    const plants = [['UPDATE `transaction` SET is_stable = 0 WHERE transaction_id IN (?, ?, ?)', transactionIDList]];
    const count  = await equal(SHARD_ZERO, 'getStableTransactionsCount');
    t.diagnostic(`stable transactions: ${count}`);
    assert.strictEqual(await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'getStableTransactionsCount'), count - 3);
});

test('getPendingTransactionsCount', async(t) => {
    const transactionIDList = (await spentIn()).slice(0, 3);
    const plants = [['UPDATE `transaction` SET is_stable = 0 WHERE transaction_id IN (?, ?, ?)', transactionIDList]];
    assert.strictEqual(await equal(SHARD_ZERO, 'getPendingTransactionsCount'), 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'getPendingTransactionsCount'), 3);
});

test('getInputsCount', async(t) => {
    const main  = await equal(SHARD_ZERO, 'getInputsCount');
    const shard = await equal('transaction', 'getInputsCount');
    t.diagnostic(`inputs: ${main} in shard zero, ${shard} in the ledger's shard`);
    assert.ok(main > 0);
});

test('getOutputsCount', async(t) => {
    const main  = await equal(SHARD_ZERO, 'getOutputsCount');
    const shard = await equal('transaction', 'getOutputsCount');
    t.diagnostic(`outputs: ${main} in shard zero, ${shard} in the ledger's shard`);
    assert.ok(main > 0);
});

test('getOutput', async(t) => {
    const [transactionID] = await spentIn();
    const output = await equal(SHARD_ZERO, 'getOutput', transactionID, 0);
    t.diagnostic(`output 0 of ${transactionID}: ${output.amount}`);
    assert.ok(output && !('row_cursor' in output));
    assert.strictEqual(await equal(SHARD_ZERO, 'getOutput', 'no-such-transaction', 0), undefined);
});

test('getTransactionParentDate', async(t) => {
    const parent = await sqliteGet(made.sqlite.main, 'SELECT transaction_id_parent FROM transaction_parent GROUP BY transaction_id_parent ORDER BY COUNT(*) DESC, transaction_id_parent LIMIT 1');
    const date   = await equal(SHARD_ZERO, 'getTransactionParentDate', parent.transaction_id_parent);
    t.diagnostic(`first child of ${parent.transaction_id_parent} dated ${date}`);
    assert.ok(date > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'getTransactionParentDate', 'no-such-transaction'), null);
});

test('getTransaction', async(t) => {
    const [transactionID] = await spentIn();
    const transaction = await equal(SHARD_ZERO, 'getTransaction', transactionID);
    const inShard     = await equal(SHARD_ZERO, 'getTransaction', transactionID, transaction.shard_id);
    t.diagnostic(`${transactionID} dated ${transaction.transaction_date.toISOString()} in ${transaction.shard_id}`);
    assert.deepStrictEqual(inShard, transaction);
    assert.strictEqual(await equal(SHARD_ZERO, 'getTransaction', transactionID, 'no-such-shard'), undefined);
});

test('getTransactionExtended', async(t) => {
    const [transactionID] = await spentIn();
    const rows    = await equal(SHARD_ZERO, 'getTransactionExtended', {'`transaction`.transaction_id': transactionID});
    const inShard = await equal(SHARD_ZERO, 'getTransactionExtended', {'`transaction`.transaction_id': transactionID, '`transaction`.shard_id': rows[0].shard_id});
    t.diagnostic(`rows of ${transactionID}: ${rows.length}`);
    assert.ok(rows.length > 0 && inShard.length === rows.length);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getTransactionExtended', {'`transaction`.transaction_id': 'no-such-transaction'}), []);
});

test('listTransactions', async(t) => {
    // as the API reads them: a page by date, the newest before now, by a
    // list of ids, in a shard
    const page    = await equal(SHARD_ZERO, 'listTransactions', {transaction_date_begin: recentFrom}, 'transaction_date asc', 100);
    const newest  = await equal(SHARD_ZERO, 'listTransactions', {transaction_date_end: Math.floor(Date.now() / 1000)}, 'transaction_date desc', 1);
    const listed  = await equal(SHARD_ZERO, 'listTransactions', {transaction_id_in: await spentIn()});
    const inShard = await equal(SHARD_ZERO, 'listTransactions', {shard_id: newest[0].shard_id}, 'transaction_date desc', 10, undefined, 5);
    t.diagnostic(`from ${recentFrom}: ${page.length}; newest ${newest[0].transaction_id}; listed ${listed.length}; in shard from 5: ${inShard.length}`);
    assert.ok(page.length > 0 && newest.length === 1 && listed.length === 10 && inShard.length === 10);
});

test('listTransactionsWithKeyIdentifier', async(t) => {
    // as the API reads them: a wallet's transactions in a date range, stable,
    // newest first to a limit
    const where = () => ({
        transaction_date_begin           : unstableFrom,
        transaction_date_end             : undefined,
        '`transaction`.is_stable'        : 1,
        '`transaction`.shard_id'         : undefined
    });
    const all    = await equal(SHARD_ZERO, 'listTransactionsWithKeyIdentifier', made.ledger.busyWallet, where(), 'transaction_date desc', 1000);
    const latest = await equal(SHARD_ZERO, 'listTransactionsWithKeyIdentifier', made.ledger.busyWallet, where(), 'transaction_date desc', 20);
    t.diagnostic(`busy wallet's transactions from ${unstableFrom}: ${all.length}; newest 20: ${latest.length}`);
    assert.ok(all.length > 20 && latest.length === 20);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listTransactionsWithKeyIdentifier', 'no-such-wallet', where(), 'transaction_date desc', 1000), []);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listTransactionsWithKeyIdentifier', undefined, where()), []);
});

test('listTransactionOutputAttributes', async(t) => {
    // the fixture holds no output attributes: two planted on a transaction
    const [id]   = await spentIn();
    const PLANT  = 'INSERT INTO transaction_output_attribute (transaction_id, attribute_type_id, shard_id, value, status, create_date) VALUES (?, ?, ?, ?, 1, 1735689600)';
    const plants = [[PLANT, [id, 'Adl87cz8kC190Nqc', 'shard', '{"file_list":[]}']], [PLANT, [id, 'planted0000000000000', 'shard', '{}']]];
    const all    = await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'listTransactionOutputAttributes', {transaction_id: id});
    const typed  = await equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'listTransactionOutputAttributes', {transaction_id: id, attribute_type_id: 'Adl87cz8kC190Nqc'});
    t.diagnostic(`attributes of ${id}: ${all.length}, of one type ${typed.length}`);
    assert.ok(all.length === 2 && typed.length === 1 && all.every(row => !('row_cursor' in row)));
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listTransactionOutputAttributes', {transaction_id: id}), []);
});

test('hasTransaction', async(t) => {
    // the answer is kept in a cache both engines share by name: each engine
    // reads it fresh
    const uncached = async function(transactionID) {
        cache.removeCacheItem(this._getCacheStoreName(), 'transaction_exists_' + transactionID);
        return this.hasTransaction(transactionID);
    };
    TransactionSqlite.prototype.selfTestUncached = uncached;
    TransactionMysql.prototype.selfTestUncached  = uncached;
    try {
        const [transactionID] = await spentIn();
        assert.strictEqual(await equal(SHARD_ZERO, 'selfTestUncached', transactionID), true);
        assert.strictEqual(await equal(SHARD_ZERO, 'selfTestUncached', 'no-such-transaction'), false);
    }
    finally {
        delete TransactionSqlite.prototype.selfTestUncached;
        delete TransactionMysql.prototype.selfTestUncached;
    }
});

test('getSpendQueueEnd', async(t) => {
    const wallet  = await equal(SHARD_ZERO, 'getSpendQueueEnd', 'wallet', made.ledger.busyWallet);
    const inputs  = await equal(SHARD_ZERO, 'getSpendQueueEnd', 'inputs');
    const outputs = await equal(SHARD_ZERO, 'getSpendQueueEnd', 'outputs');
    t.diagnostic(`ends: wallet ${JSON.stringify(wallet)}, inputs ${inputs.cursor}, outputs ${outputs.cursor}`);
    assert.ok(wallet.cursor > 0 && wallet.max_cursor === outputs.cursor && inputs.cursor > 0);
    assert.strictEqual(await equal(SHARD_ZERO, 'getSpendQueueEnd', 'wallet', 'no-such-wallet'), undefined);
    assert.strictEqual(await equal(SHARD_ZERO, 'getSpendQueueEnd', 'wallet'), undefined);
});

test('_readOutputSpendQueuePage', async(t) => {
    // its callers' forms, each engine's own (rowid and INDEXED BY on SQLite,
    // row_cursor and FORCE INDEX on MySQL): a page of every output after a
    // cursor, and a wallet's page by create_date
    TransactionSqlite.prototype.selfTestOutputPage = function(after, end, limit, walletKey, endDate) {
        return walletKey ?
               this._readOutputSpendQueuePage('INDEXED BY idx_transaction_output_address_key_identifier_create_date',
                   'o.address_key_identifier = ? AND o.create_date <= ? AND o.rowid <= ?', 'o.create_date, o.rowid', [walletKey, endDate, end], limit, true) :
               this._readOutputSpendQueuePage('NOT INDEXED', 'o.rowid > ? AND o.rowid <= ?', 'o.rowid', [after, end], limit);
    };
    TransactionMysql.prototype.selfTestOutputPage  = function(after, end, limit, walletKey, endDate) {
        return walletKey ?
               this._readOutputSpendQueuePage('FORCE INDEX (transaction_output_wallet_date)',
                   'o.address_key_identifier = ? AND o.create_date <= ? AND o.row_cursor <= ?', 'o.create_date, o.row_cursor', [walletKey, endDate, end], limit, true) :
               this._readOutputSpendQueuePage('', 'o.row_cursor > ? AND o.row_cursor <= ?', 'o.row_cursor', [after, end], limit);
    };
    try {
        const end    = await equal(SHARD_ZERO, 'getSpendQueueEnd', 'wallet', made.ledger.busyWallet);
        const page   = await equal(SHARD_ZERO, 'selfTestOutputPage', 10, end.max_cursor, 50);
        const wallet = await equal(SHARD_ZERO, 'selfTestOutputPage', 0, end.max_cursor, 50, made.ledger.busyWallet, end.cursor_date);
        t.diagnostic(`page after 10: ${page.length} (${page.filter(row => row.eligible).length} eligible); wallet's: ${wallet.length} (${wallet.filter(row => row.eligible).length} eligible)`);
        assert.ok(page.length === 50 && wallet.length === 50);
    }
    finally {
        delete TransactionSqlite.prototype.selfTestOutputPage;
        delete TransactionMysql.prototype.selfTestOutputPage;
    }
});

test('getSpendQueuePage', async(t) => {
    // as wallet-sync reads it: from the start, then after a cursor, of the
    // inputs and of the outputs
    const inputsEnd  = await equal(SHARD_ZERO, 'getSpendQueueEnd', 'inputs');
    const outputsEnd = await equal(SHARD_ZERO, 'getSpendQueueEnd', 'outputs');
    const inputs     = await equal(SHARD_ZERO, 'getSpendQueuePage', 'inputs', undefined, inputsEnd, 50);
    const later      = await equal(SHARD_ZERO, 'getSpendQueuePage', 'inputs', inputs[inputs.length - 1], inputsEnd, 50);
    const outputs    = await equal(SHARD_ZERO, 'getSpendQueuePage', 'outputs', undefined, outputsEnd, 50);
    const after      = await equal(SHARD_ZERO, 'getSpendQueuePage', 'outputs', outputs[outputs.length - 1], outputsEnd, 50);
    t.diagnostic(`inputs: ${inputs.length} then ${later.length} (${inputs.concat(later).filter(row => row.missing_transaction_id).length} naming a missing source); outputs: ${outputs.length} then ${after.length}`);
    assert.ok(inputs.length === 50 && later.length > 0 && outputs.length === 50 && after.length > 0);
    assert.ok(later[0].cursor > inputs[49].cursor && after[0].cursor > outputs[49].cursor);
});

test('getTransactionSignatures', async(t) => {
    const [transactionID] = await spentIn();
    const signers = await equal(SHARD_ZERO, 'getTransactionSignatures', transactionID);
    t.diagnostic(`signers of ${transactionID}: ${signers.length}, key ${signers[0] && signers[0].address_attribute.key_public}`);
    assert.ok(signers.length > 0);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getTransactionSignatures', 'no-such-transaction'), []);
});

test('getTransactionObjectBySpentOutputTransaction', async(t) => {
    // the transaction objects are kept in a cache both engines share by
    // name: each engine reads them fresh
    const uncached = async function(transactionID, spenders) {
        spenders.forEach(id => this.clearTransactionObjectCache(id));
        return this.getTransactionObjectBySpentOutputTransaction(transactionID);
    };
    TransactionSqlite.prototype.selfTestUncached = uncached;
    TransactionMysql.prototype.selfTestUncached  = uncached;
    try {
        const [transactionID] = await spentIn();
        const source   = (await sqliteGet(made.sqlite.main, 'SELECT output_transaction_id FROM transaction_input WHERE transaction_id = ? AND input_position = 0', [transactionID])).output_transaction_id;
        const spenders = (await sqliteAll(made.sqlite.main, 'SELECT transaction_id FROM transaction_input WHERE output_transaction_id = ?', [source])).map(row => row.transaction_id);
        const objects  = await equal(SHARD_ZERO, 'selfTestUncached', source, spenders);
        t.diagnostic(`spenders of ${source}: ${objects.map(row => `${row.transaction.transaction_id} (${row.transaction.transaction_input_list.length} in, ${row.transaction.transaction_output_list.length} out, ${row.transaction.transaction_signature_list.length} signed)`).join(', ')}`);
        assert.ok(objects.length > 0 && objects.every(row => row.transaction && row.transaction_input.output_transaction_id === source));
        assert.deepStrictEqual(await equal(SHARD_ZERO, 'selfTestUncached', 'no-such-transaction', []), []);
    }
    finally {
        delete TransactionSqlite.prototype.selfTestUncached;
        delete TransactionMysql.prototype.selfTestUncached;
    }
});

test('getTransactionByOffset', async(t) => {
    const first = await equal(SHARD_ZERO, 'getTransactionByOffset', 0);
    const tenth = await equal(SHARD_ZERO, 'getTransactionByOffset', 9);
    t.diagnostic(`at 0: ${first.transaction_id}, at 9: ${tenth.transaction_id}`);
    assert.strictEqual(await equal(SHARD_ZERO, 'getTransactionByOffset', 100000), undefined);
});

test('pruneShardZero retains the benchmark ledger with synthetic payload hashes on both engines', async(t) => {
    // The generator assigns unrelated payload hashes and transaction IDs.
    // Real signed copies are exercised in transaction-integrity.test.js.
    const fresh = async function(keys) {
        Object.keys(cache.cache).filter(store => store.startsWith('transaction_')).forEach(store => delete cache.cache[store]);
        return this.pruneShardZero(new Set(keys));
    };
    TransactionSqlite.prototype.selfTestFresh = fresh;
    TransactionMysql.prototype.selfTestFresh  = fresh;
    try {
        const before = await equal(SHARD_ZERO, 'getTransactionCount');
        const rows   = await sameAfter(SHARD_ZERO, 'selfTestFresh', [[made.ledger.busyWallet]],
            ['transaction', 'transaction_input', 'transaction_output', 'transaction_signature', 'transaction_parent', 'transaction_output_attribute']);
        const others = await sameAfter(SHARD_ZERO, 'selfTestFresh', [['no-such-wallet']], ['transaction', 'transaction_input', 'transaction_output']);
        t.diagnostic(`shard zero's transactions: ${before} before, ${rows.transaction.length} after keeping the busy wallet's, ${others.transaction.length} after keeping none`);
        assert.strictEqual(rows.transaction.length, before);
        assert.strictEqual(others.transaction.length, before);
    }
    finally {
        delete TransactionSqlite.prototype.selfTestFresh;
        delete TransactionMysql.prototype.selfTestFresh;
    }
});

test('getWalletSpendQueuePage', async(t) => {
    // as wallet-sync reads it: the busy wallet's queue page by page to its
    // end, each page after the last row of the one before
    const end   = await equal(SHARD_ZERO, 'getSpendQueueEnd', 'wallet', made.ledger.busyWallet);
    const pages = [];
    let after;
    for (let page = 0; page < 20; page++) {
        const rows = await equal(SHARD_ZERO, 'getWalletSpendQueuePage', made.ledger.busyWallet, after, end, 25);
        pages.push(rows.length);
        if (rows.length === 0) {
            break;
        }
        after = rows[rows.length - 1];
    }
    const total = await equal(SHARD_ZERO, 'countTransactionOutputs', {address_key_identifier: made.ledger.busyWallet});
    t.diagnostic(`busy wallet's queue pages: ${pages.join(', ')} of ${total} outputs`);
    assert.strictEqual(pages.reduce((sum, size) => sum + size, 0), total);
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'getWalletSpendQueuePage', undefined, undefined, end, 25), []);
});

test('_allRows: the wallet reads sent by query', async(t) => {
    // the statements core/wallet/wallet-page.js and ledger-read.js build for
    // each engine, sent by the MySQL repository's own _allRows (not
    // SQLite's, which calls the pool's all). WALLET_SUMMARY is chosen once,
    // when ledger-read.js loads (on SQLite here): each engine is given the
    // one a node started on it would load, then it is put back
    assert.notStrictEqual(TransactionMysql.prototype._allRows, TransactionSqlite.prototype._allRows);
    const ledgerRead      = require('../../core/wallet/ledger-read');
    const ledgerReadMysql = require('../../core/wallet/mysql/ledger-read');
    const config          = require('../../core/config/config').default;
    const summarySqlite   = ledgerRead.WALLET_SUMMARY;
    const summaryExport   = Object.getOwnPropertyDescriptor(ledgerRead, 'WALLET_SUMMARY');
    Object.defineProperty(ledgerRead, 'WALLET_SUMMARY', {
        configurable: true,
        enumerable  : true,
        get         : () => config.DATABASE_ENGINE === 'mysql' ? ledgerReadMysql.WALLET_SUMMARY : summarySqlite
    });
    let summary;
    try {
        summary = await equal(SHARD_ZERO, 'getWalletSummary', made.ledger.busyWallet);
    }
    finally {
        Object.defineProperty(ledgerRead, 'WALLET_SUMMARY', summaryExport);
    }
    const {parseOrder}               = require('../../core/wallet/wallet-page');
    const {PAID_ORDER, parseListOrder} = ledgerRead;
    const key       = made.ledger.busyWallet;
    const moves     = await equal(SHARD_ZERO, 'countWalletTransactionPage', key, {});
    const page      = await equal(SHARD_ZERO, 'listWalletTransactionPage', key, {}, parseOrder('transaction', 'amount desc'), 20);
    const unspent   = await equal(SHARD_ZERO, 'countUnspentOutputPage', key, {});
    const outputs   = await equal(SHARD_ZERO, 'listUnspentOutputPage', key, {}, parseOrder('unspent', 'transaction_date desc'), 20);
    const paid      = await equal(SHARD_ZERO, 'countOutputPaid', {key});
    const paidPage  = await equal(SHARD_ZERO, 'listOutputPaid', {key}, parseListOrder(PAID_ORDER.columns, PAID_ORDER.tail, 'create_date asc'), 20);
    const nodes     = await equal(SHARD_ZERO, 'listNodeTransactionCount', {dateBegin: 0});
    const inRange   = await equal(SHARD_ZERO, 'countTransactionInRange', {dateBegin: 0});
    t.diagnostic(`busy wallet: ${moves} transactions (${page.length} paged), ${unspent} unspent (${outputs.length} paged), ${paid} paid (${paidPage.length} paged); ${nodes.length} nodes, ${inRange} transactions in range; summary ${JSON.stringify(summary)}`);
    assert.ok(summary && Number(moves) > 20 && page.length === 20 && outputs.length === 20 && paidPage.length === 20 && nodes.length > 0 && Number(inRange) > 0);
});

test('getTransactionsNotHibernated', async(t) => {
    const config = require('../../core/config/config').default;
    const window = config.TRANSACTION_OUTPUT_REFRESH_OLDER_THAN;
    // the node's own window (minutes) holds none of the fixture's rows, dated
    // 2025; a window reaching back to a minute before the fixture's first
    // holds them all
    assert.deepStrictEqual(await equal('transaction', 'getTransactionsNotHibernated'), []);
    const {LEDGER} = require('./fixture');
    config.TRANSACTION_OUTPUT_REFRESH_OLDER_THAN = Math.floor((Date.now() / 1000 - (LEDGER.date - 60)) / 60);
    try {
        const rows = await equal('transaction', 'getTransactionsNotHibernated');
        t.diagnostic(`${rows.length} transactions in a window of ${config.TRANSACTION_OUTPUT_REFRESH_OLDER_THAN} minutes`);
        assert.ok(rows.length > 0);
    }
    finally {
        config.TRANSACTION_OUTPUT_REFRESH_OLDER_THAN = window;
    }
});
