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

// the tables the store writes in the shard's database, and the one in shard zero's
const STORED  = ['transaction', 'transaction_parent', 'transaction_signature', 'transaction_input', 'transaction_output', 'transaction_output_attribute'];
const STORED_SHARD_ZERO = ['address'];
const PLANTED = ['testStoreStreamTransaction'];
// a date the store takes from the clock is "now" when within this many seconds
const NOW_SECONDS = 30;

let made;

/**
 * the fixture stream's next transaction, after the ledger's last: its parents
 * and the outputs it spends are the fixture's own. Its fee output carries the
 * transaction_fee attribute a wallet's transaction carries
 * (wallet-utils.signTransaction).
 */
function streamTransaction(addressVersion) {
    const ledger = new Ledger(LEDGER.seed, LEDGER.wallets, made.ledger.shardID, addressVersion);
    ledger.date  = LEDGER.date;
    for (let i = 0; i < LEDGER.transactions; i++) {
        ledger.next(ledger.date + i * 30);
    }
    const transaction                        = ledger.asObject(ledger.next(ledger.date + LEDGER.transactions * 30));
    transaction.transaction_output_attribute = {
        transaction_fee: [
            {
                node_id_proxy  : transaction.node_id_proxy,
                fee_type       : 'transaction_fee_default',
                output_position: -1
            }
        ]
    };
    return transaction;
}

/**
 * the rows of the tables, a date the store took from the clock shown as "now"
 * (the fixture's own dates are in 2025)
 */
