// A spend's and an aggregation's free outputs read a page at a time
// (listFreeOutputPage, core/wallet/free-output.js) answer as SQLite's do, and
// the wallet's choice made from them is the choice it makes from every free
// output getFreeOutput answers: on the fixture's busy wallet, and on a wallet
// of 4,000 outputs planted on the fixture's transactions, many of one amount.
// Run on the Starlink mini through ~/keel/rig/node-mysql.sh, which sets
// MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert            = require('node:assert');
const sqlite3           = require('sqlite3');
const _                 = require('lodash');
require('../../database/database');
const TransactionSqlite = require('../../database/repositories/transaction').default;
const TransactionMysql  = require('../../database/repositories/mysql/transaction').default;
const config            = require('../../core/config/config').default;
const {selectOutputs}   = require('../../core/wallet/output-selection');
const {compareOutput, FreeOutputCursor, outputsForAggregation, outputsForSpend} = require('../../core/wallet/free-output');
const {equal, fixture}  = require('./equal');

// the fixture's wallets hold their outputs in shard zero (the main database)
const SHARD_ZERO = {name: 'transaction', shard: 'shard_zero'};
const MANY       = '1ManyOutputsWa11etAAAAAAAAAAAAAAA';
const SELECTED   = {
    inputMax : config.TRANSACTION_INPUT_MAX,
    changeMin: config.WALLET_TRANSACTION_CHANGE_MIN,
    tryMax   : config.WALLET_TRANSACTION_SELECTION_TRY_MAX
};

let made, plants;

function sqliteAll(file, sql, parameters = []) {
    return new Promise((resolve, reject) => {
        const database = new sqlite3.Database(file, sqlite3.OPEN_READONLY);
        database.all(sql, parameters, (err, rows) => database.close(() => err ? reject(err) : resolve(rows)));
    });
}

const id = o => `${o.transaction_id}:${o.output_position}`;

function choose(outputs, amount) {
    try {
        const selection = selectOutputs(_.orderBy(outputs, ['amount'], ['asc']), amount, SELECTED);
        return {
            ...selection,
            output_list: selection.output_list.map(id)
        };
    }
    catch (e) {
        return e;
    }
}

// aggregateOutputs' choice (core/wallet/wallet.js), from a list
function aggregate(outputs, countMin) {
    if (!outputs.length) {
        return 'insufficient_balance';
    }
    if (outputs.length < countMin) {
        return 'aggregation_not_required';
    }
    outputs = _.orderBy(outputs, ['amount'], [config.WALLET_AGGREGATION_CONSUME_SMALLER_FIRST ? 'asc' : 'desc']);
    const used = [];
    let total  = 0;
    let last   = 0;
    let i      = 0;
    for (; i < outputs.length && used.length < config.WALLET_AGGREGATION_TRANSACTION_INPUT_COUNT; i++) {
        total += outputs[i].amount;
        last = outputs[i].amount;
        used.push(outputs[i]);
    }
    if (total <= config.TRANSACTION_FEE_PROXY) {
        total -= last;
        const required = config.TRANSACTION_FEE_PROXY - total + 1;
        for (; i < outputs.length; i++) {
            if (outputs[i].amount >= required) {
                total += outputs[i].amount;
                used[used.length - 1] = outputs[i];
            }
        }
    }
    return total <= config.TRANSACTION_FEE_DEFAULT ? 'aggregation_not_possible' : used.map(id);
}

// on a repository: every free output in order, page by page, and the
// choices made from what a spend and an aggregation read, beside those made
// from every free output
async function freeOutputCheck(key, amounts) {
    const all  = (await this.getFreeOutput(key) || []).sort(compareOutput);
    const open = (descending, after = null, first = undefined) => new FreeOutputCursor((descending, after, limit) => this.listFreeOutputPage(key, {
        descending,
        after,
        limit
    }), outputs => Promise.resolve(outputs), descending, after, first);
    const answer = {
        free     : all.length,
        ascending: [],
        spend    : {},
        aggregate: {}
    };
    for (const descending of [false, true]) {
        const cursor = open(descending);
        const order  = [];
        let output;
        while ((output = await cursor.next())) {
            order.push(id(output));
        }
        answer[descending ? 'descending' : 'ascending'] = order.join(' ');
        const expected = (descending ? all.slice().reverse() : all).map(id).join(' ');
        if (order.join(' ') !== expected) {
            throw new Error(`${descending ? 'descending' : 'ascending'} pages are not every free output in order`);
        }
    }
    for (const amount of amounts) {
        const bounded = await outputsForSpend(open, amount, SELECTED.inputMax);
        const chosen  = choose(bounded, amount);
        assert.deepStrictEqual(chosen, choose(all, amount), `the same choice for ${amount}`);
        answer.spend[amount] = {
            read  : bounded.length,
            chosen: JSON.stringify(chosen)
        };
    }
    for (const countMin of [0, config.WALLET_AGGREGATION_AUTO_OUTPUT_MIN]) {
        const bounded = await outputsForAggregation(open, {
            count       : config.WALLET_AGGREGATION_TRANSACTION_INPUT_COUNT,
            countMin,
            smallerFirst: config.WALLET_AGGREGATION_CONSUME_SMALLER_FIRST,
            feeProxy    : config.TRANSACTION_FEE_PROXY,
            feeDefault  : config.TRANSACTION_FEE_DEFAULT
        });
        const chosen  = aggregate(bounded, countMin);
        assert.deepStrictEqual(chosen, aggregate(all, countMin), `the same aggregation, at least ${countMin}`);
        answer.aggregate[countMin] = {
            read  : bounded.length,
            chosen: JSON.stringify(chosen)
        };
    }
    return answer;
}

