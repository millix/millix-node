import {after, before, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import _ from 'lodash';
import sqlite3 from 'sqlite3';
import database from '../database/database';
import Transaction from '../database/repositories/transaction';
import transactionPage from '../api/2gEAAdD8D2WlHp0t';
import unspentPage from '../api/cHANHPnbGAiCEXvA';
import {pageAcrossShards, parseOrder, parseSearch} from '../core/wallet/wallet-page';
import config from '../core/config/config';

// a wallet's transactions and unspent outputs a page at a time over two
// shards, each a real database made from the shard schema

const KEY   = '1WalletKeyAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER = '1OtherKeyBBBBBBBBBBBBBBBBBBBBBBBB';
const PROXY = '1ProxyKeyCCCCCCCCCCCCCCCCCCCCCCCC';

function openShard() {
    const sql = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'initialize-millix-shard-sqlite3.sql'), 'utf8').replace(/PRAGMA[^;]*;/g, '');
    const db  = new sqlite3.Database(':memory:');
    const pool = {};
    ['run', 'get', 'all'].forEach(type => pool[type] = (query, parameters, callback) => db[type](query, parameters, (err, data) => callback(err, type === 'run' ? undefined : data)));
    return new Promise((resolve, reject) => db.exec(sql, err => err ? reject(err) : resolve({db, repository: new Transaction(pool)})));
}

const run = (db, sql, parameters) => new Promise((resolve, reject) => db.run(sql, parameters, err => err ? reject(err) : resolve()));

// a transaction: inputs [{key, double}], outputs [{key, amount, position, stable, spent}]
async function add(db, id, date, {inputs = [], outputs = [], status = 1}) {
    await run(db, 'INSERT INTO `transaction` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, stable_date, is_stable, status) VALUES (?,?,?,?,?,?,?,?)',
        [id, 'shard', date, PROXY, 'hash', date, 1, status]);
    for (const [i, input] of inputs.entries()) {
        await run(db, 'INSERT INTO transaction_input (transaction_id, shard_id, input_position, address, address_key_identifier, is_double_spend, status) VALUES (?,?,?,?,?,?,?)',
            [id, 'shard', i, `${input.key}0a0${input.key}`, input.key, input.double ? 1 : 0, status]);
    }
    for (const [i, output] of outputs.entries()) {
        await run(db, 'INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount, is_stable, stable_date, is_spent, status) VALUES (?,?,?,?,?,?,?,?,?,?)',
            [id, 'shard', output.position ?? i, `${output.key}0a0${output.key}`, output.key, output.amount, output.stable === false ? 0 : 1, output.stable === false ? null : date + 60, output.spent ? 1 : 0, status]);
    }
}

const shards = [];
// every valid transaction of the wallet: [id, date, amount_net, is_own]
const expected = [];

// the ledger here is SQLite files, so the reads are SQLite's statements on any
// engine the run is set to (their MySQL statements are proven on both engines
// by test/engines/wallet-reads.test.js)
const runEngine = config.DATABASE_ENGINE;

before(async() => {
    config.DATABASE_ENGINE = 'sqlite';
    shards.push(await openShard(), await openShard());
    const [a, b] = shards.map(s => s.db);
    // the main shard: 30 payments to the wallet, some paying it twice in one transaction
    for (let i = 0; i < 30; i++) {
        const id = `rx${String(i).padStart(3, '0')}`;
        const outputs = [{key: KEY, amount: 1000 + i}, {key: OTHER, amount: 7}];
        i % 3 === 0 && outputs.push({key: KEY, amount: 500, stable: false});
        await add(a, id, 1600000000 + i * 100, {inputs: [{key: OTHER}], outputs});
        expected.push([id, 1600000000 + i * 100, 1000 + i + (i % 3 === 0 ? 500 : 0), 0]);
    }
    // the other shard: payments interleaved by date, sends with change and a fee, the wallet's own moves, one invalid
    for (let i = 0; i < 25; i++) {
        const id = `sh${String(i).padStart(3, '0')}`, date = 1600000050 + i * 100;
        if (i % 5 === 0) {
            await add(b, id, date, {inputs: [{key: KEY}], outputs: [{key: OTHER, amount: 5000 + i}, {key: KEY, amount: 300, spent: true}, {key: PROXY, amount: 1000, position: -1}]});
            expected.push([id, date, -(5000 + i + 1000), 0]);
        }
        else if (i % 5 === 1) {
            await add(b, id, date, {inputs: [{key: KEY}], outputs: [{key: KEY, amount: 20000}, {key: PROXY, amount: 1000, position: -1}]});
            expected.push([id, date, -1000, 1]);
        }
        else {
            await add(b, id, date, {inputs: [{key: OTHER, double: i === 7}], outputs: [{key: KEY, amount: 2000 + i}]});
            expected.push([id, date, 2000 + i, 0]);
        }
    }
    await add(b, 'bad001', 1600009999, {inputs: [{key: OTHER}], outputs: [{key: KEY, amount: 99}], status: 3});
    // someone else's transaction in the same shard
    await add(b, 'oth001', 1600005555, {inputs: [{key: OTHER}], outputs: [{key: PROXY, amount: 10}]});

    database.__saved = {applyShards: database.applyShards, getRepository: database.getRepository};
    database.applyShards   = func => Promise.all(shards.map((s, i) => func(`shard${i}`).catch(() => []))).then(lists => [].concat(...lists));
    database.getRepository = (name, shardID) => shards[Number(String(shardID).slice(5))]?.repository;
});

