// The same ledger workload on either database engine, through the node's own
// database layer and repositories, so that SQLite (the normal version) and
// MySQL (the enterprise version) can be compared with numbers.
//
//   node --require ./test/setup.js benchmark/ledger-benchmark.js --folder <data folder> [options]
//
//   --folder <path>        the benchmark's own data folder (required; never a node's)
//   --transactions <n>     size of the ledger the script makes (default 200000)
//   --wallets <n>          number of wallets in it (default 2000)
//   --seed <n>             the ledger is the same for the same seed (default 1)
//   --clients <list>       how many at once, for each measurement (default 1,8,32)
//   --seconds <n>          length of each measurement (default 20)
//   --parent-gap <n>       a stored transaction's parents are at least n transactions older than it
//                          in the stream (default 0: its parent is the transaction just before it,
//                          the hardest case for storing many at once; a node on the network is sent
//                          transactions whose parents it stored some time ago)
//   --store-path <name>    on MySQL only: "procedure" (default), the way the enterprise version stores a
//                          transaction, or "statements", the normal version's statements sent to MySQL
//                          one at a time under the normal version's lock, to tell what the procedure and
//                          the many writers are worth
//   --only <list>          measurements to run (default all): store, stable, balance, balance_own,
//                          unspent, unspent_own, transaction, wallet_page, pending, mixed
//   --out <file>           where the figures are written as JSON (default <folder>/benchmark-result.json)
//   --label <text>         a name for this run in the result
//
// The engine is the node's: MILLIX_DATABASE_ENGINE=sqlite (default) or mysql
// with the MILLIX_DATABASE_* settings (README, "Enterprise version"). On
// MySQL MILLIX_DATABASE_NAME must be set, to a name of the benchmark's own.
//
// The ledger is made by this script from the seed, never copied from a node:
// wallets with keys derived from the seed, and transactions that spend each
// other's outputs. The transactions of the first wallet (5% of the ledger, a
// busy wallet such as an exchange's) are in shard zero, where a node keeps
// its own wallet's; the others are in the genesis shard. The ledger is
// written in bulk, already stable; the measurements then use the paths the
// node uses:
//   store        a transaction from the network is stored and read back
//                (repository.addTransactionFromObject + getTransactionObjectFromDB)
//   stable       a stored transaction becomes stable (updateTransactionAsStable)
//   balance      a wallet's stable balance over all shards (getWalletBalance)
//   unspent      a wallet's spendable outputs over all shards (getFreeOutput)
//   transaction  one transaction with its inputs, outputs and signatures (getTransactionObjectFromDB)
//   wallet_page  the first page of the busy wallet's transactions, newest first, and their count
//   pending      the next transaction waiting for consensus (findUnstableTransaction)
//   mixed        a quarter of the clients store and stabilise while the others read
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _ from 'lodash';
import base58 from 'bs58';
import secp256k1 from 'secp256k1';
import config, {SHARD_ZERO_NAME} from '../core/config/config';
import walletUtils from '../core/wallet/wallet-utils';
import {parseOrder} from '../core/wallet/wallet-page';
import database from '../database/database';

const say = (...parts) => process.stderr.write(parts.join(' ') + '\n');

function readArguments() {
    const values = {};
    const list   = process.argv.slice(2);
    for (let i = 0; i < list.length; i++) {
        if (!list[i].startsWith('--') || list[i + 1] === undefined) {
            throw new Error(`argument? ${list[i]}`);
        }
        values[list[i].substring(2)] = list[++i];
    }
    return values;
}

const BUSY_SHARE = 0.05;
const BATCH      = 500;

// the command line's settings, read when the script is run (the tests use
// Ledger and loadLedger, test/engines/fixture.js)
let argument, FOLDER, TRANSACTION_COUNT, WALLET_COUNT, SEED, CLIENT_LIST, SECONDS, ONLY, PARENT_GAP, STORE_PATH, OUT, IS_MYSQL;