function storedRows(rowsOf, shardZero) {
    const now  = Math.floor(Date.now() / 1000);
    const from = [...STORED.map(table => `\`${table}\``), ...STORED_SHARD_ZERO.map(table => `${shardZero}.\`${table}\``)];
    return Promise.all(from.map(table => rowsOf(`SELECT * FROM ${table}`))).then(tables => {
        const result = {};
        [...STORED, ...STORED_SHARD_ZERO].forEach((table, i) => {
            result[table] = tables[i].map(row => {
                row = {...row};
                for (const column of Object.keys(row)) {
                    if (column.endsWith('_date') && row[column] !== null && Math.abs(Number(row[column]) - now) <= NOW_SECONDS) {
                        row[column] = 'now';
                    }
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
function storeJson(transaction, normalization) {
    const transactionDate = Math.floor(new Date(transaction.transaction_date).getTime() / 1000);
    const expireDate      = ntp.now().getTime() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60 * 1000;
    const status          = Math.round(expireDate / 1000) < transactionDate ? 1 : 2;
    const unbound         = transaction.transaction_signature_list.some(signature => !walletUtils.isValidTransactionSignerKey(signature));
    const address         = item => ({
        address               : item.address_base + item.address_version + item.address_key_identifier,
        address_base          : item.address_base,
        address_version       : item.address_version,
        address_key_identifier: item.address_key_identifier
    });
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
        status,
        create_date               : Math.floor(ntp.now().getTime() / 1000),
        transaction_parent_list   : transaction.transaction_parent_list,
        transaction_input_list    : transaction.transaction_input_list.map(input => ({
            input_position         : input.input_position,
            ...address(input),
            output_transaction_id  : input.output_transaction_id,
            output_position        : input.output_position,
            output_transaction_date: input.output_transaction_date,
            output_shard_id        : input.output_shard_id,
            double_spend_date      : null,
            status,
            create_date            : Math.floor(Date.now() / 1000)
        })),
        output_spent_date         : unbound ? null : Math.floor(ntp.now().getTime() / 1000),
        // spent_date: the earliest an input already stored spends it with (none for a new transaction)
        transaction_output_list          : transaction.transaction_output_list.map(output => ({
            output_position  : output.output_position,
            ...address(output),
            amount           : output.amount,
            spent_date       : null,
            stable_date      : null,
            double_spend_date: null,
            status,
            create_date      : Math.floor(Date.now() / 1000)
        })),
        transaction_output_attribute_list: Object.entries(transaction.transaction_output_attribute || {}).map(([type, value]) => ({
            attribute_type_id: normalization.get(type),
            value            : JSON.stringify(value)
        })),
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

/**
 * the node holds no address of the transaction's receiver (and no key of it)
 */
async function forgetReceiver(transaction, shardZero, run) {
    const receiver = transaction.transaction_output_list.find(output => output.output_position === 0).address_base;
    await run(`DELETE FROM ${shardZero}.address_attribute WHERE address_base = ?`, [receiver]);
    await run(`DELETE FROM ${shardZero}.address WHERE address_base = ?`, [receiver]);
}

before(async() => {
    made = await fixture();
    // SQLite: the node's own addTransactionFromObject, its shards being only
    // the one this repository writes, as transaction_store runs in one
    // database. The parents' parent date it writes is not transaction_store's
    // (updateTransactionParentDate): it finds no parent while it runs.
    TransactionSqlite.prototype.testStoreStreamTransaction = async function(newReceiver) {
        const transaction = streamTransaction(this.addressRepository.getDefaultAddressVersion().version);
        const run         = (sql, parameters) => new Promise((resolve, reject) => this.database.run(sql, parameters, err => err ? reject(err) : resolve()));
        if (newReceiver) {
            await forgetReceiver(transaction, 'shard_zero', run);
        }
        const shards      = {applyShards: database.applyShards, firstShards: database.firstShards, getRepository: database.getRepository};
        const own         = this;
        database.getRepository = function(name, shardID) {
            return name === 'transaction' && shardID === made.ledger.shardID ? own : shards.getRepository.call(this, name, shardID);
        };
        database.applyShards   = func => Promise.all([func(made.ledger.shardID)]);
        database.firstShards   = () => Promise.resolve();
        try {
            await this.addTransactionFromObject(_.cloneDeep(transaction), false);
        }
        finally {
            Object.assign(database, shards);
        }
        // the shard's SQLite database has shard zero's attached as shard_zero
        return storedRows(sql => new Promise((resolve, reject) => this.database.all(sql, [], (err, rows) => err ? reject(err) : resolve(rows))), 'shard_zero');
    };
    // MySQL: one CALL transaction_store with its JSON
    TransactionMysql.prototype.testStoreStreamTransaction = async function(newReceiver) {
        const transaction = streamTransaction(this.addressRepository.getDefaultAddressVersion().version);
        if (newReceiver) {
            await forgetReceiver(transaction, this.shardZero, (sql, parameters) => this.database.query(sql, parameters));
        }
        await this.database.call('transaction_store', [JSON.stringify(storeJson(transaction, this.normalizationRepository))]);
        return storedRows(sql => this.database.query(sql), this.shardZero);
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

test('transaction_store writes the inputs and marks the outputs they spend as spent, as addTransactionFromObject does', async(t) => {
    const rows        = await equal('transaction', 'testStoreStreamTransaction');
    const transaction = streamTransaction();
    const inputs      = rows.transaction_input.filter(row => row.transaction_id === transaction.transaction_id);
    const spent       = rows.transaction_output.filter(row => transaction.transaction_input_list.some(input => input.output_transaction_id === row.transaction_id && input.output_position === row.output_position));
    t.diagnostic(`stored ${transaction.transaction_id}: ${inputs.length} inputs; of the outputs they spend ${spent.length} in this shard, marked spent now: ${spent.filter(row => row.is_spent === 1 && row.spent_date === 'now').length}; equal on both engines`);
    assert.strictEqual(inputs.length, transaction.transaction_input_list.length);
    assert.ok(inputs.length > 0);
    assert.ok(spent.length > 0);
    assert.ok(spent.every(row => row.is_spent === 1 && row.spent_date === 'now'));
});

test('transaction_store writes the outputs, their attributes and any new address, as addTransactionFromObject does', async(t) => {
    const rows        = await equal('transaction', 'testStoreStreamTransaction', true);
    const transaction = streamTransaction();
    const outputs     = rows.transaction_output.filter(row => row.transaction_id === transaction.transaction_id);
    const attributes  = rows.transaction_output_attribute.filter(row => row.transaction_id === transaction.transaction_id);
    const added       = rows.address.filter(row => row.create_date === 'now');
    t.diagnostic(`stored ${transaction.transaction_id}: ${outputs.length} outputs, ${attributes.length} output attributes, ${added.length} new addresses of ${rows.address.length}; equal on both engines`);
    assert.strictEqual(outputs.length, transaction.transaction_output_list.length);
    assert.strictEqual(attributes.length, 1);
    assert.ok(added.length > 0);
    assert.ok(added.every(row => row.address_base === transaction.transaction_output_list.find(output => output.output_position === 0).address_base));
});
