// The transaction repository's writing methods on MySQL (the transaction-write
// lane) against SQLite's, on the fixture: each case leaves the same rows on
// both engines. The methods a case calls are planted on the repository by this
// test only. Run on the Starlink mini through ~/keel/rig/node-mysql.sh, which
// sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
// the statements the MySQL side sends, as test/engines/equal.js gathers them
const SQL_LOG               = process.env.MILLIX_SQL_LOG;
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const fs                    = require('fs');
const _                     = require('lodash');
const database              = require('../../database/database').default;
const ntp                   = require('../../core/ntp').default;
const config                = require('../../core/config/config').default;
const walletUtils           = require('../../core/wallet/wallet-utils').default;
const wallet                = require('../../core/wallet/wallet').default;
const {UNBOUND_SIGNER_STATUS} = require('../../core/wallet/wallet-utils');
const TransactionSqlite     = require('../../database/repositories/transaction').default;
const TransactionMysql      = require('../../database/repositories/mysql/transaction').default;
const {Ledger}              = require('../../benchmark/ledger-benchmark');
const {LEDGER, ROW_CURSOR_TABLES} = require('./fixture');
const {equal, sameAfter, fixture} = require('./equal');

// the tables a store writes: the ledger's in the shard's database and in shard
// zero's (the main one, shown as zero.<table>), and the addresses
const LEDGER_TABLES = ['transaction', 'transaction_parent', 'transaction_signature', 'transaction_input', 'transaction_output', 'transaction_output_attribute'];
const PLANTED       = ['testStoreStreamTransaction', 'testStoreStream', 'testCopyTransaction', 'testUpdateOutputAttribute', 'testAtNow', 'testCalls', 'testCall', 'testTimeoutSwitchedOn', 'testNotified', 'testCheckup'];
// a date the store takes from the clock is "now" when within this many seconds
const NOW_SECONDS   = 30;
// the MySQL stores of the stream that run at once
const AT_ONCE       = 8;

let made;

/**
 * a transaction of the stream as a wallet's carries it: its fee output with the
 * transaction_fee attribute (wallet-utils.signTransaction)
 */
function asStored(ledger, transaction) {
    const object                        = ledger.asObject(transaction);
    object.transaction_output_attribute = {
        transaction_fee: [
            {
                node_id_proxy  : object.node_id_proxy,
                fee_type       : 'transaction_fee_default',
                output_position: -1
            }
        ]
    };
    return object;
}

/**
 * the fixture's stream: its 2,000 transactions, each with whether the fixture
 * keeps it in shard zero (a busy wallet's), and the one after them
 */
function stream(addressVersion) {
    const ledger = new Ledger(LEDGER.seed, LEDGER.wallets, made.ledger.shardID, addressVersion);
    ledger.date  = LEDGER.date;
    const list   = [];
    for (let i = 0; i < LEDGER.transactions; i++) {
        const transaction = ledger.next(ledger.date + i * 30);
        list.push({
            transaction: asStored(ledger, transaction),
            shardZero  : transaction.isBusy
        });
    }
    return {
        list,
        next: asStored(ledger, ledger.next(ledger.date + LEDGER.transactions * 30))
    };
}

/**
 * the fixture stream's next transaction, after the ledger's last: its parents
 * and the outputs it spends are the fixture's own
 */
function streamTransaction(addressVersion) {
    return stream(addressVersion).next;
}

/**
 * shard zero's transaction repository beside a shard's, on the database the
 * address repository uses (the main one)
 */
function shardZeroOf(own) {
    const zero = new own.constructor(own.addressRepository.database);
    zero.setNormalizationRepository(own.normalizationRepository);
    zero.setAddressRepository(own.addressRepository);
    return zero;
}

/**
 * runs fn while the node's shards are shard zero and this shard, with their
 * repositories (the node's database object is not the one each test copy
 * started)
 */
async function withShards(own, zero, fn) {
    const saved   = {applyShards: database.applyShards, firstShards: database.firstShards, getRepository: database.getRepository};
    const shards  = {shard_zero: zero, [made.ledger.shardID]: own};
    const ordered = ['shard_zero', made.ledger.shardID];
    database.getRepository = function(name, shardID) {
        return name === 'transaction' ? shards[shardID || 'shard_zero'] : saved.getRepository.call(this, name, shardID);
    };
    // as database.applyShards: shard zero first, a failed shard answers [], the answers flattened
    database.applyShards = async func => {
        const answers = [];
        for (const shardID of ordered) {
            answers.push(await func(shardID).catch(() => []));
        }
        return [].concat(...answers);
    };
    // as database.firstShards: the first shard whose answer comes
    database.firstShards = async func => {
        for (const shardID of ordered) {
            const answer = await func(shardID).catch(() => undefined);
            if (answer) {
                return answer;
            }
        }
    };
    try {
        return await fn();
    }
    finally {
        Object.assign(database, saved);
    }
}

/**
 * the rows of the tables in the shard's database and in shard zero's, and the
 * addresses; a date the store took from the clock shown as "now" (the
 * fixture's own dates are in 2025)
 */