function readSettings() {
    argument = readArguments();
    if (!argument.folder) {
        throw new Error('--folder <the benchmark\'s own data folder> is required');
    }
    FOLDER            = path.resolve(argument.folder) + path.sep;
    TRANSACTION_COUNT = parseInt(argument.transactions || '200000');
    WALLET_COUNT      = parseInt(argument.wallets || '2000');
    SEED              = parseInt(argument.seed || '1');
    CLIENT_LIST       = (argument.clients || '1,8,32').split(',').map(n => parseInt(n));
    SECONDS           = parseFloat(argument.seconds || '20');
    ONLY              = argument.only ? argument.only.split(',') : null;
    PARENT_GAP        = parseInt(argument['parent-gap'] || '0');
    STORE_PATH        = argument['store-path'] || 'procedure';
    OUT               = argument.out || path.join(FOLDER, 'benchmark-result.json');
    IS_MYSQL          = config.DATABASE_ENGINE === 'mysql';
    if (IS_MYSQL && !process.env.MILLIX_DATABASE_NAME) {
        throw new Error('on MySQL set MILLIX_DATABASE_NAME to a database of the benchmark\'s own');
    }
}

// ---- the ledger, made from the seed ----

function randomSource(seed) {
    let a = seed >>> 0;
    return () => {
        a |= 0;
        a = a + 0x6D2B79F5 | 0;
        let t = Math.imul(a ^ a >>> 15, 1 | a);
        t     = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t;
        return ((t ^ t >>> 14) >>> 0) / 4294967296;
    };
}

const hash = text => crypto.createHash('sha256').update(text).digest();

export class Ledger {
    constructor(seed, walletCount, shardID, addressVersion) {
        this.seed    = seed;
        this.shardID = shardID;
        this.random  = randomSource(seed);
        this.version = addressVersion;
        this.count   = 0;
        // each wallet: one key, its address base being its key identifier
        this.wallets = [];
        for (let i = 0; i < walletCount; i++) {
            const publicKey = Buffer.from(secp256k1.publicKeyCreate(hash(`millix-benchmark-key:${seed}:${i}`)));
            const base      = walletUtils.getAddressFromPublicKey(publicKey);
            this.wallets.push({
                index     : i,
                base,
                address   : base + this.version + base,
                key_public: base58.encode(publicKey)
            });
        }
        this.nodeID  = this.wallets[walletCount - 1].base;
        this.proxy   = this.wallets[walletCount - 2];
        // outputs not yet spent: [transaction id, position, wallet index, amount, transaction date]
        this.unspent = [];
        this.recent  = [];
        // how many of the newest transactions are too new to be a parent
        this.parentGap = 0;
        this.date    = Math.floor(Date.now() / 1000) - 400 * 86400;
    }

    id(kind, n) {
        const digest = hash(`millix-benchmark-${kind}:${this.seed}:${n}`);
        return base58.encode(Buffer.concat([digest, digest.subarray(0, 4)])).padEnd(48, '1').substring(0, 48);
    }

    pickWallet() {
        // the first wallet is the busy one
        return this.random() < BUSY_SHARE ? this.wallets[0] : this.wallets[1 + Math.floor(this.random() * (this.wallets.length - 3))];
    }

