// The wallet pages' reads written for MySQL (core/wallet/mysql/ledger-read.js,
// core/wallet/mysql/wallet-page.js) answer as SQLite's do, on the fixture,
// through the transaction repository's methods the pages call. Run on the
// Starlink mini through ~/keel/rig/node-mysql.sh wallet, which sets
// MILLIX_DATABASE_*.
//
// The repository sends these reads through _allRows, which on MySQL has no
// form of its own yet (it calls the pool's all, which refuses): this test
// plants one that sends the same statement by the pool's query, and takes it
// away after.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert         = require('node:assert');
const sqlite3        = require('sqlite3');
require('../../database/database');
const TransactionSqlite = require('../../database/repositories/transaction').default;
const TransactionMysql  = require('../../database/repositories/mysql/transaction').default;
const ledgerRead      = require('../../core/wallet/ledger-read');
const ledgerReadMysql = require('../../core/wallet/mysql/ledger-read');
const config          = require('../../core/config/config').default;
const {PAID_ORDER, parseListOrder} = ledgerRead;
const {equal, fixture} = require('./equal');

// the fixture's wallets hold their outputs in shard zero (the main database)
const SHARD_ZERO = {name: 'transaction', shard: 'shard_zero'};
const METADATA   = 'Adl87cz8kC190Nqc';

let made, busyAddress, dateMiddle, createMiddle, attributeIDs;
const hadAllRows = Object.prototype.hasOwnProperty.call(TransactionMysql.prototype, '_allRows');

// WALLET_SUMMARY is a statement, not a function: ledger-read.js chooses it
// once, when it loads, by the engine the node starts with. This process
// loaded it on SQLite and then switches engines, so each engine is given the
// statement a node started on it would have loaded
const summarySqlite = ledgerRead.WALLET_SUMMARY;
const summaryExport = Object.getOwnPropertyDescriptor(ledgerRead, 'WALLET_SUMMARY');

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
    made         = await fixture();
    busyAddress  = (await sqliteGet(made.sqlite.main,
        'SELECT address FROM transaction_output WHERE address_key_identifier = ? GROUP BY address ORDER BY COUNT(*) DESC, address LIMIT 1',
        [made.ledger.busyWallet])).address;
    const middle = await sqliteGet(made.sqlite.main,
        'SELECT (MIN(t.transaction_date) + MAX(t.transaction_date)) / 2 AS date_middle, (MIN(t.create_date) + MAX(t.create_date)) / 2 AS create_middle FROM transaction_output o JOIN `transaction` t ON t.transaction_id = o.transaction_id WHERE o.address_key_identifier = ?',
        [made.ledger.busyWallet]);
    dateMiddle   = middle.date_middle;
    createMiddle = middle.create_middle;
    // transactions paying the busy wallet, to carry planted data
    attributeIDs = (await sqliteAll(made.sqlite.main,
        'SELECT DISTINCT transaction_id FROM transaction_output WHERE address_key_identifier = ? ORDER BY transaction_id LIMIT 6',
        [made.ledger.busyWallet])).map(row => row.transaction_id);

    assert.notStrictEqual(summarySqlite, ledgerReadMysql.WALLET_SUMMARY, 'ledger-read.js loaded on SQLite');
    Object.defineProperty(ledgerRead, 'WALLET_SUMMARY', {
        configurable: true,
        enumerable  : true,
        get         : () => config.DATABASE_ENGINE === 'mysql' ? ledgerReadMysql.WALLET_SUMMARY : summarySqlite
    });
    if (!hadAllRows) {
        TransactionMysql.prototype._allRows = function(sql, parameters) {
            return this.database.query(sql, parameters);
        };
    }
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

after(() => {
    Object.defineProperty(ledgerRead, 'WALLET_SUMMARY', summaryExport);
    if (!hadAllRows) {
        delete TransactionMysql.prototype._allRows;
    }
    delete TransactionSqlite.prototype.selfTestPlantThen;
    delete TransactionMysql.prototype.selfTestPlantThen;
});

// data on some of the busy wallet's transactions (the fixture has none), the
// same rows in the same order on both engines: SQLite's rowid and MySQL's
// row_cursor count them alike
const PLANT = 'INSERT INTO transaction_output_attribute (transaction_id, attribute_type_id, shard_id, value, status, create_date) VALUES (?, ?, ?, ?, 1, 1735689600)';

function attributes() {
    return attributeIDs.map((id, n) => [PLANT, [id, n === 5 ? 'planted0000000000000' : METADATA, 'shard', n % 2 ? `{"file_list":[],"note":"needle ${n}"}` : '{"file_list":[]}']]);
}

const order = orderBy => parseListOrder(PAID_ORDER.columns, PAID_ORDER.tail, orderBy);