after(() => {
    config.DATABASE_ENGINE = runEngine;
    Object.assign(database, database.__saved);
    shards.forEach(s => s.db.close());
});

// an endpoint's answer to a GET with these parameters
function ask(endpoint, query) {
    return new Promise(resolve => {
        const res = {
            code  : 200,
            status: code => (res.code = code, res),
            send  : body => resolve({code: res.code, body})
        };
        endpoint.handler(null, {method: 'GET', query}, res);
    });
}

async function wholeList(endpoint, query, size, listName) {
    const first = await ask(endpoint, {...query, p1: 0, p2: size});
    const count = first.body.transaction_count;
    const rows  = [];
    for (let offset = 0; offset < count; offset += size) {
        rows.push(...(await ask(endpoint, {...query, p1: offset, p2: size})).body[listName]);
    }
    return {count, rows};
}

const sortedBy = (rows, key, desc = true) => _.orderBy(rows, [key, 1, 0], [desc ? 'desc' : 'asc', desc ? 'desc' : 'asc', desc ? 'desc' : 'asc']);

describe('list_wallet_transaction_page', () => {
    test('counts every valid transaction of the wallet in every shard, each once', async() => {
        const {body} = await ask(transactionPage, {p0: KEY});
        assert.equal(body.transaction_count, expected.length);
        assert.equal(body.transaction_list.length, 20);
    });

    test('pages through the whole history by date, newest first, the last page holding the oldest', async() => {
        const {count, rows} = await wholeList(transactionPage, {p0: KEY}, 7, 'transaction_list');
        assert.equal(count, expected.length);
        assert.deepEqual(rows.map(r => r.transaction_id), sortedBy(expected, 1).map(e => e[0]));
        assert.equal(rows.at(-1).transaction_id, 'rx000');
    });

    test('oldest first, and the page past the middle read from the other end matches', async() => {
        const asc = sortedBy(expected, 1, false).map(e => e[0]);
        for (const offset of [0, 13, 40, 50, 54]) {
            const {body} = await ask(transactionPage, {p0: KEY, p1: offset, p2: 5, p3: 'transaction_date asc'});
            assert.deepEqual(body.transaction_list.map(r => r.transaction_id), asc.slice(offset, offset + 5), `offset ${offset}`);
        }
    });

    test('what each moved for the wallet: a payment in, a send and its fee out, an own move its fee', async() => {
        const {body} = await ask(transactionPage, {p0: KEY, p2: 1000});
        const net = Object.fromEntries(body.transaction_list.map(r => [r.transaction_id, [r.amount_net, r.is_own]]));
        expected.forEach(([id, , amount, own]) => assert.deepEqual(net[id], [amount, own], id));
        assert.equal(body.transaction_list.find(r => r.transaction_id === 'sh007').is_double_spend, 1);
    });

    test('sorts by amount over the whole history, not a page', async() => {
        const {rows} = await wholeList(transactionPage, {p0: KEY, p3: 'amount desc'}, 9, 'transaction_list');
        assert.deepEqual(rows.map(r => r.amount_net), _.orderBy(expected.map(e => e[2]), [], ['desc']));
        const {body} = await ask(transactionPage, {p0: KEY, p1: 0, p2: 3, p3: 'amount asc'});
        assert.deepEqual(body.transaction_list.map(r => r.amount_net), _.sortBy(expected.map(e => e[2])).slice(0, 3));
    });

    test('sorts by type: payments in first, then sends, then the wallet\'s own moves', async() => {
        const {body} = await ask(transactionPage, {p0: KEY, p2: 1000, p3: 'type asc'});
        const kinds = body.transaction_list.map(r => (r.withdrawal ? (r.is_own ? 2 : 1) : 0));
        assert.deepEqual(kinds, _.sortBy(kinds));
    });

    test('leaves out the wallet\'s own moves when asked, from the count too', async() => {
        const {count, rows} = await wholeList(transactionPage, {p0: KEY, p4: '0'}, 10, 'transaction_list');
        assert.equal(count, expected.filter(e => !e[3]).length);
        assert.ok(rows.every(r => r.is_own === 0));
    });

    test('a search: the start of a transaction id, an amount moved, a counterparty', async() => {
        assert.deepEqual((await ask(transactionPage, {p0: KEY, p5: 'sh01'})).body.transaction_list.map(r => r.transaction_id).sort(),
            expected.map(e => e[0]).filter(id => id.startsWith('sh01')).sort());
        assert.deepEqual((await ask(transactionPage, {p0: KEY, p5: '1,503'})).body.transaction_list.map(r => r.transaction_id), ['rx003']);
        assert.deepEqual((await ask(transactionPage, {p0: KEY, p5: '6,005'})).body.transaction_list.map(r => r.transaction_id), ['sh005']);
        const withProxy = await ask(transactionPage, {p0: KEY, p5: PROXY});
        assert.equal(withProxy.body.transaction_count, expected.filter(e => e[0].startsWith('sh') && e[2] < 0).length);
    });

    test('refuses a missing key, a bad order and a page over the limit', async() => {
        assert.equal((await ask(transactionPage, {})).code, 400);
        assert.equal((await ask(transactionPage, {p0: KEY, p3: 'rowid desc'})).code, 400);
        assert.equal((await ask(transactionPage, {p0: KEY, p2: 1001})).code, 400);
        assert.equal((await ask(transactionPage, {p0: KEY, p1: -1})).code, 400);
    });

    test('an offset past the end is an empty page with the count', async() => {
        const {body} = await ask(transactionPage, {p0: KEY, p1: 500});
        assert.deepEqual(body, {transaction_count: expected.length, transaction_list: []});
    });
});

