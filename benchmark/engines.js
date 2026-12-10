// The same node methods timed on a real node's ledger, once on SQLite and once
// on MySQL, on the same machine: a copy of the node's SQLite files (taken with
// VACUUM INTO) and the same copy moved into MySQL with
// scripts/mysql/import-sqlite.js. Only the copies are read and written.
//
//   1. the calls' arguments, picked from the SQLite copy at random (seed 1),
//      the same for both engines:
//        node --require ./test/setup.js benchmark/engines.js pick --folder <copy> --out picks.json
//   2. each engine on its copy (MILLIX_DATABASE_ENGINE=sqlite, or mysql with
//      MILLIX_DATABASE_* and MILLIX_DATABASE_NAME naming the copy):
//        node --require ./test/setup.js benchmark/engines.js run --folder <copy> --picks picks.json --out <engine>.json
//   3. the table of both:
//        node --require ./test/setup.js benchmark/engines.js table sqlite.json mysql.json
//   4. one wallet's free outputs, all of them or what a spend or an
//      aggregation reads (see free below)
//
// Each method is called WARM_UP times, then CALLS times one call after
// another, each call with the next picked argument; the CALLS are timed. The
// node's own paths are used: the repositories, and database.applyShards where
// the API reads over every shard. Each method's answers are folded into one
// digest, so the table also says whether both engines answered the same.
//   transaction      getTransaction(id) in the shard holding it
//   balance          a wallet's stable balance over every shard (getWalletBalance)
//   unspent          a wallet's spendable outputs over every shard (getFreeOutput)
//   list_first       listTransactionFiltered, newest 20 with detail, over every shard (the API's p16=1)
//   list_deep        the same, the 20 dated at or before a picked transaction's date (p1=<date>)
//   address          a signer's public key by address base (getAddressBaseAttribute key_public)
//   store            a fresh fixture transaction stored (addTransactionFromObject), seed 1:
//                    the same transactions on both engines; written into the copy only
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import path from 'path';
import _ from 'lodash';
import sqlite3 from 'sqlite3';
import config, {SHARD_ZERO_NAME} from '../core/config/config';
import {Ledger} from './ledger-benchmark';

const WARM_UP = 20;
const CALLS   = 200;
const PICKS   = WARM_UP + CALLS;
const SEED    = 1;
const ORDER   = 'transaction_date desc';
const PAGE    = 20;

const say = (...parts) => process.stderr.write(parts.join(' ') + '\n');

function readArguments(list) {
    const values = {_: []};
    for (let i = 0; i < list.length; i++) {
        if (list[i].startsWith('--')) {
            values[list[i].substring(2)] = list[++i];
        }
        else {
            values._.push(list[i]);
        }
    }
    return values;
}

// the benchmark's seeded random numbers (mulberry32, as ledger-benchmark.js)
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

// ---- 1. picking the arguments from the SQLite copy ----

const openReadOnly = file => new Promise((resolve, reject) => {
    const database = new sqlite3.Database(file, sqlite3.OPEN_READONLY, error => error ? reject(new Error(`${file}: ${error.message}`)) : resolve(database));
});
const get          = (database, sql, parameters = []) => new Promise((resolve, reject) => database.get(sql, parameters, (error, row) => error ? reject(error) : resolve(row)));

// count rows at random rowids of table (between its first and last), each the
// first row at or after the rowid that matches condition
async function pickRows(database, table, columns, count, random, condition = '1') {
    const {low, high} = await get(database, `SELECT MIN(rowid) AS low, MAX(rowid) AS high FROM "${table}"`);
    const rows        = [];
    while (rows.length < count) {
        const rowid = low + Math.floor(random() * (high - low + 1));
        const row   = await get(database, `SELECT ${columns} FROM "${table}" WHERE rowid >= ? AND ${condition} ORDER BY rowid LIMIT 1`, [rowid]);
        if (row) {
            rows.push(row);
        }
    }
    return rows;
}