test('outputPaidQuery: list_transaction_output_paid', async(t) => {
    const key   = made.ledger.busyWallet;
    const total = await equal(SHARD_ZERO, 'countOutputPaid', {key});
    const first = await equal(SHARD_ZERO, 'listOutputPaid', {key}, order('create_date asc'), 20);
    const last  = await equal(SHARD_ZERO, 'listOutputPaid', {key}, order('transaction_date desc'), 20);
    t.diagnostic(`busy wallet: ${total} outputs paid`);
    assert.ok(total > 20 && first.length === 20 && last.length === 20);

    // one address, dates from the middle, fee left out
    const filter = {key, address: busyAddress, dateBegin: dateMiddle, createDateBegin: createMiddle, includeFee: false};
    const some   = await equal(SHARD_ZERO, 'countOutputPaid', filter);
    await equal(SHARD_ZERO, 'listOutputPaid', filter, order('transaction_date asc'), 50);
    t.diagnostic(`${busyAddress} from the middle, no fee: ${some}`);
    assert.ok(some > 0 && some < total);

    // the data the transactions carry, and only those containing a text
    const withData = await equal(SHARD_ZERO, 'selfTestPlantThen', attributes(), 'listOutputPaid', {key}, order('create_date asc'), 2000);
    assert.ok(withData.some(row => row.attribute_value !== null));
    const needle   = await equal(SHARD_ZERO, 'selfTestPlantThen', attributes(), 'listOutputPaid', {key, contains: 'needle'}, order('create_date desc'), 20);
    t.diagnostic(`outputs whose data contains "needle": ${needle.length}`);
    assert.ok(needle.length > 0 && needle.every(row => row.attribute_value.includes('needle')));

    assert.strictEqual(await equal(SHARD_ZERO, 'countOutputPaid', {key: 'no-such-wallet'}), 0);
});

test('attributeWindowQuery: list_transaction_output_attribute_window', async(t) => {
    const window = filter => equal(SHARD_ZERO, 'selfTestPlantThen', attributes(), 'listAttributeWindow', filter);
    const all    = await window({cursorBegin: 0, cursorEnd: 100, limit: 100});
    const back   = await window({cursorBegin: 1, cursorEnd: 5, desc: true, limit: 2});
    const needle = await window({cursorBegin: 0, cursorEnd: 100, contains: 'needle', limit: 100});
    const other  = await window({cursorBegin: 0, cursorEnd: 100, attributeTypeID: 'planted0000000000000', limit: 100});
    t.diagnostic(`window: ${all.length} rows, ${back.length} back from 5, ${needle.length} with "needle", ${other.length} of the other type`);
    assert.strictEqual(all.length, 5);
    assert.deepStrictEqual(back.map(row => Number(row.cursor)), [5, 4]);
    assert.strictEqual(needle.length, 2);
    assert.strictEqual(other.length, 1);
    assert.strictEqual((await equal('transaction', 'listAttributeWindow', {cursorBegin: 0, cursorEnd: 100, limit: 10})).length, 0);
});

test('nodeTransactionCountQuery: list_node_transaction_count', async(t) => {
    const dates = await sqliteGet(made.sqlite.main, 'SELECT MIN(transaction_date) AS first, MAX(transaction_date) AS last FROM `transaction`');
    const third = Math.floor((dates.last - dates.first) / 3);
    for (const shard of [SHARD_ZERO, 'transaction']) {
        const name  = typeof shard === 'string' ? 'the ledger\'s shard' : 'shard zero';
        const all   = await equal(shard, 'listNodeTransactionCount', {dateBegin: dates.first});
        const late  = await equal(shard, 'listNodeTransactionCount', {dateBegin: dates.last - third});
        const mid   = await equal(shard, 'listNodeTransactionCount', {dateBegin: dates.first + third, dateEnd: dates.last - third});
        const count = await equal(shard, 'countTransactionInRange', {dateBegin: dates.first + third, dateEnd: dates.last - third});
        const lateN = await equal(shard, 'countTransactionInRange', {dateBegin: dates.last - third});
        t.diagnostic(`${name}: ${all.length} nodes in all, ${late.length} late, ${mid.length} in the middle third; ${count} transactions in it, ${lateN} late`);
        if (shard === SHARD_ZERO) {
            assert.ok(all.length > 0 && count > 0 && lateN > 0);
            assert.ok(all.some(row => row.transaction_proxied_count > 0 && row.proxy_fee_address));
        }
    }
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listNodeTransactionCount', {dateBegin: 4102444800}), []);
});