function storedRows(rowsOf, shardZero) {
    const now  = Math.floor(Date.now() / 1000);
    const read = sql => unlogged(() => rowsOf(sql));
    const from = [
        ...LEDGER_TABLES.map(table => [table, `\`${table}\``]),
        ...LEDGER_TABLES.map(table => [`zero.${table}`, `${shardZero}.\`${table}\``]),
        ['address', `${shardZero}.\`address\``]
    ];
    return Promise.all(from.map(([, table]) => read(`SELECT * FROM ${table}`))).then(tables => {
        const result = {};
        from.forEach(([name], i) => {
            result[name] = tables[i].map(row => {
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
 * the rows of a ledger stored again after it was emptied, each with a cursor
 * of its own: SQLite's rowid starts over from 1 on an emptied table and
 * MySQL's row_cursor (AUTO_INCREMENT) keeps counting, with gaps where 8
 * stores run at once, so a stored row's cursor is checked to be its own (a
 * positive number no other row of its table has) and then shown as "stored"
 */
function storedCursors(result) {
    for (const [name, rows] of Object.entries(result)) {
        if (!ROW_CURSOR_TABLES.includes(name.replace(/^zero\./, ''))) {
            continue;
        }
        const cursors = rows.map(row => Number(row.row_cursor));
        assert.ok(cursors.every(cursor => cursor > 0), `${name}: every stored row has a cursor`);
        assert.strictEqual(new Set(cursors).size, cursors.length, `${name}: no two stored rows share a cursor`);
        rows.forEach(row => (row.row_cursor = 'stored'));
    }
    return result;
}

/**
 * resolves once the SQLite pool has no job queued or running: develop's
 * resetTransaction and deleteTransactions send their statements to different
 * workers (pool.serialize does nothing) and resolve on the last one, so a
 * read right after could run before the others land
 */
async function settled(database) {
    while (database.workerList && (database.queue.length > 0 || database.workerList.some(worker => worker.job))) {
        await new Promise(resolve => setTimeout(resolve, 5));
    }
}

/**
 * the rows of the tables timeoutTransaction writes
 */
async function timeoutRows(rowsOf, transactionID) {
    const rows = {};
    for (const table of ['transaction', 'transaction_signature', 'transaction_input', 'transaction_output']) {
        rows[table] = await unlogged(() => rowsOf(`SELECT * FROM \`${table}\``));
    }
    return rows;
}

/**
 * runs fn without its MySQL statements in MILLIX_SQL_LOG: the test's own
 * emptying, setting up and reading back are not the repository's statements
 * (scripts/mysql/explain-check.js checks only those)
 */
async function unlogged(fn) {
    const log = process.env.MILLIX_SQL_LOG;
    delete process.env.MILLIX_SQL_LOG;
    try {
        return await fn();
    }
    finally {
        if (log !== undefined) {
            process.env.MILLIX_SQL_LOG = log;
        }
    }
}

// a whole table read on SQLite: a table whose rowid is the API's cursor
// answers it as MySQL's row_cursor, so the cursor is compared too
function withRowCursor(sql) {
    const match = /^SELECT \* FROM ((?:[\w`]+\.)?`?(\w+)`?)$/.exec(sql);
    return match && ROW_CURSOR_TABLES.includes(match[2]) ? `SELECT rowid AS row_cursor, * FROM ${match[1]}` : sql;
}
const sqliteAll = own => sql => new Promise((resolve, reject) => own.database.all(withRowCursor(sql), [], (err, rows) => err ? reject(err) : resolve(rows)));
const sqliteRun = own => (sql, parameters) => new Promise((resolve, reject) => own.database.run(sql, parameters, err => err ? reject(err) : resolve()));
const mysqlRun  = own => (sql, parameters) => own.database.query(sql, parameters);

/**
 * the JSON transaction_store takes for a transaction the node receives from
 * the network, with the values addTransactionFromObject decides on SQLite
 */
function storeJson(transaction, normalization, ledgerDatabases) {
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
        transaction_id                   : transaction.transaction_id,
        shard_id                         : transaction.shard_id,
        payload_hash                     : transaction.payload_hash,
        version                          : transaction.version,
        node_id_origin                   : transaction.node_id_origin,
        node_id_proxy                    : transaction.node_id_proxy,
        transaction_date                 : transactionDate,
        parent_date                      : null,
        stable_date                      : null,
        timeout_date                     : null,
        status,
        create_date                      : Math.floor(ntp.now().getTime() / 1000),
        transaction_parent_list          : transaction.transaction_parent_list,
        transaction_input_list           : transaction.transaction_input_list.map(input => ({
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
        transaction_signature_list       : transaction.transaction_signature_list.map(signature => {
            const {address_base, signature: signed, ...signerFields} = signature;
            return {
                address_base,
                signature  : signed,
                status     : walletUtils.isValidTransactionSignerKey(signature) ? 1 : UNBOUND_SIGNER_STATUS,
                create_date: Math.floor(Date.now() / 1000),
                signer_data: JSON.stringify(signerFields)
            };
        }),
        ledger_databases                 : ledgerDatabases,
        ledger_mark                      : unbound ? 0 : 1,
        output_spent_date                : Math.floor(ntp.now().getTime() / 1000)
    };
}

/**
 * the node holds no address of the transaction's receiver (and no key of it)
 */
function forgetReceiver(transaction, shardZero, run) {
    return unlogged(() => forgetReceiverLogged(transaction, shardZero, run));
}

async function forgetReceiverLogged(transaction, shardZero, run) {
    const receiver = transaction.transaction_output_list.find(output => output.output_position === 0).address_base;
    await run(`DELETE FROM ${shardZero}.address_attribute WHERE address_base = ?`, [receiver]);
    await run(`DELETE FROM ${shardZero}.address WHERE address_base = ?`, [receiver]);
}

/**
 * the ledger left empty in both databases, and the addresses with it
 */
function emptyLedger(shardZero, run) {
    return unlogged(() => emptyLedgerLogged(shardZero, run));
}

async function emptyLedgerLogged(shardZero, run) {
    for (const table of [...LEDGER_TABLES].reverse()) {
        await run(`DELETE FROM \`${table}\``, []);
        await run(`DELETE FROM ${shardZero}.\`${table}\``, []);
    }
    await run(`DELETE FROM ${shardZero}.address_attribute`, []);
    await run(`DELETE FROM ${shardZero}.address`, []);
}

// the shard objects a copy case stores, read on SQLite (whose side runs first)
// and stored as they are on both engines
let copies = null;

/**
 * the copies of a case: into: 'zero' a transaction of the shard copied into
 * shard zero, which lacks it; 'again' the same copied into its own shard twice
 * with other values (double spent input and output, an output no longer
 * spent, another status, an output attribute that changes, no parent date)
 */
function copiesOf(object, into) {
    if (into === 'zero') {
        return [object];
    }
    const date    = Math.floor(object.transaction_date.getTime() / 1000);
    const changed = fee => {
        const copy                        = _.cloneDeep(object);
        copy.status                       = 2;
        copy.parent_date                  = null;
        copy.transaction_input_list[0].double_spend_date  = date + 100;
        copy.transaction_output_list[0].double_spend_date = date + 100;
        copy.transaction_output_list[1].spent_date        = null;
        copy.transaction_output_attribute = {transaction_fee: [{node_id_proxy: object.node_id_proxy, fee_type: fee, output_position: -1}]};
        return copy;
    };
    return [changed('transaction_fee_default'), changed('transaction_fee_proxy')];
}

function sqlLogLength() {
    return SQL_LOG && fs.existsSync(SQL_LOG) ? fs.readFileSync(SQL_LOG, 'utf8').split('\n').filter(Boolean).length : 0;
}

before(async() => {
    made = await fixture();
    // SQLite: the node's own addTransactionFromObject
    TransactionSqlite.prototype.testStoreStreamTransaction = async function(newReceiver) {
        const transaction = streamTransaction(this.addressRepository.getDefaultAddressVersion().version);
        if (newReceiver) {
            await forgetReceiver(transaction, 'shard_zero', sqliteRun(this));
        }
        await withShards(this, shardZeroOf(this), () => this.addTransactionFromObject(_.cloneDeep(transaction), false));
        // the shard's SQLite database has shard zero's attached as shard_zero
        return storedRows(sqliteAll(this), 'shard_zero');
    };
    // MySQL: one CALL transaction_store with its JSON
    TransactionMysql.prototype.testStoreStreamTransaction = async function(newReceiver) {
        const transaction = streamTransaction(this.addressRepository.getDefaultAddressVersion().version);
        if (newReceiver) {
            await forgetReceiver(transaction, this.shardZero, mysqlRun(this));
        }
        const ledgerDatabases = [this.addressRepository.database.databaseName, this.database.databaseName];
        await this.database.call('transaction_store', [JSON.stringify(storeJson(transaction, this.normalizationRepository, ledgerDatabases)), 0]);
        return storedRows(sql => this.database.query(sql), this.shardZero);
    };
    // the fixture's stream stored again on an empty ledger, each transaction
    // in the shard the fixture keeps it in: on SQLite one by one, on MySQL by
    // AT_ONCE at once, each by addTransactionFromObject
    TransactionSqlite.prototype.testStoreStream = async function() {
        const zero = shardZeroOf(this);
        await emptyLedger('shard_zero', sqliteRun(this));
        await withShards(this, zero, async() => {
            for (const {transaction, shardZero} of stream(this.addressRepository.getDefaultAddressVersion().version).list) {
                await (shardZero ? zero : this).addTransactionFromObject(transaction, false);
            }
        });
        return storedCursors(await storedRows(sqliteAll(this), 'shard_zero'));
    };
    // a transaction of the shard (its newest) copied as the node copies one
    // between shards (pruneShardZero), by addTransactionFromShardObject
    TransactionSqlite.prototype.testCopyTransaction = async function(into) {
        const zero = shardZeroOf(this);
        const [{transaction_id: transactionID}] = await sqliteAll(this)('SELECT transaction_id FROM `transaction` ORDER BY transaction_date DESC LIMIT 1');
        const object = await this.getTransactionObjectFromDB(transactionID);
        copies       = copiesOf(object, into);
        await withShards(this, zero, async() => {
            for (const copy of _.cloneDeep(copies)) {
                await (into === 'zero' ? zero : this).addTransactionFromShardObject(copy, false);
            }
        });
        return storedRows(sqliteAll(this), 'shard_zero');
    };
    TransactionMysql.prototype.testCopyTransaction = async function(into) {
        const zero = shardZeroOf(this);
        await withShards(this, zero, async() => {
            for (const copy of _.cloneDeep(copies)) {
                await (into === 'zero' ? zero : this).addTransactionFromShardObject(copy, false);
            }
        });
        return storedRows(sql => this.database.query(sql), this.shardZero);
    };
    // updateTransactionOutputAttribute on an attribute the test gives the
    // transaction first (the fixture's transactions carry none)
    const ATTRIBUTE = 'INSERT INTO transaction_output_attribute (transaction_id, shard_id, attribute_type_id, `value`) VALUES (?, ?, ?, ?)';
    TransactionSqlite.prototype.testUpdateOutputAttribute = async function(transactionID, value) {
        const typeID = this.normalizationRepository.get('transaction_fee');
        await sqliteRun(this)(ATTRIBUTE, [transactionID, made.ledger.shardID, typeID, '[]']);
        return this.updateTransactionOutputAttribute(transactionID, 'other_shard', typeID, value);
    };
    TransactionMysql.prototype.testUpdateOutputAttribute = async function(transactionID, value) {
        const typeID = this.normalizationRepository.get('transaction_fee');
        await unlogged(() => mysqlRun(this)(ATTRIBUTE, [transactionID, made.ledger.shardID, typeID, '[]']));
        return this.updateTransactionOutputAttribute(transactionID, 'other_shard', typeID, value);
    };
    // a method called while the clock reads now (both engines then write the
    // same dates); answers its answer and every row of the tables
    const atNow = rowsOf => async function(now, method, args, tables) {
        const clock = Date.now;
        Date.now    = () => now * 1000;
        let answer;
        try {
            answer = await this[method](...args);
        }
        finally {
            Date.now = clock;
        }
        await settled(this.database);
        const rows = {};
        for (const table of tables) {
            rows[table] = await unlogged(() => rowsOf(this)(`SELECT * FROM \`${table}\``));
        }
        return {answer, rows};
    };
    // methods called one after the other on the real clock (SQLite takes its
    // dates from its own); answers every row of the tables, a date within
    // NOW_SECONDS of the clock shown as "now"
    const calls = rowsOf => async function(list, tables) {
        for (const [method, args] of list) {
            await this[method](...args);
            await settled(this.database);
        }
        const now  = Math.floor(Date.now() / 1000);
        const rows = {};
        for (const table of tables) {
            rows[table] = (await unlogged(() => rowsOf(this)(`SELECT * FROM \`${table}\``))).map(row => _.mapValues(row, (value, column) => column.endsWith('_date') && value !== null && Math.abs(Number(value) - now) <= NOW_SECONDS ? 'now' : value));
        }
        return rows;
    };
    TransactionSqlite.prototype.testCalls = calls(sqliteAll);
    TransactionMysql.prototype.testCalls  = calls(own => sql => own.database.query(sql));
    // a procedure called on its own on MySQL (a part of one not yet used by its method)
    // timeoutTransaction as it runs once its switch is on: develop's statements
    // under the switch on SQLite, the procedure on MySQL, at the date given
    TransactionSqlite.prototype.testTimeoutSwitchedOn = async function(transactionID, now) {
        const run = sqliteRun(this);
        await run('DELETE FROM transaction_input WHERE transaction_id = ?', [transactionID]);
        await run('DELETE FROM transaction_output WHERE transaction_id = ?', [transactionID]);
        await run('DELETE FROM transaction_signature WHERE transaction_id = ?', [transactionID]);
        await run('UPDATE `transaction` SET timeout_date = ?, is_timeout = 1, stable_date = ?, is_stable = 1 WHERE transaction_id = ?', [now, now, transactionID]);
        return timeoutRows(sqliteAll(this), transactionID);
    };
    TransactionMysql.prototype.testTimeoutSwitchedOn  = async function(transactionID, now) {
        await this.database.call('transaction_timeout_transaction', [transactionID, now]);
        return timeoutRows(sql => this.database.query(sql), transactionID);
    };
    // the notifications sent so far, emptied: equal on both engines (equal()
    // compares the rows testCalls answers; these are checked here instead)
    const notifiedBy = {};
    for (const [engine, prototype] of [['sqlite', TransactionSqlite.prototype], ['mysql', TransactionMysql.prototype]]) {
        prototype.testNotified = async function(list) {
            notifiedBy[engine] = [...list].sort();
            list.length        = 0;
            if (notifiedBy.sqlite && notifiedBy.mysql) {
                assert.deepStrictEqual(notifiedBy.mysql, notifiedBy.sqlite, 'expireTransactionsOnShard notifies differently on MySQL');
                TransactionMysql.prototype.testNotified.compared = notifiedBy.mysql.length;
                delete notifiedBy.sqlite;
                delete notifiedBy.mysql;
            }
        };
    }
    TransactionSqlite.prototype.testCall = async function() {
    };
    TransactionMysql.prototype.testCall  = async function(procedure, args) {
        await this.database.call(procedure, args);
    };
    TransactionSqlite.prototype.testAtNow = atNow(sqliteAll);
    TransactionMysql.prototype.testAtNow  = atNow(own => sql => own.database.query(sql));
    TransactionMysql.prototype.testStoreStream = async function() {
        const zero = shardZeroOf(this);
        await emptyLedger(this.shardZero, mysqlRun(this));
        const list = stream(this.addressRepository.getDefaultAddressVersion().version).list;
        let next   = 0;
        await withShards(this, zero, () => Promise.all(_.range(AT_ONCE).map(async() => {
            while (next < list.length) {
                const {transaction, shardZero} = list[next++];
                await (shardZero ? zero : this).addTransactionFromObject(transaction, false);
            }
        })));
        return storedCursors(await storedRows(sql => this.database.query(sql), this.shardZero));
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
    const dated       = [...rows.transaction, ...rows['zero.transaction']].filter(row => transaction.transaction_parent_list.includes(row.transaction_id) && row.parent_date === Math.floor(new Date(transaction.transaction_date).getTime() / 1000));
    t.diagnostic(`stored ${transaction.transaction_id}: 1 row, ${parents.length} parents (${dated.length} given its date as parent date), ${signatures.length} signatures, equal on both engines`);
    assert.strictEqual(stored.length, 1);
    assert.strictEqual(parents.length, transaction.transaction_parent_list.length);
    assert.ok(parents.length > 0);
    assert.strictEqual(dated.length, parents.length);
    assert.strictEqual(signatures.length, 1);
    assert.strictEqual(stored[0].create_date, 'now');
});

test('transaction_store writes the inputs and marks the outputs they spend as spent, as addTransactionFromObject does', async(t) => {
    const rows        = await equal('transaction', 'testStoreStreamTransaction');
    const transaction = streamTransaction();
    const inputs      = rows.transaction_input.filter(row => row.transaction_id === transaction.transaction_id);
    const spent       = [...rows.transaction_output, ...rows['zero.transaction_output']].filter(row => transaction.transaction_input_list.some(input => input.output_transaction_id === row.transaction_id && input.output_position === row.output_position));
    t.diagnostic(`stored ${transaction.transaction_id}: ${inputs.length} inputs; the outputs they spend marked spent now: ${spent.filter(row => row.is_spent === 1 && row.spent_date === 'now').length} of ${spent.length}; equal on both engines`);
    assert.strictEqual(inputs.length, transaction.transaction_input_list.length);
    assert.ok(inputs.length > 0);
    assert.strictEqual(spent.length, inputs.length);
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

test('addTransactionFromObject stores the fixture\'s stream with one CALL transaction_store each, 8 at once, as SQLite does one by one', async(t) => {
    const logged = sqlLogLength();
    const rows   = await equal('transaction', 'testStoreStream');
    const count  = table => rows[table].length + rows[`zero.${table}`].length;
    t.diagnostic(`stored ${count('transaction')} transactions (${rows['zero.transaction'].length} in shard zero), ${count('transaction_parent')} parents, ${count('transaction_input')} inputs, ${count('transaction_output')} outputs, ${rows.address.length} addresses; equal on both engines`);
    assert.strictEqual(count('transaction'), LEDGER.transactions);
    assert.ok(rows['zero.transaction'].length > 0 && rows.transaction.length > 0);
    if (!SQL_LOG) {
        t.diagnostic('MILLIX_SQL_LOG not set: the statements sent were not counted');
        return;
    }
    const statements = fs.readFileSync(SQL_LOG, 'utf8').split('\n').filter(Boolean).slice(logged).map(line => JSON.parse(line).sql);
    const stores     = statements.filter(sql => /^CALL `transaction_store`\(/.test(sql));
    // the rest: the test's own emptying and reading, and the signers' keys (the address repository's)
    const other      = statements.filter(sql => !/^CALL `transaction_store`\(/.test(sql) && !/^(DELETE FROM|SELECT \* FROM) /.test(sql) && !/address_attribute/.test(sql));
    t.diagnostic(`MySQL statements while storing: ${stores.length} CALL transaction_store, ${other.length} other ledger statements`);
    assert.strictEqual(stores.length, LEDGER.transactions);
    assert.deepStrictEqual(other, []);
});

test('addTransactionFromShardObject stores a transaction copied between shards with one CALL transaction_store, as SQLite does', async(t) => {
    for (const into of ['zero', 'again']) {
        const logged     = sqlLogLength();
        const rows       = await equal('transaction', 'testCopyTransaction', into);
        const id         = copies[0].transaction_id;
        const where      = into === 'zero' ? 'zero.' : '';
        const stored     = rows[`${where}transaction`].filter(row => row.transaction_id === id);
        const attributes = rows[`${where}transaction_output_attribute`].filter(row => row.transaction_id === id);
        t.diagnostic(`copied ${id} into ${into === 'zero' ? 'shard zero' : 'its own shard twice'}: status ${stored[0].status}, ${rows[`${where}transaction_input`].filter(row => row.transaction_id === id && row.is_double_spend === 1).length} double spent inputs, attribute ${attributes.map(row => row.value).join(',') || 'none'}; equal on both engines`);
        assert.strictEqual(stored.length, 1);
        if (into === 'again') {
            assert.strictEqual(stored[0].status, 2);
            assert.strictEqual(stored[0].is_parent, 0);
            assert.ok(attributes.length === 1 && /transaction_fee_proxy/.test(attributes[0].value));
        }
        if (SQL_LOG) {
            const statements = fs.readFileSync(SQL_LOG, 'utf8').split('\n').filter(Boolean).slice(logged).map(line => JSON.parse(line).sql);
            const other      = statements.filter(sql => !/^CALL `transaction_store`\(/.test(sql) && !/^SELECT \* FROM /.test(sql));
            assert.strictEqual(statements.filter(sql => /^CALL `transaction_store`\(/.test(sql)).length, copies.length);
            assert.deepStrictEqual(other, []);
        }
    }
});

// a transaction of the fixture's shard, stable, spent and a parent
async function fixtureTransaction() {
    await fixture();
    const sqlite3  = require('sqlite3');
    const ledgerDB = new sqlite3.Database(made.sqlite.shards[made.ledger.shardID], sqlite3.OPEN_READONLY);
    return new Promise((resolve, reject) => ledgerDB.get('SELECT transaction_id FROM `transaction` ORDER BY transaction_date LIMIT 1 OFFSET 1000', (err, row) => ledgerDB.close(() => err ? reject(err) : resolve(row.transaction_id))));
}

test('updateTransactionOutputAttribute leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    const rows          = await sameAfter('transaction', 'testUpdateOutputAttribute', [transactionID, '[{"fee_type":"transaction_fee_proxy"}]'], ['transaction_output_attribute']);
    const updated       = rows.transaction_output_attribute.filter(row => row.transaction_id === transactionID);
    assert.ok(updated.length === 1 && updated[0].shard_id === 'other_shard' && /transaction_fee_proxy/.test(updated[0].value));
});

test('updateTransactionParentDate leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    let rows            = await sameAfter('transaction', 'updateTransactionParentDate', [transactionID, 1767225600], ['transaction']);
    assert.strictEqual(rows.transaction.find(row => row.transaction_id === transactionID).parent_date, 1767225600);
    rows = await sameAfter('transaction', 'updateTransactionParentDate', [transactionID, null], ['transaction']);
    assert.strictEqual(rows.transaction.find(row => row.transaction_id === transactionID).is_parent, 0);
});

test('updateTransactionOutput leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    const date          = new Date(1767225600 * 1000);
    // spent set, stable cleared, double spend left, status set
    let rows            = await sameAfter('transaction', 'updateTransactionOutput', [transactionID, 0, date, null, undefined, 2], ['transaction_output']);
    let output          = rows.transaction_output.find(row => row.transaction_id === transactionID && row.output_position === 0);
    assert.ok(output.is_spent === 1 && output.spent_date === 1767225600 && output.is_stable === 0 && output.status === 2);
    // spent cleared, double spend and stable set, status left
    rows   = await sameAfter('transaction', 'updateTransactionOutput', [transactionID, 1, null, date, date], ['transaction_output']);
    output = rows.transaction_output.find(row => row.transaction_id === transactionID && row.output_position === 1);
    assert.ok(output.is_spent === 0 && output.is_double_spend === 1 && output.stable_date === 1767225600);
});

test('updateAllTransactionInput leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    let rows            = await sameAfter('transaction', 'updateAllTransactionInput', [transactionID, new Date(1767225600 * 1000)], ['transaction_input']);
    assert.ok(rows.transaction_input.filter(row => row.transaction_id === transactionID).every(row => row.is_double_spend === 1 && row.double_spend_date === 1767225600));
    rows = await sameAfter('transaction', 'updateAllTransactionInput', [transactionID, null], ['transaction_input']);
    assert.ok(rows.transaction_input.filter(row => row.transaction_id === transactionID).every(row => row.double_spend_date === null));
});

test('updateTransactionInput leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    let rows            = await sameAfter('transaction', 'updateTransactionInput', [transactionID, 0, new Date(1767225600 * 1000), 3], ['transaction_input']);
    let input           = rows.transaction_input.find(row => row.transaction_id === transactionID && row.input_position === 0);
    assert.ok(input.is_double_spend === 1 && input.double_spend_date === 1767225600 && input.status === 3);
    rows  = await sameAfter('transaction', 'updateTransactionInput', [transactionID, 0, null, 2], ['transaction_input']);
    input = rows.transaction_input.find(row => row.transaction_id === transactionID && row.input_position === 0);
    assert.ok(input.is_double_spend === 0 && input.double_spend_date === null && input.status === 2);
});

test('updateAllTransactionOutput leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    const date          = new Date(1767225600 * 1000);
    // spent and double spent set, stable left
    let rows            = await sameAfter('transaction', 'updateAllTransactionOutput', [transactionID, date, undefined, date], ['transaction_output']);
    assert.ok(rows.transaction_output.filter(row => row.transaction_id === transactionID).every(row => row.is_spent === 1 && row.is_double_spend === 1 && row.is_stable === 1));
    // all three cleared
    rows = await sameAfter('transaction', 'updateAllTransactionOutput', [transactionID, null, null, null], ['transaction_output']);
    assert.ok(rows.transaction_output.filter(row => row.transaction_id === transactionID).every(row => row.is_spent === 0 && row.is_double_spend === 0 && row.is_stable === 0));
});

test('addTransaction leaves the same rows as on SQLite', async() => {
    await fixture();
    const shardID = made.ledger.shardID;
    // every value given
    let rows      = await sameAfter('transaction', 'addTransaction', ['testAddTransaction1', shardID, 'payload1', 1767225600, 'node1', 'proxy1', '0a0', 1767225660, 1767225720, 1767225780, 2, 1767225800], ['transaction']);
    let added     = rows.transaction.find(row => row.transaction_id === 'testAddTransaction1');
    assert.ok(added.is_parent === 1 && added.is_stable === 1 && added.is_timeout === 1 && added.status === 2);
    // no dates, no status: the flags 0 and status 1
    rows  = await sameAfter('transaction', 'addTransaction', ['testAddTransaction2', shardID, 'payload2', 1767225600, 'node1', null, '0a0', null, null, null, undefined, 1767225800], ['transaction']);
    added = rows.transaction.find(row => row.transaction_id === 'testAddTransaction2');
    assert.ok(added.is_parent === 0 && added.is_stable === 0 && added.is_timeout === 0 && added.status === 1 && added.node_id_proxy === null);
});

test('updateTransaction leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    // some values given, the rest left; no parent date: is_parent 0 (develop)
    const rows          = await sameAfter('transaction', 'updateTransaction', [transactionID, null, 'payloadChanged', undefined, null, 'proxyChanged', undefined, null, 1767225720, undefined, 3, null], ['transaction']);
    const updated       = rows.transaction.find(row => row.transaction_id === transactionID);
    assert.ok(updated.payload_hash === 'payloadChanged' && updated.node_id_proxy === 'proxyChanged' && updated.stable_date === 1767225720 && updated.is_parent === 0 && updated.parent_date !== null && updated.status === 3);
});

// the fixture's SQLite shard, read only
function readFixture(sql, parameters = []) {
    const sqlite3  = require('sqlite3');
    const ledgerDB = new sqlite3.Database(made.sqlite.shards[made.ledger.shardID], sqlite3.OPEN_READONLY);
    return new Promise((resolve, reject) => ledgerDB.all(sql, parameters, (err, rows) => ledgerDB.close(() => err ? reject(err) : resolve(rows))));
}

/**
 * calls a method with the clock at now on both engines and fails unless the
 * answers and the rows of the tables are equal, and the MySQL side sent only
 * the statements expected (MILLIX_SQL_LOG); resolves the SQLite side's
 */
async function equalAtNow(method, args, tables, expected) {
    const logged = sqlLogLength();
    const result = await equal('transaction', 'testAtNow', 1767225600, method, args, tables);
    if (SQL_LOG) {
        const statements = fs.readFileSync(SQL_LOG, 'utf8').split('\n').filter(Boolean).slice(logged).map(line => JSON.parse(line).sql);
        assert.deepStrictEqual(statements, expected);
    }
    return result;
}

test('updateTransactionAsDoubleSpend sends one CALL and leaves the same rows as on SQLite', async(t) => {
    const transactionID = await fixtureTransaction();
    const [input]       = await readFixture('SELECT output_transaction_id, output_shard_id, output_position FROM transaction_input WHERE transaction_id = ? ORDER BY input_position LIMIT 1', [transactionID]);
    const tables        = ['transaction', 'transaction_input', 'transaction_output'];
    const call          = ['CALL `transaction_update_transaction_as_double_spend`(?, ?, ?, ?, ?)'];
    // the input that spends the output named double spent
    let result          = await equalAtNow('updateTransactionAsDoubleSpend', [transactionID, input], tables, call);
    const inputs        = result.rows.transaction_input.filter(row => row.transaction_id === transactionID);
    t.diagnostic(`double spent ${transactionID}: answered ${result.answer}, ${inputs.filter(row => row.is_double_spend === 1).length} of ${inputs.length} inputs double spent; equal on both engines`);
    assert.strictEqual(result.answer, true);
    assert.strictEqual(inputs.filter(row => row.is_double_spend === 1).length, 1);
    assert.ok(result.rows.transaction_output.filter(row => row.transaction_id === transactionID).every(row => row.is_double_spend === 1 && row.double_spend_date === 1767225600));
    // no input named: none double spent
    result = await equalAtNow('updateTransactionAsDoubleSpend', [transactionID, undefined], tables, call);
    assert.ok(result.rows.transaction_input.filter(row => row.transaction_id === transactionID).every(row => row.is_double_spend === 0 && row.double_spend_date === null));
    // a transaction not stored: nothing written, false
    result = await equalAtNow('updateTransactionAsDoubleSpend', ['testNotStored', input], tables, call);
    assert.strictEqual(result.answer, false);
});

test('resetTransaction sends one CALL and leaves the same rows as on SQLite', async(t) => {
    const transactionID = await fixtureTransaction();
    const [before]      = await readFixture('SELECT is_stable, status FROM `transaction` WHERE transaction_id = ?', [transactionID]);
    const tables        = ['transaction', 'transaction_input', 'transaction_output'];
    const call          = ['CALL `transaction_reset_transaction`(?)'];
    let result          = await equalAtNow('resetTransaction', [transactionID, 'test'], tables, call);
    const own           = table => result.rows[table].filter(row => row.transaction_id === transactionID);
    t.diagnostic(`reset ${transactionID} (was stable ${before.is_stable}, status ${before.status}): ${own('transaction_input').length} inputs and ${own('transaction_output').length} outputs back to unchecked; equal on both engines`);
    assert.ok(own('transaction').every(row => row.is_stable === 0 && row.stable_date === null && row.status === 1));
    assert.ok(own('transaction_input').every(row => row.is_double_spend === 0 && row.double_spend_date === null && row.status === 1));
    assert.ok(own('transaction_output').every(row => row.is_stable === 0 && row.is_spent === 0 && row.spent_date === null && row.is_double_spend === 0 && row.status === 1));
    // a transaction not stored: nothing written
    result = await equalAtNow('resetTransaction', ['testNotStored'], tables, call);
    assert.strictEqual(result.answer, undefined);
});

/**
 * calls the methods one after the other on both engines and fails unless the
 * rows of the tables are equal, and the MySQL side sent only the statements
 * expected (MILLIX_SQL_LOG); resolves the SQLite side's rows
 */
async function equalCalls(list, tables, expected) {
    const logged = sqlLogLength();
    const rows   = await equal('transaction', 'testCalls', list, tables);
    if (SQL_LOG) {
        const statements = fs.readFileSync(SQL_LOG, 'utf8').split('\n').filter(Boolean).slice(logged).map(line => JSON.parse(line).sql);
        assert.deepStrictEqual(statements, expected);
    }
    return rows;
}

test('updateTransactionAsStable sends one CALL and leaves the same rows as on SQLite', async(t) => {
    const transactionID = await fixtureTransaction();
    const sources       = (await readFixture('SELECT DISTINCT output_transaction_id FROM transaction_input WHERE transaction_id = ?', [transactionID])).map(row => row.output_transaction_id);
    const tables        = ['transaction', 'transaction_input', 'transaction_output'];
    const stable        = 'CALL `transaction_update_transaction_as_stable`(?, ?, ?)';
    const doubleSpend   = 'CALL `transaction_update_transaction_as_double_spend`(?, ?, ?, ?, ?)';
    let rows            = await equalCalls([['updateTransactionAsStable', [transactionID]]], tables, [stable]);
    const of            = (table, ids) => rows[table].filter(row => ids.includes(row.transaction_id));
    t.diagnostic(`stable ${transactionID} and the ${sources.length} it spends from: ${of('transaction_output', [transactionID, ...sources]).filter(row => row.is_spent === 1).length} of ${of('transaction_output', [transactionID, ...sources]).length} outputs spent; equal on both engines`);
    assert.ok(of('transaction', [transactionID, ...sources]).every(row => row.is_stable === 1 && row.stable_date === 'now'));
    assert.ok(of('transaction_output', [transactionID, ...sources]).every(row => row.is_stable === 1 && row.stable_date === 'now' && row.is_double_spend === 0));
    // after a double spend: the marks come off again
    const [input] = await readFixture('SELECT output_transaction_id, output_shard_id, output_position FROM transaction_input WHERE transaction_id = ? ORDER BY input_position LIMIT 1', [transactionID]);
    rows          = await equalCalls([['updateTransactionAsDoubleSpend', [transactionID, input]], ['updateTransactionAsStable', [transactionID]]], tables, [doubleSpend, stable]);
    assert.ok(of('transaction_input', [transactionID]).every(row => row.is_double_spend === 0 && row.double_spend_date === null));
    assert.ok(of('transaction_output', [transactionID]).every(row => row.is_double_spend === 0 && row.is_spent === 0 === (row.spent_date === null)));
    // a transaction not stored: nothing written
    await equalCalls([['updateTransactionAsStable', ['testNotStored']]], tables, [stable]);
});

test('setPathAsStableFrom sends one CALL and leaves the same rows as on SQLite', async(t) => {
    const transactionID = await fixtureTransaction();
    const [{chain}]     = await readFixture(`WITH RECURSIVE c (transaction_id, status) AS (SELECT ?, 1 UNION SELECT i.output_transaction_id, i.status FROM transaction_input i INNER JOIN c ON i.transaction_id = c.transaction_id)
                                             SELECT COUNT(DISTINCT transaction_id) AS chain FROM c WHERE status = 1`, [transactionID]);
    const tables        = ['transaction', 'transaction_input', 'transaction_output'];
    const call          = ['CALL `transaction_set_path_as_stable_from`(?, ?)'];
    // the fixture's stable dates are in 2025, so a date of now is the call's own
    let rows            = await equalCalls([['setPathAsStableFrom', [transactionID]]], tables, call);
    const stable        = rows.transaction.filter(row => row.stable_date === 'now');
    t.diagnostic(`path from ${transactionID}: ${chain} transactions in the fixture's chain, ${stable.length} made stable now; equal on both engines`);
    assert.strictEqual(stable.length, chain);
    assert.ok(rows.transaction_output.filter(row => row.stable_date === 'now').length > 0);
    // a transaction not stored: only itself in the chain, nothing written
    await equalCalls([['setPathAsStableFrom', ['testNotStored']]], tables, call);
});

test('setTransactionAsStable leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    // the clock's date on both engines (UNIX_TIMESTAMP(), strftime): compared as now
    const rows          = await equalCalls([['setTransactionAsStable', [transactionID]]], ['transaction'], ['UPDATE `transaction` SET stable_date = UNIX_TIMESTAMP(), is_stable = 1 WHERE transaction_id = ?']);
    const row           = rows.transaction.find(row => row.transaction_id === transactionID);
    assert.strictEqual(row.is_stable, 1);
    assert.strictEqual(row.stable_date, 'now');
});

test('transaction_delete_transactions runs on a copy of the fixture without an error', async() => {
    const transactionID = await fixtureTransaction();
    // the procedure alone on MySQL; nothing on SQLite
    await equal('transaction', 'testCall', 'transaction_delete_transactions', [JSON.stringify([transactionID, 'testNotStored'])]);
});

test('deleteTransactions sends one CALL and leaves the same rows as on SQLite', async(t) => {
    const transactionID = await fixtureTransaction();
    const tables        = ['transaction', 'transaction_parent', 'transaction_signature', 'transaction_input', 'transaction_output', 'transaction_output_attribute'];
    const call          = ['CALL `transaction_delete_transactions`(?)'];
    const rows          = await equalCalls([['deleteTransactions', [[transactionID, 'testNotStored']]]], tables, call);
    const left          = tables.map(table => rows[table].filter(row => row.transaction_id === transactionID || row.transaction_id_child === transactionID).length);
    t.diagnostic(`deleted ${transactionID}: ${left.reduce((a, b) => a + b, 0)} of its rows left in the 6 tables; equal on both engines`);
    assert.deepStrictEqual(left, [0, 0, 0, 0, 0, 0]);
    // none: nothing sent
    await equalCalls([['deleteTransactions', [[]]]], tables, []);
});

test('deleteTransaction leaves the same rows as on SQLite', async() => {
    const transactionID = await fixtureTransaction();
    const tables        = ['transaction', 'transaction_parent', 'transaction_signature', 'transaction_input', 'transaction_output', 'transaction_output_attribute'];
    let rows            = await sameAfter('transaction', 'deleteTransaction', [transactionID], tables);
    assert.deepStrictEqual(tables.map(table => rows[table].filter(row => row.transaction_id === transactionID || row.transaction_id_child === transactionID).length), [0, 0, 0, 0, 0, 0]);
    rows = await sameAfter('transaction', 'deleteTransaction', ['testNotStored', {strict: true}], tables);
    assert.ok(rows.transaction.some(row => row.transaction_id === transactionID));
});

test('timeoutTransaction sends nothing while switched off, as on develop; transaction_timeout_transaction leaves the same rows as develop\'s statements under the switch', async(t) => {
    const transactionID = await fixtureTransaction();
    const tables        = ['transaction', 'transaction_signature', 'transaction_input', 'transaction_output'];
    // switched off: nothing sent, nothing changed on either engine
    await equalCalls([['timeoutTransaction', [transactionID]]], tables, []);
    // the procedure on its own against develop's statements under the switch
    const rows = await equal('transaction', 'testTimeoutSwitchedOn', transactionID, 1767225600);
    const row  = rows.transaction.find(row => row.transaction_id === transactionID);
    t.diagnostic(`timed out ${transactionID}: is_timeout ${row.is_timeout}, ${['transaction_signature', 'transaction_input', 'transaction_output'].map(table => rows[table].filter(r => r.transaction_id === transactionID).length).join('/')} signatures/inputs/outputs left; equal on both engines`);
    assert.deepStrictEqual([row.is_timeout, row.timeout_date, row.is_stable, row.stable_date], [1, 1767225600, 1, 1767225600]);
    assert.ok(['transaction_signature', 'transaction_input', 'transaction_output'].every(table => rows[table].every(r => r.transaction_id !== transactionID)));
});

test('expireTransactionsOnShard sends one CALL and leaves the same rows as on SQLite, notifying the same transactions', async(t) => {
    // the wallet's keys: 3 of the fixture's; the date by which the first 200 transactions are expired
    const [{keys}] = await readFixture('SELECT json_group_array(address_key_identifier) AS keys FROM (SELECT DISTINCT address_key_identifier FROM transaction_output ORDER BY address_key_identifier LIMIT 3)');
    const [{date}] = await readFixture('SELECT transaction_date AS date FROM `transaction` ORDER BY transaction_date LIMIT 1 OFFSET 199');
    const tables   = ['transaction', 'transaction_input', 'transaction_output'];
    const call     = ['CALL `transaction_expire_transactions_on_shard`(?, ?, ?)'];
    const notified = [];
    t.mock.method(wallet, 'notifyExternalAPI', (transaction, status) => notified.push(`${transaction.transaction_id} ${status}`));
    const notifying = config.EXTERNAL_API_NOTIFICATION;
    try {
        for (const notify of [false, true]) {
            config.EXTERNAL_API_NOTIFICATION = notify;
            notified.length = 0;
            const rows      = await equalCalls([['expireTransactionsOnShard', [date, JSON.parse(keys)]], ['testNotified', [notified]]], tables, call);
            const expired   = rows.transaction.filter(row => row.status === 2).length;
            const sent      = TransactionMysql.prototype.testNotified.compared;
            t.diagnostic(`expired by ${date}${notify ? ` with notification (${sent} notified)` : ''}: ${expired} transactions, ${rows.transaction_output.filter(row => row.status === 2).length} outputs; equal on both engines`);
            assert.ok(expired > 0 && expired <= 1000);
            assert.ok(notify ? sent > 0 : sent === 0);
        }
        // no keys: no error, as SQLite's IN () is none
        config.EXTERNAL_API_NOTIFICATION = false;
        await equalCalls([['expireTransactionsOnShard', [date, []]]], tables, call);
    }
    finally {
        config.EXTERNAL_API_NOTIFICATION = notifying;
    }
});

// checkup: a transaction whose inputs are made invalid (status 3) leaves the
// outputs it spent marked spent, stable and valid; checkup clears them, as
// develop does for every output of the spent transaction
test('checkup', async(t) => {
    const sqlite3 = require('sqlite3');
    const main    = new sqlite3.Database(made.sqlite.main, sqlite3.OPEN_READONLY);
    // a transaction whose every input spends a stable, valid output marked
    // spent that no other input spends
    const [candidate] = await new Promise((resolve, reject) => main.all(
        'SELECT i.transaction_id FROM transaction_input i JOIN transaction_output o ON o.transaction_id = i.output_transaction_id AND o.output_position = i.output_position ' +
        'WHERE i.status <> 3 GROUP BY i.transaction_id ' +
        'HAVING MIN(o.is_stable = 1 AND o.status <> 3 AND o.is_spent = 1 AND (SELECT COUNT(*) FROM transaction_input s WHERE s.output_transaction_id = o.transaction_id AND s.output_position = o.output_position) = 1) = 1 ' +
        'ORDER BY i.transaction_id LIMIT 1', [], (err, rows) => err ? reject(err) : resolve(rows)));
    main.close();
    assert.ok(candidate, 'a transaction to make invalid');
    const plant = run => function(transactionID) {
        return run(this)('UPDATE transaction_input SET status = 3 WHERE transaction_id = ?', [transactionID]).then(() => this.checkup());
    };
    TransactionSqlite.prototype.testCheckup = plant(sqliteRun);
    TransactionMysql.prototype.testCheckup  = plant(mysqlRun);
    const rows    = await sameAfter('transaction', 'testCheckup', [candidate.transaction_id], ['transaction_output']);
    const cleared = rows.transaction_output.filter(row => row.is_spent === 0 && row.is_stable === 1 && row.status !== 3).length;
    t.diagnostic(`inputs of ${candidate.transaction_id} made invalid; ${cleared} stable valid outputs unspent after checkup`);
    // and on the fixture as it is, checkup changes nothing on either engine
    await sameAfter('transaction', 'checkup', [], ['transaction_output']);
});