async function pick(argument) {
    const folder = path.resolve(argument.folder);
    guardOpens(folder);
    const main   = await openReadOnly(path.join(folder, config.DATABASE_CONNECTION.FILENAME_MILLIX));
    const shards = await new Promise((resolve, reject) => main.all('SELECT shard_id, schema_name FROM shard', (error, rows) => error ? reject(error) : resolve(rows)));
    const shard  = shards.find(row => fs.existsSync(path.join(folder, 'shard', row.schema_name)));
    if (!shard) {
        throw new Error(`no shard file of the shard table in ${folder}/shard`);
    }
    const ledger = await openReadOnly(path.join(folder, 'shard', shard.schema_name));
    const random = randomSource(SEED);
    say(`picking ${PICKS} arguments for each method from ${folder}, shard ${shard.shard_id}, seed ${SEED}`);
    const transactions = await pickRows(ledger, 'transaction', 'transaction_id, transaction_date', PICKS, random);
    const wallets      = await pickRows(main, 'address', 'address_key_identifier', PICKS, random);
    const signers      = await pickRows(main, 'address_attribute', 'address_base', PICKS, random,
        'address_attribute_type_id = (SELECT address_attribute_type_id FROM address_attribute_type WHERE attribute_type = \'key_public\')');
    const date         = value => typeof value === 'number' ? value : Math.floor(new Date(value).getTime() / 1000);
    const picks        = {
        seed          : SEED,
        shard_id      : shard.shard_id,
        transaction_id: transactions.map(row => row.transaction_id),
        // a deep page ends at a picked transaction's date
        date_end      : transactions.map(row => date(row.transaction_date)),
        key_identifier: wallets.map(row => row.address_key_identifier),
        address_base  : signers.map(row => row.address_base)
    };
    fs.writeFileSync(argument.out, JSON.stringify(picks));
    main.close();
    ledger.close();
    say(`picks written to ${argument.out}`);
}

// ---- the copy only ----
// A node's millix.sqlite keeps the paths of the node it came from: the shard
// table's schema_path (where the SQLite node opens each shard) and the key
// and job files in the config table. Copied with VACUUM INTO, they still name
// the live node's files. The run refuses to start while any of them lies
// outside the copy's folder, and every SQLite file it opens is printed and
// checked as it opens: the node's pools (their worker threads open the file)
// and sqlite3.Database in this thread.
function inside(root, file) {
    const resolved = path.resolve(file);
    return resolved === root || resolved.startsWith(root + path.sep);
}

function guardOpens(root) {
    const check = (file, by) => {
        if (!file || file === ':memory:') {
            return;
        }
        say(`  opens ${path.resolve(file)} (${by})`);
        if (!inside(root, file)) {
            throw new Error(`refused: ${path.resolve(file)} lies outside ${root}`);
        }
    };
    const {Pool}     = require('../database/pool/pool');
    const initialize = Pool.prototype.initialize;
    Pool.prototype.initialize = function() {
        try {
            check(path.join(this.databaseFolder, this.databaseName), 'node pool');
        }
        catch (error) {
            return Promise.reject(error);
        }
        return initialize.apply(this, arguments);
    };
    const Database = sqlite3.Database;
    const guarded  = function(file, ...rest) {
        check(file, 'sqlite3');
        return new Database(file, ...rest);
    };
    guarded.prototype = Database.prototype;
    sqlite3.Database  = guarded;
}

async function refuseOutsidePaths(folder) {
    const root  = path.resolve(folder);
    const main  = await openReadOnly(path.join(root, config.DATABASE_CONNECTION.FILENAME_MILLIX));
    const all   = sql => new Promise((resolve, reject) => main.all(sql, (error, rows) => error ? reject(error) : resolve(rows)));
    const paths = [
        ...(await all('SELECT schema_path || schema_name AS file FROM shard')).map(row => ['shard', row.file]),
        ...(await all('SELECT config_name, value FROM config WHERE value LIKE \'/%\'')).map(row => [row.config_name, row.value])
    ];
    main.close();
    const outside = paths.filter(([, file]) => !inside(root, file));
    for (const [name, file] of paths) {
        say(`  ${inside(root, file) ? 'inside ' : 'OUTSIDE'} ${name} ${file}`);
    }
    if (outside.length > 0) {
        throw new Error(`refused: ${outside.length} path(s) in the copy lie outside ${root}; point them into the copy first`);
    }
}