before(async() => {
    made = await fixture();
    // 4,000 outputs to one wallet on the fixture's first 200 transactions,
    // positions 500 on: 1,000 to 2,500 in steps of 500 for most (many of one
    // amount), a few up to 50,000,000
    const carriers = (await sqliteAll(made.sqlite.main, 'SELECT transaction_id FROM `transaction` ORDER BY transaction_id LIMIT 200')).map(row => row.transaction_id);
    const rows     = [];
    carriers.forEach((transactionID, t) => _.times(20, j => {
        const n      = t * 20 + j;
        const amount = n % 331 === 0 ? 1000000 + (n * 7919) % 49000000 : 1000 + 500 * ((n * 13) % 4);
        rows.push([transactionID, 'shard', 500 + j, `1ManyBase${n % 40}0a0${MANY}`, MANY, amount, 1735689600, 1, null, 0, null, 0, 1, 1735689600]);
    }));
    plants = _.chunk(rows, 500).map(chunk => [
        'INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount, stable_date, is_stable, spent_date, is_spent, double_spend_date, is_double_spend, status, create_date) VALUES ' +
        chunk.map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)').join(', '),
        _.flatten(chunk)
    ]);

    TransactionSqlite.prototype.selfTestFreeOutputThen = async function(plantList, ...args) {
        for (const [sql, parameters] of plantList) {
            await new Promise((resolve, reject) => this.database.run(sql, parameters, err => err ? reject(err) : resolve()));
        }
        return freeOutputCheck.call(this, ...args);
    };
    // the planted rows and getFreeOutput are the test's, not the read's: they
    // are kept out of the log the explain check reads
    TransactionMysql.prototype.selfTestFreeOutputThen = async function(plantList, key, amounts) {
        const log = process.env.MILLIX_SQL_LOG;
        delete process.env.MILLIX_SQL_LOG;
        const getFreeOutput = this.getFreeOutput;
        try {
            for (const [sql, parameters] of plantList) {
                await this.database.query(sql, parameters);
            }
        }
        finally {
            if (log) {
                process.env.MILLIX_SQL_LOG = log;
            }
        }
        this.getFreeOutput = function(...args) {
            const logged = process.env.MILLIX_SQL_LOG;
            delete process.env.MILLIX_SQL_LOG;
            return getFreeOutput.apply(this, args).finally(() => logged && (process.env.MILLIX_SQL_LOG = logged));
        };
        try {
            return await freeOutputCheck.call(this, key, amounts);
        }
        finally {
            delete this.getFreeOutput;
        }
    };
});

after(() => {
    delete TransactionSqlite.prototype.selfTestFreeOutputThen;
    delete TransactionMysql.prototype.selfTestFreeOutputThen;
});

test('listFreeOutputPage: the busy wallet, every amount from one output to more than it holds', async(t) => {
    const key   = made.ledger.busyWallet;
    const all   = await equal(SHARD_ZERO, 'getFreeOutput', key);
    const sizes = _.sortBy(all.map(o => o.amount)).reverse();
    const total = _.sum(sizes);
    const amounts = _.uniq([1, 1001, 50000, sizes[0], sizes[0] + 1, sizes[1] + sizes[2], Math.floor(total / 2), total, total + 1]);
    const answer  = await equal(SHARD_ZERO, 'selfTestFreeOutputThen', [], key, amounts);
    t.diagnostic(`busy wallet: ${answer.free} free; read for a spend of ${amounts.map(a => `${a}: ${answer.spend[a].read}`).join(', ')}; aggregation ${answer.aggregate[0].read}`);
    assert.strictEqual(answer.free, all.length);
});

test('listFreeOutputPage: a wallet of 4,000 outputs', async(t) => {
    const amounts = [1001, 2001, 3500, 7000, 50001, 1000000, 25000000, 60000000, 200000000];
    const answer  = await equal(SHARD_ZERO, 'selfTestFreeOutputThen', plants, MANY, amounts);
    t.diagnostic(`4,000 planted: ${answer.free} free; read for a spend of ${amounts.map(a => `${a}: ${answer.spend[a].read}`).join(', ')}; aggregation ${answer.aggregate[0].read}, at least ${config.WALLET_AGGREGATION_AUTO_OUTPUT_MIN}: ${answer.aggregate[config.WALLET_AGGREGATION_AUTO_OUTPUT_MIN].read}`);
    assert.strictEqual(answer.free, 4000);
    assert.ok(answer.spend[25000000].read < 100);
});

test('listFreeOutputPage: a wallet with none', async() => {
    assert.deepStrictEqual(await equal(SHARD_ZERO, 'listFreeOutputPage', 'no-such-wallet', {descending: true, after: null, limit: 10}), []);
});