test('WALLET_SUMMARY: get_wallet_summary', async(t) => {
    // a quiet wallet: the one paid least in shard zero
    const quiet = (await sqliteGet(made.sqlite.main,
        'SELECT address_key_identifier AS k FROM transaction_output WHERE output_position >= 0 GROUP BY address_key_identifier ORDER BY COUNT(*), address_key_identifier LIMIT 1')).k;
    for (const key of [made.ledger.busyWallet, quiet]) {
        const zero   = await equal(SHARD_ZERO, 'getWalletSummary', key);
        const ledger = await equal('transaction', 'getWalletSummary', key);
        t.diagnostic(`${key}: shard zero ${JSON.stringify(zero)}; the ledger's shard ${ledger.transaction_count} transactions`);
        assert.ok(zero.transaction_count > 0 && Number(zero.amount_output) > 0);
    }
    const busy = await equal(SHARD_ZERO, 'getWalletSummary', made.ledger.busyWallet);
    assert.ok(busy.transaction_paid_count > 0 && busy.transaction_received_count > 0 && Number(busy.amount_fee) > 0);
    const none = await equal(SHARD_ZERO, 'getWalletSummary', 'no-such-wallet');
    assert.strictEqual(none.transaction_count, 0);
});

test('paymentReceivedQuery: list_payment_received', async(t) => {
    const key   = made.ledger.busyWallet;
    const page  = await equal(SHARD_ZERO, 'listPaymentReceived', {key}, 20);
    const older = await equal(SHARD_ZERO, 'listPaymentReceived', {key, createDateEnd: createMiddle}, 20);
    const total = await equal(SHARD_ZERO, 'getPaymentReceivedTotal', {key});
    const other = await equal('transaction', 'getPaymentReceivedTotal', {key});
    t.diagnostic(`busy wallet: ${total.transaction_output_count} payments received, ${total.amount_total} in all; ${page.length} on the first page, ${older.length} before the middle; the ledger's shard ${other.transaction_output_count}`);
    assert.ok(page.length === 20 && older.length > 0 && Number(total.transaction_output_count) > 20);
    assert.ok(page.every(row => row.address_key_identifier_sender && row.address_key_identifier_sender !== key && row.sender_count > 0));
    assert.strictEqual(Number((await equal(SHARD_ZERO, 'getPaymentReceivedTotal', {key: 'no-such-wallet'})).transaction_output_count), 0);
});

test('sentRawQuery: list_transaction_output_attribute_sent', async(t) => {
    const key  = made.ledger.busyWallet;
    // data on transactions the busy wallet sent, and whom the first one paid
    const sent = (await sqliteAll(made.sqlite.main,
        'SELECT DISTINCT i.transaction_id FROM transaction_input i WHERE i.address_key_identifier = ? ORDER BY i.transaction_id LIMIT 6', [key])).map(row => row.transaction_id);
    const paid = (await sqliteGet(made.sqlite.main,
        'SELECT address_key_identifier AS k FROM transaction_output WHERE transaction_id = ? AND address_key_identifier <> ? AND output_position >= 0 LIMIT 1', [sent[0], key])).k;
    const plants = sent.map((id, n) => [PLANT, [id, n === 5 ? 'planted0000000000000' : METADATA, 'shard', `{"file_list":[],"n":${n}}`]]);
    const order  = parseListOrder(ledgerRead.SENT_ORDER.columns, ledgerRead.SENT_ORDER.tail, 'create_date desc');
    const byDate = parseListOrder(ledgerRead.SENT_ORDER.columns, ledgerRead.SENT_ORDER.tail, 'transaction_date asc');
    const raw    = (query, filter, o = order, limit = 20) => equal(SHARD_ZERO, 'selfTestPlantThen', plants, 'listSentRaw', query, filter, o, limit);
    const all    = await raw({}, {key});
    const ids    = await raw({}, {key, idsOnly: true}, byDate);
    const to     = await raw({}, {key, counterparty: paid});
    const other  = await raw({}, {key, attributeTypeID: 'planted0000000000000'});
    const stable = await raw({p0: 0, p3: 1, p8: 1}, {key}, byDate, 3);
    t.diagnostic(`busy wallet sent with data: ${all.length}; ids only ${ids.length}; to ${paid} ${to.length}; of the other type ${other.length}; stable and valid, first 3: ${stable.length}`);
    assert.strictEqual(all.length, 5);
    assert.ok(all.every(row => row.attribute_value) && ids.every(row => row.attribute_value === undefined));
    assert.ok(to.length >= 1 && to.length <= 5);
    assert.strictEqual(other.length, 1);
    assert.strictEqual((await equal(SHARD_ZERO, 'listSentRaw', {}, {key}, order, 20)).length, 0);
});