// ---- 2. timing the methods on one engine ----

function percentile(sorted, p) {
    return sorted.length === 0 ? null : Math.round(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)] * 100) / 100;
}

async function time(name, call) {
    const latencies = [];
    const digest    = crypto.createHash('sha256');
    let errors      = 0, firstError = null;
    for (let i = 0; i < PICKS; i++) {
        const begin = process.hrtime.bigint();
        let answer;
        try {
            answer = await call(i);
        }
        catch (error) {
            errors++;
            firstError = firstError || error;
            answer     = 'error';
        }
        const milliseconds = Number(process.hrtime.bigint() - begin) / 1e6;
        if (i >= WARM_UP) {
            latencies.push(milliseconds);
            digest.update(String(answer) + '\n');
        }
    }
    latencies.sort((a, b) => a - b);
    const result = {
        name,
        calls : latencies.length,
        errors,
        p50_ms: percentile(latencies, 0.5),
        p95_ms: percentile(latencies, 0.95),
        max_ms: Math.round(latencies[latencies.length - 1] * 100) / 100,
        digest: digest.digest('hex').substring(0, 16)
    };
    if (firstError) {
        result.first_error = String(firstError && firstError.message || firstError).substring(0, 300);
    }
    say(`  ${name.padEnd(12)} p50 ${result.p50_ms} ms  p95 ${result.p95_ms} ms  max ${result.max_ms} ms  answers ${result.digest}${errors ? `  errors ${errors}: ${result.first_error}` : ''}`);
    return result;
}

async function run(argument) {
    const folder = path.resolve(argument.folder) + path.sep;
    const picks  = JSON.parse(fs.readFileSync(argument.picks, 'utf8'));
    const engine = config.DATABASE_ENGINE;
    if (engine === 'mysql' && !process.env.MILLIX_DATABASE_NAME) {
        throw new Error('on MySQL set MILLIX_DATABASE_NAME to the copy\'s database');
    }
    guardOpens(path.resolve(folder));
    await refuseOutsidePaths(folder);
    config.DATABASE_CONNECTION.FOLDER = folder;
    const database                    = require('../database/database').default;
    await database.initialize();
    const shardID = picks.shard_id;
    if (!database.shards[shardID]) {
        throw new Error(`the copy has no shard ${shardID}`);
    }
    const repository   = id => database.getRepository('transaction', id);
    const overShards   = (read, orderBy, limit) => database.applyShards(id => read(repository(id)), orderBy, limit);
    const amounts      = list => _.sum((list || []).map(Number));
    const outputs      = rows => _.sortBy((rows || []).map(row => `${row.transaction_id}:${row.output_position}:${row.amount}`)).join(',');
    const dates        = rows => (rows || []).map(row => row.transaction_date instanceof Date ? Math.floor(row.transaction_date.getTime() / 1000) : row.transaction_date).join(',');
    const ledger       = new Ledger(SEED, 50, shardID, database.getRepository('address').getDefaultAddressVersion().version);
    ledger.date        = 1735689600;
    const methods      = {
        transaction: async i => {
            const row = await repository(shardID).getTransaction(picks.transaction_id[i], shardID);
            if (!row) {
                throw new Error(`transaction ${picks.transaction_id[i]} not found`);
            }
            return row.transaction_id;
        },
        balance    : i => overShards(r => r.getWalletBalance(picks.key_identifier[i], true)).then(amounts),
        unspent    : i => overShards(r => r.getFreeOutput(picks.key_identifier[i])).then(outputs),
        list_first : () => overShards(r => r.listTransactionFiltered({}, {detail: true}, ORDER, PAGE), ORDER, PAGE).then(dates),
        list_deep  : i => overShards(r => r.listTransactionFiltered({transaction_date_end: picks.date_end[i]}, {detail: true}, ORDER, PAGE), ORDER, PAGE).then(dates),
        address    : i => database.getRepository('address').getAddressBaseAttribute(picks.address_base[i], 'key_public'),
        store      : async i => {
            const transaction = ledger.next(ledger.date + i * 30);
            await repository(shardID).addTransactionFromObject(ledger.asObject(transaction), false);
            return transaction.transactionID;
        }
    };
    const only         = argument.only ? argument.only.split(',') : Object.keys(methods);
    const result       = {
        engine,
        date   : new Date().toISOString(),
        machine: {
            cpu     : os.cpus()[0].model,
            cores   : os.cpus().length,
            memory  : `${Math.round(os.totalmem() / 1073741824)} GB`,
            platform: `${os.platform()} ${os.release()} ${os.arch()}`,
            node    : process.version
        },
        warm_up: WARM_UP,
        calls  : CALLS,
        methods: []
    };
    say(`engine ${engine}, copy ${engine === 'mysql' ? process.env.MILLIX_DATABASE_NAME : folder}, shard ${shardID}`);
    for (const name of Object.keys(methods).filter(name => only.includes(name))) {
        result.methods.push(await time(name, methods[name]));
        fs.writeFileSync(argument.out, JSON.stringify(result, null, 2));
    }
    await database.close();
    say(`figures written to ${argument.out}`);
}