describe('list_unspent_output_page', () => {
    // the wallet's unspent outputs: every output to it not spent in a valid transaction
    const unspent = () => {
        const list = [];
        for (let i = 0; i < 30; i++) {
            list.push({id: `rx${String(i).padStart(3, '0')}`, amount: 1000 + i, stable: 1});
            i % 3 === 0 && list.push({id: `rx${String(i).padStart(3, '0')}`, amount: 500, stable: 0});
        }
        for (let i = 0; i < 25; i++) {
            const id = `sh${String(i).padStart(3, '0')}`;
            i % 5 === 1 ? list.push({id, amount: 20000, stable: 1}) : i % 5 !== 0 && list.push({id, amount: 2000 + i, stable: 1});
        }
        return list;
    };

    test('counts stable, pending and both', async() => {
        const all = unspent();
        assert.equal((await ask(unspentPage, {p0: KEY})).body.transaction_output_count, all.length);
        assert.equal((await ask(unspentPage, {p0: KEY, p1: '1'})).body.transaction_output_count, all.filter(o => o.stable).length);
        assert.equal((await ask(unspentPage, {p0: KEY, p1: '0'})).body.transaction_output_count, all.filter(o => !o.stable).length);
    });

    test('pages through all of them by amount, largest first', async() => {
        const amounts = [];
        const count   = (await ask(unspentPage, {p0: KEY})).body.transaction_output_count;
        for (let offset = 0; offset < count; offset += 8) {
            amounts.push(...(await ask(unspentPage, {p0: KEY, p2: offset, p3: 8, p4: 'amount desc'})).body.transaction_output_list.map(o => o.amount));
        }
        assert.deepEqual(amounts, _.orderBy(unspent().map(o => o.amount), [], ['desc']));
    });

    test('by stable date, a pending output the latest', async() => {
        const {body} = await ask(unspentPage, {p0: KEY, p3: 1000, p4: 'stable_date desc'});
        const pending = unspent().filter(o => !o.stable).length;
        assert.ok(body.transaction_output_list.slice(0, pending).every(o => o.is_stable === 0));
        assert.ok(body.transaction_output_list.slice(pending).every(o => o.is_stable === 1));
    });

    test('a search by amount', async() => {
        const {body} = await ask(unspentPage, {p0: KEY, p5: '20000'});
        assert.equal(body.transaction_output_count, unspent().filter(o => o.amount === 20000).length);
    });
});

describe('a page over several shards', () => {
    test('every offset of a list split over three shards, both orders, both ends', async() => {
        const all   = _.times(37, i => ({transaction_date: 1000 + (i * 7919) % 50, transaction_id: `t${String(i).padStart(2, '0')}`}));
        const split = [all.filter((r, i) => i % 3 === 0), all.filter((r, i) => i % 3 === 1), all.filter((r, i) => i % 3 === 2)];
        for (const orderBy of ['transaction_date desc', 'transaction_date asc']) {
            const order = parseOrder('unspent', orderBy);
            order.columns = ['transaction_date', 'transaction_id'];
            const whole = all.slice().sort((a, b) => {
                const k = a.transaction_date - b.transaction_date || (a.transaction_id < b.transaction_id ? -1 : 1);
                return order.desc ? -k : k;
            });
            const read = (o, n) => Promise.resolve([].concat(...split.map(rows => rows.slice().sort((a, b) => {
                const k = a.transaction_date - b.transaction_date || (a.transaction_id < b.transaction_id ? -1 : 1);
                return o.desc ? -k : k;
            }).slice(0, n))));
            for (let offset = 0; offset < 40; offset++) {
                const page = await pageAcrossShards({count: all.length, offset, limit: 6, order, read});
                assert.deepEqual(page, whole.slice(offset, offset + 6), `${orderBy} at ${offset}`);
            }
        }
    });

    test('what a search matches', () => {
        assert.deepEqual(parseSearch('20,000'), {transaction_id: null, amount: 20000, key: null});
        assert.equal(parseSearch(KEY).key, KEY);
        assert.equal(parseSearch('2gEAAdD8').transaction_id, '2gEAAdD8');
        assert.deepEqual(parseSearch(''), {transaction_id: null, amount: null, key: null});
    });
});