test('WALLET_TRANSACTION: list_wallet_transaction_page', async(t) => {
    const {parseOrder} = require('../../core/wallet/wallet-page');
    const key = made.ledger.busyWallet;
    const total = await equal(SHARD_ZERO, 'countWalletTransactionPage', key, {});
    const notOwn = await equal(SHARD_ZERO, 'countWalletTransactionPage', key, {own: false});
    for (const orderBy of ['transaction_date desc', 'amount asc', 'type desc']) {
        const rows = await equal(SHARD_ZERO, 'listWalletTransactionPage', key, {}, parseOrder('transaction', orderBy), 20);
        assert.strictEqual(rows.length, 20);
    }
    const rows = await equal(SHARD_ZERO, 'listWalletTransactionPage', key, {own: false}, parseOrder('transaction', 'amount desc'), 1000);
    t.diagnostic(`busy wallet: ${total} transactions, ${notOwn} not its own moves`);
    assert.ok(total > notOwn && notOwn > 0 && rows.length === Number(notOwn));
    assert.ok(rows.some(row => row.withdrawal) && rows.some(row => !row.withdrawal));
    assert.strictEqual(Number(await equal('transaction', 'countWalletTransactionPage', 'no-such-wallet', {})), 0);
    // a search: the start of a transaction id, an amount the transaction moved for the wallet, a key it was with
    const {parseSearch} = require('../../core/wallet/wallet-page');
    const sample = rows.find(row => row.withdrawal && Number(row.amount_net) !== 0);
    const other  = await sqliteGet(made.sqlite.main, 'SELECT address_key_identifier FROM transaction_output WHERE transaction_id = ? AND address_key_identifier <> ? AND output_position >= 0 LIMIT 1', [sample.transaction_id, key]);
    const byID   = await equal(SHARD_ZERO, 'listWalletTransactionPage', key, {search: parseSearch(sample.transaction_id.substring(0, 6))}, parseOrder('transaction', 'transaction_date desc'), 20);
    const byAmt  = await equal(SHARD_ZERO, 'listWalletTransactionPage', key, {search: parseSearch(String(Math.abs(Number(sample.amount_net))))}, parseOrder('transaction', 'amount asc'), 20);
    const byKey  = await equal(SHARD_ZERO, 'countWalletTransactionPage', key, {own: false, search: parseSearch(other.address_key_identifier)});
    const byOwn  = await equal(SHARD_ZERO, 'countWalletTransactionPage', key, {search: parseSearch(key)});
    const none   = await equal(SHARD_ZERO, 'countWalletTransactionPage', key, {search: parseSearch('zzzz')});
    t.diagnostic(`busy wallet search: ${byID.length} by id start, ${byAmt.length} by amount ${Math.abs(Number(sample.amount_net))}, ${byKey} with ${other.address_key_identifier}, ${byOwn} by its own key, ${none} by zzzz`);
    assert.ok(byID.some(row => row.transaction_id === sample.transaction_id));
    assert.ok(byAmt.some(row => row.transaction_id === sample.transaction_id));
    assert.ok(Number(byKey) >= 1);
    assert.strictEqual(Number(byOwn), 0);
    assert.strictEqual(Number(none), 0);
});

test('unspentOutputQuery: list_unspent_output_page', async(t) => {
    const {parseOrder, parseSearch} = require('../../core/wallet/wallet-page');
    const key   = made.ledger.busyWallet;
    const total = await equal(SHARD_ZERO, 'countUnspentOutputPage', key, {});
    for (const orderBy of ['transaction_date desc', 'amount asc', 'stable_date desc']) {
        const rows = await equal(SHARD_ZERO, 'listUnspentOutputPage', key, {}, parseOrder('unspent', orderBy), 20);
        assert.strictEqual(rows.length, Math.min(20, Number(total)));
    }
    const first  = (await sqliteGet(made.sqlite.main, 'SELECT transaction_id, amount FROM transaction_output WHERE address_key_identifier = ? AND is_spent = 0 ORDER BY transaction_id LIMIT 1', [key]));
    const stable = await equal(SHARD_ZERO, 'countUnspentOutputPage', key, {isStable: 1});
    const byID   = await equal(SHARD_ZERO, 'listUnspentOutputPage', key, {search: parseSearch(first.transaction_id.substring(0, 8))}, parseOrder('unspent', 'transaction_date asc'), 20);
    const byAmt  = await equal(SHARD_ZERO, 'countUnspentOutputPage', key, {isStable: 1, search: parseSearch(String(first.amount))});
    const byKey  = await equal(SHARD_ZERO, 'countUnspentOutputPage', key, {search: parseSearch(key)});
    t.diagnostic(`busy wallet: ${total} unspent, ${stable} stable; ${byID.length} by id start, ${byAmt} by amount, ${byKey} by a key alone`);
    assert.ok(Number(total) > 20 && byID.length >= 1 && Number(byAmt) >= 1);
    assert.strictEqual(Number(byKey), 0);
});