    /**
     * the next transaction: it spends one or two unspent outputs of one
     * wallet, pays another wallet, returns the change and pays a fee
     */
    next(date) {
        const n             = this.count++;
        const transactionID = this.id('transaction', n);
        let inputs          = [], sender;
        if (this.unspent.length > 64) {
            const take  = () => {
                const i      = Math.floor(this.random() * this.unspent.length);
                const output = this.unspent[i];
                this.unspent[i] = this.unspent[this.unspent.length - 1];
                this.unspent.pop();
                return output;
            };
            const first = take();
            sender      = this.wallets[first[2]];
            inputs.push(first);
            if (this.random() < 0.5) {
                // a second output of the same wallet, when one is near
                for (let tries = 0; tries < 8; tries++) {
                    const i = Math.floor(this.random() * this.unspent.length);
                    if (this.unspent[i][2] === first[2]) {
                        inputs.push(this.unspent[i]);
                        this.unspent[i] = this.unspent[this.unspent.length - 1];
                        this.unspent.pop();
                        break;
                    }
                }
            }
        }
        else {
            // the first transactions make the money the others move
            sender = this.pickWallet();
        }
        const receiver = this.pickWallet();
        const total    = inputs.length > 0 ? _.sumBy(inputs, input => input[3]) : 1000000000;
        const fee      = 1000;
        const paid     = Math.max(1, Math.floor((total - fee) * (0.1 + this.random() * 0.5)));
        const change   = Math.max(1, total - fee - paid);
        const outputs  = [
            [receiver, paid, 0],
            [sender, change, 1],
            [this.proxy, fee, -1]
        ];
        const known    = Math.max(0, this.recent.length - this.parentGap);
        const parents  = this.recent.length > 0 ? _.uniq([this.recent[Math.max(0, known - 1)], this.recent[Math.floor(this.random() * Math.max(1, known))]]) : [];
        this.recent.push(transactionID);
        if (this.recent.length > 32 + this.parentGap) {
            this.recent.shift();
        }
        outputs.forEach(([wallet, amount, position]) => position >= 0 && this.unspent.push([transactionID, position, wallet.index, amount, date]));
        return {
            n,
            transactionID,
            date,
            sender,
            receiver,
            inputs,
            outputs,
            parents,
            isBusy: sender.index === 0 || receiver.index === 0
        };
    }

    /**
     * the transaction as the node receives it from the network
     */
    asObject(transaction) {
        return {
            transaction_id            : transaction.transactionID,
            shard_id                  : this.shardID,
            payload_hash              : this.id('payload', transaction.n),
            transaction_date          : new Date(transaction.date * 1000).toISOString(),
            node_id_origin            : this.nodeID,
            node_id_proxy             : this.proxy.base,
            version                   : '0a0',
            transaction_parent_list   : transaction.parents.slice(),
            transaction_input_list    : transaction.inputs.map((input, position) => ({
                input_position         : position,
                output_transaction_id  : input[0],
                output_position        : input[1],
                output_shard_id        : this.shardID,
                output_transaction_date: input[4],
                address_base           : transaction.sender.base,
                address_version        : this.version,
                address_key_identifier : transaction.sender.base
            })),
            transaction_output_list   : transaction.outputs.map(([wallet, amount, position]) => ({
                output_position       : position,
                address_base          : wallet.base,
                address_version       : this.version,
                address_key_identifier: wallet.base,
                amount
            })),
            transaction_signature_list: [
                {
                    address_base     : transaction.sender.base,
                    signature        : this.id('signature', transaction.n).padEnd(88, '2'),
                    address_attribute: {key_public: transaction.sender.key_public}
                }
            ]
        };
    }
}

// ---- writing the ledger in bulk ----

const literal = value => value === null || value === undefined ? 'NULL' : typeof value === 'number' ? String(value) : `'${value}'`;

function insertSQL(table, columns, rows) {
    return rows.length === 0 ? '' : `INSERT INTO ${table} (${columns.join(', ')}) VALUES ${rows.map(row => `(${row.map(literal).join(',')})`).join(',')};\n`;
}

function execute(pool, sql) {
    // on MySQL the script below is MySQL's own and is sent as it is
    return new Promise((resolve, reject) => (pool.execNative || pool.exec).call(pool, sql, error => error ? reject(error) : resolve()));
}