// ---- 4. one wallet's free outputs: every one (getFreeOutput), or only what a
// spend or an aggregation reads (core/wallet/free-output.js) ----
// One read per start, so the server can be restarted cold before each:
//   node --require ./test/setup.js benchmark/engines.js free --folder <copy> --wallet <key> --read unspent|spend|aggregate [--amount <n>] [--check] --out <file.jsonl>
// --check also reads every free output and says whether selectOutputs chooses
// the same from both (spend). The wallet's spend cache and address
// information are not applied: the copy has no unlocked wallet.

async function free(argument) {
    const folder = path.resolve(argument.folder) + path.sep;
    if (config.DATABASE_ENGINE === 'mysql' && !process.env.MILLIX_DATABASE_NAME) {
        throw new Error('on MySQL set MILLIX_DATABASE_NAME to the copy\'s database');
    }
    guardOpens(path.resolve(folder));
    await refuseOutsidePaths(folder);
    config.DATABASE_CONNECTION.FOLDER = folder;
    const database = require('../database/database').default;
    const {selectOutputs}                                           = require('../core/wallet/output-selection');
    const {compareOutput, FreeOutputCursor, outputsForAggregation, outputsForSpend} = require('../core/wallet/free-output');
    await database.initialize();
    const key     = argument.wallet;
    const counted = {rows: 0, pages: 0};
    const open    = (descending, after = null, limit = undefined) => new FreeOutputCursor((descending, after, limit) => database.applyShards(id => database.getRepository('transaction', id).listFreeOutputPage(key, {
        descending,
        after,
        limit
    })).then(rows => {
        counted.rows += rows.length;
        counted.pages++;
        return rows;
    }), outputs => Promise.resolve(outputs), descending, after, limit);
    const every   = () => database.applyShards(id => database.getRepository('transaction', id).getFreeOutput(key)).then(rows => rows || []);
    const amount  = Number(argument.amount);
    const reads   = {
        unspent  : every,
        spend    : () => outputsForSpend(open, amount, config.TRANSACTION_INPUT_MAX),
        aggregate: () => outputsForAggregation(open, {
            count       : config.WALLET_AGGREGATION_TRANSACTION_INPUT_COUNT,
            countMin    : config.WALLET_AGGREGATION_AUTO_OUTPUT_MIN,
            smallerFirst: config.WALLET_AGGREGATION_CONSUME_SMALLER_FIRST,
            feeProxy    : config.TRANSACTION_FEE_PROXY,
            feeDefault  : config.TRANSACTION_FEE_DEFAULT
        })
    };
    if (!reads[argument.read]) {
        throw new Error('--read unspent, spend or aggregate');
    }
    const begin   = process.hrtime.bigint();
    const outputs = await reads[argument.read]();
    const result  = {
        engine : config.DATABASE_ENGINE,
        date   : new Date().toISOString(),
        wallet : key,
        read   : argument.read,
        amount : argument.read === 'spend' ? amount : undefined,
        ms     : Math.round(Number(process.hrtime.bigint() - begin) / 1e4) / 100,
        outputs: outputs.length,
        rows   : argument.read === 'unspent' ? outputs.length : counted.rows,
        pages  : argument.read === 'unspent' ? 1 : counted.pages
    };
    if (argument.check !== undefined && argument.read === 'spend') {
        const choose = list => {
            try {
                const selection = selectOutputs(_.orderBy(list.slice().sort(compareOutput), ['amount'], ['asc']), amount, {
                    inputMax : config.TRANSACTION_INPUT_MAX,
                    changeMin: config.WALLET_TRANSACTION_CHANGE_MIN,
                    tryMax   : config.WALLET_TRANSACTION_SELECTION_TRY_MAX
                });
                return JSON.stringify({...selection, output_list: selection.output_list.map(o => `${o.transaction_id}:${o.output_position}`)});
            }
            catch (error) {
                return JSON.stringify(error);
            }
        };
        const all          = await every();
        result.free        = all.length;
        result.same_choice = choose(outputs) === choose(all);
        result.choice      = JSON.parse(choose(outputs));
        result.choice.output_list && (result.choice.inputs = result.choice.output_list.length, delete result.choice.output_list);
    }
    say(`  ${result.read}${result.amount !== undefined ? ` ${result.amount}` : ''}: ${result.ms} ms, ${result.outputs} outputs handed over, ${result.rows} rows in ${result.pages} reads${result.same_choice !== undefined ? `, same choice as from all ${result.free}: ${result.same_choice ? 'yes' : 'NO'}` : ''}`);
    fs.appendFileSync(argument.out, JSON.stringify(result) + '\n');
    await database.close();
}

