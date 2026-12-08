// The transaction repository's writing methods on MySQL (the transaction-write
// lane) against SQLite's, on the fixture: each case leaves the same rows on
// both engines. The methods a case calls are planted on the repository by this
// test only. Run on the Starlink mini through ~/keel/rig/node-mysql.sh, which
// sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const _                     = require('lodash');
const database              = require('../../database/database').default;
const ntp                   = require('../../core/ntp').default;
const config                = require('../../core/config/config').default;
const walletUtils           = require('../../core/wallet/wallet-utils').default;
const {UNBOUND_SIGNER_STATUS} = require('../../core/wallet/wallet-utils');
const TransactionSqlite     = require('../../database/repositories/transaction').default;
const TransactionMysql      = require('../../database/repositories/mysql/transaction').default;
const {Ledger}              = require('../../benchmark/ledger-benchmark');
const {LEDGER}              = require('./fixture');
const {equal, fixture}      = require('./equal');

const STORED  = ['transaction', 'transaction_parent', 'transaction_signature'];
const PLANTED = ['testStoreStreamTransaction'];
// a create_date the store takes from the clock is "now" when within this many seconds
const NOW_SECONDS = 30;

let made;

/**
 * the fixture stream's next transaction, after the ledger's last: its parents
 * and the outputs it spends are the fixture's own
 */
function streamTransaction(addressVersion) {
    const ledger = new Ledger(LEDGER.seed, LEDGER.wallets, made.ledger.shardID, addressVersion);
    ledger.date  = LEDGER.date;
    for (let i = 0; i < LEDGER.transactions; i++) {
        ledger.next(ledger.date + i * 30);
    }
    return ledger.asObject(ledger.next(ledger.date + LEDGER.transactions * 30));
}

/**
 * the rows of the tables, a create_date of the stored transaction's rows that
 * the store took from the clock shown as "now"
 */
function storedRows(rowsOf, transactionID) {
    const now = Math.floor(Date.now() / 1000);
    return Promise.all(STORED.map(table => rowsOf(`SELECT * FROM \`${table}\``))).then(tables => {
        const result = {};
        STORED.forEach((table, i) => {
            result[table] = tables[i].map(row => {
                row = {...row};
                if ((row.transaction_id || row.transaction_id_child) === transactionID && Math.abs(Number(row.create_date) - now) <= NOW_SECONDS) {
                    row.create_date = 'now';
                }
                return row;
            });
        });
        return result;
    });
}

/**
 * the JSON transaction_store takes for a transaction the node receives from
 * the network, with the values addTransactionFromObject decides on SQLite
 */
function storeJson(transaction) {
    const transactionDate = Math.floor(new Date(transaction.transaction_date).getTime() / 1000);
    const expireDate      = ntp.now().getTime() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60 * 1000;
    return {
        transaction_id            : transaction.transaction_id,
        shard_id                  : transaction.shard_id,
        payload_hash              : transaction.payload_hash,
        version                   : transaction.version,
        node_id_origin            : transaction.node_id_origin,
        node_id_proxy             : transaction.node_id_proxy,
        transaction_date          : transactionDate,
        parent_date               : null,
        stable_date               : null,
        timeout_date              : null,
        status                    : Math.round(expireDate / 1000) < transactionDate ? 1 : 2,
        create_date               : Math.floor(ntp.now().getTime() / 1000),
        transaction_parent_list   : transaction.transaction_parent_list,
        transaction_signature_list: transaction.transaction_signature_list.map(signature => {
            const {address_base, signature: signed, ...signerFields} = signature;
            return {
                address_base,
                signature  : signed,
                status     : walletUtils.isValidTransactionSignerKey(signature) ? 1 : UNBOUND_SIGNER_STATUS,
                create_date: Math.floor(Date.now() / 1000),
                signer_data: JSON.stringify(signerFields)
            };
        })
    };
}

before(async() => {
    made = await fixture();
    // SQLite: the node's own addTransactionFromObject. The other shards'
    // writes it makes (the parents' parent date, the spent outputs) are not
    // transaction_store's: the node's shard list is empty while it runs.
    TransactionSqlite.prototype.testStoreStreamTransaction = async function() {
        const transaction = streamTransaction(this.addressRepository.getDefaultAddressVersion().version);
        const shards      = {applyShards: database.applyShards, firstShards: database.firstShards};
        database.applyShards = () => Promise.resolve([]);
        database.firstShards = () => Promise.resolve();
        try {
            await this.addTransactionFromObject(_.cloneDeep(transaction), false);
        }
        finally {
            Object.assign(database, shards);
        }
        return storedRows(sql => new Promise((resolve, reject) => this.database.all(sql, [], (err, rows) => err ? reject(err) : resolve(rows))), transaction.transaction_id);
    };
    // MySQL: one CALL transaction_store with its JSON
    TransactionMysql.prototype.testStoreStreamTransaction = async function() {
        const transaction = streamTransaction(this.addressRepository.getDefaultAddressVersion().version);
        await this.database.call('transaction_store', [JSON.stringify(storeJson(transaction))]);
        return storedRows(sql => this.database.query(sql), transaction.transaction_id);
    };
});

after(() => {
    for (const method of PLANTED) {
        delete TransactionSqlite.prototype[method];
        delete TransactionMysql.prototype[method];
    }
});

test('transaction_store writes a transaction\'s row, parents and signatures as addTransactionFromObject does', async(t) => {
    const rows        = await equal('transaction', 'testStoreStreamTransaction');
    // its id and parents do not depend on the address version
    const transaction = streamTransaction();
    const stored      = rows.transaction.filter(row => row.transaction_id === transaction.transaction_id);
    const parents     = rows.transaction_parent.filter(row => row.transaction_id_child === transaction.transaction_id);
    const signatures  = rows.transaction_signature.filter(row => row.transaction_id === transaction.transaction_id);
    t.diagnostic(`stored ${transaction.transaction_id}: 1 row, ${parents.length} parents, ${signatures.length} signatures, equal on both engines`);
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(parents.length, transaction.transaction_parent_list.length);
    assert.ok(parents.length > 0);
    assert.strictEqual(signatures.length, 1);
    assert.strictEqual(stored[0].create_date, 'now');
});