export async function loadLedger(ledger, pools, transactionCount) {
    const start  = Date.now();
    const spent  = new Map();
    const tables = () => ({transaction: [], parent: [], input: [], output: [], signature: []});
    // the addresses and their keys, as the node keeps them in the main database
    const keyTypeID = database.getRepository('address').normalizationRepository.get('key_public');
    for (const wallets of _.chunk(ledger.wallets, 1000)) {
        await execute(pools[SHARD_ZERO_NAME], 'BEGIN;\n' +
                                               insertSQL('address', ['address', 'address_base', 'address_version', 'address_key_identifier', 'create_date'], wallets.map(wallet => [wallet.address, wallet.base, ledger.version, wallet.base, ledger.date])) +
                                               insertSQL('address_attribute', ['address_base', 'address_attribute_type_id', 'value', 'create_date'], wallets.map(wallet => [wallet.base, keyTypeID, wallet.key_public, ledger.date])) +
                                               'COMMIT;');
    }
    // a transaction is written once every output of its batch is known to be
    // spent or not: batches are written one behind
    let pending = [];
    const write = async batch => {
        const rows = {[SHARD_ZERO_NAME]: tables(), [ledger.shardID]: tables()};
        for (const transaction of batch) {
            const target     = rows[transaction.isBusy ? SHARD_ZERO_NAME : ledger.shardID];
            const id         = transaction.transactionID;
            const stableDate = transaction.date + 60;
            target.transaction.push([id, ledger.shardID, transaction.date, ledger.nodeID, ledger.proxy.base, '0a0', ledger.id('payload', transaction.n), stableDate, 1, transaction.date + 2, 1, 1, transaction.date]);
            transaction.parents.forEach(parent => target.parent.push([id, parent, ledger.shardID, transaction.date]));
            transaction.inputs.forEach((input, position) => target.input.push([id, ledger.shardID, position, input[0], input[1], ledger.shardID, input[4], transaction.sender.address, transaction.sender.base, transaction.date]));
            transaction.outputs.forEach(([wallet, amount, position]) => {
                const spentDate = spent.get(`${id}:${position}`);
                spent.delete(`${id}:${position}`);
                target.output.push([id, ledger.shardID, position, wallet.address, wallet.base, amount, stableDate, 1, spentDate || null, spentDate ? 1 : 0, transaction.date]);
            });
            target.signature.push([id, ledger.shardID, transaction.sender.base, ledger.id('signature', transaction.n).padEnd(88, '2'), transaction.date]);
        }
        for (const shardID of Object.keys(rows)) {
            const target = rows[shardID];
            if (target.transaction.length === 0) {
                continue;
            }
            await execute(pools[shardID], 'BEGIN;\n' +
                                          insertSQL('`transaction`', ['transaction_id', 'shard_id', 'transaction_date', 'node_id_origin', 'node_id_proxy', 'version', 'payload_hash', 'stable_date', 'is_stable', 'parent_date', 'is_parent', 'status', 'create_date'], target.transaction) +
                                          insertSQL('transaction_parent', ['transaction_id_child', 'transaction_id_parent', 'shard_id', 'create_date'], target.parent) +
                                          insertSQL('transaction_input', ['transaction_id', 'shard_id', 'input_position', 'output_transaction_id', 'output_position', 'output_shard_id', 'output_transaction_date', 'address', 'address_key_identifier', 'create_date'], target.input) +
                                          insertSQL('transaction_output', ['transaction_id', 'shard_id', 'output_position', 'address', 'address_key_identifier', 'amount', 'stable_date', 'is_stable', 'spent_date', 'is_spent', 'create_date'], target.output) +
                                          insertSQL('transaction_signature', ['transaction_id', 'shard_id', 'address_base', 'signature', 'create_date'], target.signature) +
                                          'COMMIT;');
        }
    };
    // an output spent by a transaction many batches later is written as spent
    // from the start: the whole ledger is made first, a batch at a time, and
    // the outputs each batch spends are noted before the batch holding them
    // is written. to keep that simple the ledger is made twice: once to
    // learn which outputs end spent, once to write.
    const rehearsal = new Ledger(ledger.seed, ledger.wallets.length, ledger.shardID, ledger.version);
    rehearsal.date  = ledger.date;
    for (let i = 0; i < transactionCount; i++) {
        const transaction = rehearsal.next(rehearsal.date + i * 30);
        transaction.inputs.forEach(input => spent.set(`${input[0]}:${input[1]}`, transaction.date));
    }
    for (let i = 0; i < transactionCount; i++) {
        pending.push(ledger.next(ledger.date + i * 30));
        if (pending.length === BATCH || i === transactionCount - 1) {
            await write(pending);
            pending = [];
            if ((i + 1) % 50000 < BATCH) {
                say(`  ledger: ${i + 1} transactions written, ${Math.round((Date.now() - start) / 1000)} s`);
            }
        }
    }
    return (Date.now() - start) / 1000;
}