// ---- 3. the table ----

function table(files) {
    const results = files.map(file => JSON.parse(fs.readFileSync(file, 'utf8')));
    const names   = _.uniq(_.flatMap(results, result => result.methods.map(method => method.name)));
    const head    = ['method', ...results.flatMap(result => [`${result.engine} p50`, `${result.engine} p95`, `${result.engine} max`]), 'same answers'];
    const lines   = [`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`];
    for (const name of names) {
        const found = results.map(result => result.methods.find(method => method.name === name));
        const cells = found.flatMap(method => method ? [method.p50_ms, method.p95_ms, method.max_ms].map(ms => `${ms} ms`) : ['', '', '']);
        const same  = found.every(method => method && !method.errors) && _.uniq(found.map(method => method.digest)).length === 1 ? 'yes' : 'no';
        lines.push(`| ${name} | ${cells.join(' | ')} | ${same} |`);
    }
    process.stdout.write(lines.join('\n') + '\n');
}

if (require.main === module) {
    const argument = readArguments(process.argv.slice(2));
    const command  = argument._[0];
    const done     = command === 'pick' ? pick(argument) : command === 'run' ? run(argument) : command === 'free' ? free(argument) : command === 'table' ? Promise.resolve(table(argument._.slice(1))) : Promise.reject(new Error('usage: engines.js pick|run|free|table (see the head of the file)'));
    done.then(() => process.exit(0)).catch(error => {
        say('engines.js failed:', error && error.stack || error);
        process.exit(1);
    });
}