// ---- measuring ----

function percentile(sorted, p) {
    return sorted.length === 0 ? null : Math.round(sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] * 100) / 100;
}

async function measure(name, clients, seconds, operation) {
    const latencies = [];
    const start     = Date.now();
    const end       = start + seconds * 1000;
    let errors      = 0, firstError = null, done = false;
    await Promise.all(_.range(clients).map(async() => {
        while (!done && Date.now() < end) {
            const begin = process.hrtime.bigint();
            try {
                if (await operation() === false) {
                    // nothing left to do
                    done = true;
                    break;
                }
                latencies.push(Number(process.hrtime.bigint() - begin) / 1e6);
            }
            catch (error) {
                errors++;
                firstError = firstError || error;
            }
        }
    }));
    const elapsed = (Date.now() - start) / 1000;
    latencies.sort((a, b) => a - b);
    const result = {
        name,
        clients,
        operations: latencies.length,
        errors,
        seconds   : Math.round(elapsed * 100) / 100,
        per_second: Math.round(latencies.length / elapsed * 10) / 10,
        p50_ms    : percentile(latencies, 0.5),
        p95_ms    : percentile(latencies, 0.95),
        p99_ms    : percentile(latencies, 0.99)
    };
    if (firstError) {
        result.first_error = String(firstError && firstError.message || firstError).substring(0, 300);
    }
    say(`  ${name.padEnd(14)} clients ${String(clients).padStart(3)}  ${String(result.per_second).padStart(9)} /s   p50 ${result.p50_ms} ms  p95 ${result.p95_ms} ms  p99 ${result.p99_ms} ms${errors ? `   errors ${errors}: ${result.first_error}` : ''}`);
    return result;
}

function engineInformation(pool) {
    const get = sql => new Promise(resolve => pool.get(sql, (error, row) => resolve(error ? {error: String(error.message || error)} : row)));
    if (IS_MYSQL) {
        return get('SELECT VERSION() AS version, @@innodb_flush_log_at_trx_commit AS innodb_flush_log_at_trx_commit, @@sync_binlog AS sync_binlog, @@log_bin AS log_bin, @@innodb_buffer_pool_size AS innodb_buffer_pool_size, @@transaction_isolation AS transaction_isolation')
            .then(row => ({engine: 'mysql', ...row, connection_limit: pool.size}));
    }
    return get('SELECT sqlite_version() AS version').then(row => ({engine: 'sqlite', ...row, journal_mode: 'WAL', synchronous: 'NORMAL (the node\'s setting)'}));
}

async function main() {
    readSettings();
    fs.mkdirSync(FOLDER, {recursive: true});
    config.DATABASE_CONNECTION.FOLDER = FOLDER;
    const metaFile                    = path.join(FOLDER, 'benchmark-ledger.json');
    const meta                        = fs.existsSync(metaFile) ? JSON.parse(fs.readFileSync(metaFile, 'utf8')) : null;
    if (meta && (meta.seed !== SEED || meta.transactions !== TRANSACTION_COUNT || meta.wallets !== WALLET_COUNT || meta.engine !== config.DATABASE_ENGINE)) {
        throw new Error(`${metaFile} holds another ledger (${JSON.stringify(meta)}): use another folder`);
    }
    await database.initialize();
    const shardID = Object.keys(database.shards).find(id => id !== SHARD_ZERO_NAME);
    const pools   = {
        [SHARD_ZERO_NAME]: database.shards[SHARD_ZERO_NAME].database,
        [shardID]        : database.shards[shardID].database
    };
    const repository = id => database.getRepository('transaction', id);
    if (IS_MYSQL && STORE_PATH === 'statements') {
        // the store alone is sent the normal version's way; the benchmark, not the node, has this switch
        [SHARD_ZERO_NAME, shardID].forEach(id => {
            const target                    = repository(id);
            const store                     = target.addTransactionFromObject.bind(target);
            target.addTransactionFromObject = (...parameters) => {
                target._isMysql = () => false;
                try {
                    return store(...parameters);
                }
                finally {
                    delete target._isMysql;
                }
            };
        });
    }
    const ledger     = new Ledger(SEED, WALLET_COUNT, shardID, database.getRepository('address').getDefaultAddressVersion().version);
    const result     = {
        label       : argument.label || '',
        date        : new Date().toISOString(),
        machine     : {
            cpu     : os.cpus()[0].model,
            cores   : os.cpus().length,
            memory  : `${Math.round(os.totalmem() / 1073741824)} GB`,
            platform: `${os.platform()} ${os.release()} ${os.arch()}`,
            node    : process.version
        },
        database    : await engineInformation(pools[SHARD_ZERO_NAME]),
        ledger      : {seed: SEED, transactions: TRANSACTION_COUNT, wallets: WALLET_COUNT, parent_gap: PARENT_GAP},
        store_path  : IS_MYSQL ? STORE_PATH : 'statements',
        measurements: []
    };
    say(`engine ${config.DATABASE_ENGINE} ${result.database.version}, ledger of ${TRANSACTION_COUNT} transactions and ${WALLET_COUNT} wallets, folder ${FOLDER}`);

    let stored = meta ? meta.stored : 0;
    if (!meta) {
        const existing = await repository(shardID).countAllTransactions();
        if (existing > 0) {
            throw new Error('the database holds transactions the benchmark did not make: use a folder and a database of the benchmark\'s own');
        }
        say('making the ledger');
        result.ledger.load_seconds = await loadLedger(ledger, pools, TRANSACTION_COUNT);
        say(`  ledger written in ${Math.round(result.ledger.load_seconds)} s`);
    }
    else {
        // the same ledger again, in memory only, up to where the last run left it
        for (let i = 0; i < TRANSACTION_COUNT; i++) {
            ledger.next(ledger.date + i * 30);
        }
        for (let i = 0; i < stored; i++) {
            ledger.next(Math.floor(Date.now() / 1000));
        }
    }
    ledger.parentGap = PARENT_GAP;
    const saveMeta = () => fs.writeFileSync(metaFile, JSON.stringify({seed: SEED, transactions: TRANSACTION_COUNT, wallets: WALLET_COUNT, engine: config.DATABASE_ENGINE, stored}));
    saveMeta();

    if (!walletUtils.isValidTransactionSignerKey({address_base: ledger.wallets[0].base, address_attribute: {key_public: ledger.wallets[0].key_public}})) {
        throw new Error('the benchmark\'s keys are not valid signer keys');
    }

    const busy         = ledger.wallets[0].base;
    const anyWallet    = () => ledger.wallets[1 + Math.floor(Math.random() * (WALLET_COUNT - 3))].base;
    // (the ledger's first transactions have no inputs: they are not read)
    const anyID        = () => ledger.id('transaction', 100 + Math.floor(Math.random() * (TRANSACTION_COUNT - 100)));
    const overShards   = read => database.applyShards(id => read(repository(id)));
    const waiting      = [];
    const pageOrder    = parseOrder('transaction', 'transaction_date desc');
    const operations   = {
        store      : async() => {
            const transaction = ledger.next(Math.floor(Date.now() / 1000));
            stored++;
            const target      = repository(transaction.isBusy ? SHARD_ZERO_NAME : shardID);
            await target.addTransactionFromObject(ledger.asObject(transaction), transaction.isBusy);
            const read = await target.getTransactionObjectFromDB(transaction.transactionID, {scheduleRecovery: false});
            if (!read || read.transaction_output_list.length !== 3 || read.transaction_signature_list.length !== 1) {
                throw new Error(`the stored transaction ${transaction.transactionID} does not read back whole`);
            }
            waiting.push([transaction.transactionID, transaction.isBusy]);
        },
        stable     : async() => {
            const next = waiting.pop();
            if (!next) {
                return false;
            }
            await repository(next[1] ? SHARD_ZERO_NAME : shardID).updateTransactionAsStable(next[0]);
        },
        balance    : () => overShards(r => r.getWalletBalance(anyWallet(), true)).then(_.sum),
        balance_own: () => overShards(r => r.getWalletBalance(busy, true)).then(_.sum),
        unspent    : () => overShards(r => r.getFreeOutput(anyWallet())),
        unspent_own: () => overShards(r => r.getFreeOutput(busy)),
        transaction: async() => {
            const id = anyID();
            for (const shard of [shardID, SHARD_ZERO_NAME]) {
                const found = await repository(shard).getTransactionObjectFromDB(id, {scheduleRecovery: false}).catch(() => null);
                if (found) {
                    return;
                }
            }
            throw new Error(`transaction ${id} not found`);
        },
        wallet_page: async() => {
            const rows  = await repository(SHARD_ZERO_NAME).listWalletTransactionPage(busy, {}, pageOrder, 20);
            const total = await repository(SHARD_ZERO_NAME).countWalletTransactionPage(busy, {});
            if (rows.length !== 20 || !(total > 20)) {
                throw new Error(`wallet page: ${rows.length} rows of ${total}`);
            }
        },
        pending    : () => overShards(r => r.findUnstableTransaction([], false))
    };
    const wanted       = name => !ONLY || ONLY.includes(name);
    const run          = async(name, clients, seconds = SECONDS) => {
        result.measurements.push(await measure(name, clients, seconds, operations[name]));
        saveMeta();
    };

    for (const clients of CLIENT_LIST) {
        say(`${clients} at once`);
        if (wanted('store')) {
            await run('store', clients);
        }
        if (wanted('stable')) {
            await run('stable', clients);
            waiting.length = 0;
        }
        for (const name of ['balance', 'balance_own', 'unspent', 'unspent_own', 'transaction', 'wallet_page', 'pending']) {
            if (wanted(name)) {
                await run(name, clients, name === 'wallet_page' || name.endsWith('_own') ? Math.min(SECONDS, 10) : SECONDS);
            }
        }
        if (wanted('mixed') && clients >= 4) {
            // a quarter of the clients write, the others read, all at once
            const writers = Math.floor(clients / 4), readers = clients - writers;
            const reads   = ['balance', 'unspent', 'transaction'];
            let turn      = 0;
            const [write, read] = await Promise.all([
                measure('mixed_write', writers, SECONDS, async() => {
                    await operations.store();
                    await operations.stable();
                }),
                measure('mixed_read', readers, SECONDS, () => operations[reads[turn++ % reads.length]]())
            ]);
            result.measurements.push(write, read);
            waiting.length = 0;
            saveMeta();
        }
    }

    result.ledger.stored_by_measurements = stored;
    fs.writeFileSync(OUT, JSON.stringify(result, null, 2));
    say(`figures written to ${OUT}`);
    await database.close();
}

if (require.main === module) {
    main().then(() => process.exit(0)).catch(error => {
        say('benchmark failed:', error && error.stack || error);
        process.exit(1);
    });
}
