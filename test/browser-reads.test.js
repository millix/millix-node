import {after, before, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'fs';
import path from 'path';
import sqlite3 from 'sqlite3';
import _ from 'lodash';
import database from '../database/database';
import Transaction from '../database/repositories/transaction';
import outputPaid from '../api/vVim6LsH1WkJdjO0';
import attributeWindow from '../api/tOy0IYGOvwHQqZdb';
import transactionLink from '../api/5fwxqSDWGs0U1skC';
import nodeTransactionCount from '../api/nt9rTs7W0A9kD3Dz';
import walletSummary from '../api/nhWvzs0a86RgyysT';
import walletCounterparty from '../api/vRUcZSWAuwJWbqbk';
import paymentReceived from '../api/boGkUicY8ZncHAcr';
import walletTransactionPage from '../api/2gEAAdD8D2WlHp0t';
import transactionInput from '../api/I3EoELuQCmqwvp8C';
import addressBalance from '../api/zLsiAkocn90e3K6R';
import transactionExtended from '../api/IBHgAmydZbmTUAe8';
import transactionList from '../api/l4kaEhMnhjB5yseq';
import attributeSent from '../api/F7APEv5JfCY1siyz';
import {withSpendDetail} from '../core/wallet/ledger-read';
import config from '../core/config/config';

// the reads a client made of the node's sqlite files, asked of the node
// instead: a small ledger over two shards, each a real database made from
// the shard schema, with payments, sends with change and a fee, an own move,
// a spend across the shards, data attributes, invalid transactions and DAG
// links between the shards

const KEY    = '1WalletKeyAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER  = '1OtherKeyBBBBBBBBBBBBBBBBBBBBBBBB';
const THIRD  = '1ThirdKeyCCCCCCCCCCCCCCCCCCCCCCCC';
const PROXYA = '1ProxyAKeyDDDDDDDDDDDDDDDDDDDDDDD';
const PROXYB = '1ProxyBKeyEEEEEEEEEEEEEEEEEEEEEEE';
const NA     = 'NodeAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const NB     = 'NodeBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
const META   = 'Adl87cz8kC190Nqc';

const id      = name => `${name}`.padEnd(30, '0');
const address = key => `${key}0a0${key}`;
const [A1, A2, A3, A4, A5, B1, B2, B3, B4] = ['tA1', 'tA2', 'tA3', 'tA4', 'tA5', 'tB1', 'tB2', 'tB3', 'tB4'].map(id);

function openShard() {
    const sql  = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'initialize-millix-shard-sqlite3.sql'), 'utf8').replace(/PRAGMA[^;]*;/g, '');
    const db   = new sqlite3.Database(':memory:');
    const pool = {};
    ['run', 'get', 'all'].forEach(type => pool[type] = (query, parameters, callback) => db[type](query, parameters, (err, data) => callback(err, type === 'run' ? undefined : data)));
    return new Promise((resolve, reject) => db.exec(sql, err => err ? reject(err) : resolve({db, repository: new Transaction(pool)})));
}

const run = (db, sql, parameters) => new Promise((resolve, reject) => db.run(sql, parameters, err => err ? reject(err) : resolve()));

// a transaction: inputs [{key, from: [transaction, position]}], outputs [{key, amount, position, spent}]
async function add(db, transactionID, {date, create, origin, proxy = null, version = '0a30', stable = 1, status = 1, inputs = [], outputs = [], attribute = null, parents = []}) {
    await run(db, 'INSERT INTO `transaction` (transaction_id, shard_id, transaction_date, node_id_origin, node_id_proxy, version, payload_hash, stable_date, is_stable, status, create_date) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [transactionID, 'shard', date, origin, proxy, version, 'hash', stable ? date + 60 : null, stable, status, create]);
    for (const [i, input] of inputs.entries()) {
        await run(db, 'INSERT INTO transaction_input (transaction_id, shard_id, input_position, output_transaction_id, output_position, address, address_key_identifier, status, create_date) VALUES (?,?,?,?,?,?,?,?,?)',
            [transactionID, 'shard', i, input.from[0], input.from[1], address(input.key), input.key, status, create]);
    }
    for (const [i, output] of outputs.entries()) {
        await run(db, 'INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount, is_stable, stable_date, is_spent, status, create_date) VALUES (?,?,?,?,?,?,?,?,?,?,?)',
            [transactionID, 'shard', output.position ?? i, address(output.key), output.key, output.amount, stable, stable ? date + 60 : null, output.spent ? 1 : 0, status, create]);
    }
    if (attribute !== null) {
        await run(db, 'INSERT INTO transaction_output_attribute (transaction_id, attribute_type_id, shard_id, value) VALUES (?,?,?,?)', [transactionID, META, 'shard', attribute]);
    }
    for (const parent of parents) {
        await run(db, 'INSERT INTO transaction_parent (transaction_id_child, transaction_id_parent, shard_id) VALUES (?,?,?)', [transactionID, parent, 'shard']);
    }
    // a signer bound to no key: get_transaction_extended asks no address table for it
    await run(db, 'INSERT INTO transaction_signature (transaction_id, shard_id, address_base, signature, status) VALUES (?,?,?,?,?)', [transactionID, 'shard', KEY, 'signature', 3]);
}

const NOTICE_HOSTS = JSON.stringify({notice: JSON.stringify({v: 1, plugin: 'tangled:hosts'})});
const FILES        = JSON.stringify({file_list: [{hash: 'h', type: 'tangled_message'}]});
const ABOUT        = JSON.stringify({about: 'x'});
const NOTICE_PLAIN = JSON.stringify({notice: 'y'});

const shards = [];

// the ledger here is SQLite files, so the reads are SQLite's statements on any
// engine the run is set to (their MySQL statements are proven on both engines
// by test/engines/wallet-reads.test.js)
const runEngine = config.DATABASE_ENGINE;

before(async() => {
    config.DATABASE_ENGINE = 'sqlite';
    shards.push(await openShard(), await openShard());
    const [a, b] = shards.map(s => s.db);
    // the first shard: a payment to the wallet, a send with change and a fee, an own move, an invalid payment
    await add(a, A1, {date: 1000, create: 5000, origin: NA, proxy: NB, inputs: [{key: OTHER, from: [id('ext0'), 0]}],
        outputs: [{key: KEY, amount: 100, spent: true}, {key: OTHER, amount: 50}, {key: PROXYB, amount: 10, position: -1}], attribute: NOTICE_HOSTS});
    await add(a, A2, {date: 1100, create: 5100, origin: NA, inputs: [{key: KEY, from: [A1, 0]}],
        outputs: [{key: OTHER, amount: 60}, {key: KEY, amount: 30, spent: true}, {key: PROXYA, amount: 10, position: -1}], attribute: FILES, parents: [A1]});
    await add(a, A3, {date: 1200, create: 5200, origin: NB, proxy: NA, version: '0a20', stable: 0, inputs: [{key: KEY, from: [A2, 1]}],
        outputs: [{key: KEY, amount: 25, spent: true}, {key: PROXYA, amount: 5, position: -1}], parents: [A2, B1]});
    await add(a, A4, {date: 1300, create: 5300, origin: NA, status: 3, inputs: [{key: OTHER, from: [id('ext1'), 0]}],
        outputs: [{key: KEY, amount: 999}], attribute: NOTICE_HOSTS});
    // the other shard: a payment to many, a send spending an output of each shard, an invalid double spend, a child
    await add(b, B1, {date: 1050, create: 5050, origin: NB, proxy: NA, inputs: [{key: THIRD, from: [id('ext2'), 0]}],
        outputs: [{key: KEY, amount: 200, spent: true}, {key: OTHER, amount: 200}, {key: PROXYA, amount: 10, position: -1}], attribute: ABOUT});
    await add(b, B2, {date: 1150, create: 5150, origin: NA, proxy: NB, inputs: [{key: KEY, from: [B1, 0]}, {key: KEY, from: [A3, 0]}],
        outputs: [{key: THIRD, amount: 150}, {key: OTHER, amount: 50}, {key: KEY, amount: 5}, {key: PROXYB, amount: 20, position: -1}], attribute: NOTICE_PLAIN, parents: [A3]});
    await add(b, B3, {date: 1160, create: 5160, origin: NB, status: 3, inputs: [{key: OTHER, from: [A1, 0]}], outputs: [{key: OTHER, amount: 100}]});
    await add(b, B4, {date: 1400, create: 5400, origin: NB, stable: 0, inputs: [{key: THIRD, from: [id('ext3'), 0]}], outputs: [{key: THIRD, amount: 1}], parents: [B2]});

    database.__saved = {applyShards: database.applyShards, getRepository: database.getRepository, firstShards: database.firstShards};
    // as database.applyShards: every shard's answer in one list, sorted by a
    // single column and cut to the limit when asked
    database.applyShards   = (func, orderBy, limit) => Promise.all(shards.map((s, i) => func(`shard${i}`).catch(() => []))).then(lists => {
        let data = [].concat(...lists);
        const order = orderBy && /^(?<column>\w+) (?<order>asc|desc)$/.exec(orderBy.trim().split(' ').length === 1 ? `${orderBy} asc` : orderBy);
        data = order ? _.orderBy(data, order.groups.column, order.groups.order) : data;
        return limit === undefined ? data : data.slice(0, limit);
    });
    const normalization    = {getType: typeID => (typeID === META ? 'transaction_output_metadata' : typeID)};
    database.getRepository = (name, shardID) => name === 'transaction' ? shards[Number(String(shardID).slice(5))]?.repository : name === 'normalization' ? normalization : undefined;
    database.firstShards   = async func => {
        for (let i = 0; i < shards.length; i++) {
            const data = await func(`shard${i}`).catch(() => undefined);
            if (data) {
                return data;
            }
        }
    };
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

const ids = rows => rows.map(r => r.transaction_id);

describe('list_transaction_output_paid (N1)', () => {
    test('every valid output paid to the key, with its sender and its data as stored', async() => {
        const {body} = await ask(outputPaid, {p0: KEY, p7: 100});
        assert.equal(body.transaction_output_count, 5);
        assert.deepEqual(ids(body.transaction_output_list), [A1, B1, A2, B2, A3]);
        const first = body.transaction_output_list[0];
        assert.equal(first.address_key_identifier_sender, OTHER);
        assert.equal(first.address_sender, address(OTHER));
        assert.equal(first.attribute_value, NOTICE_HOSTS);
        assert.equal(first.amount, 100);
        assert.equal(first.transaction_create_date, 5000);
        assert.equal(body.transaction_output_list.find(r => r.transaction_id === A3).attribute_value, null);
    });

    test('the data containing a text, an address, a date, newest first', async() => {
        assert.deepEqual(ids((await ask(outputPaid, {p0: KEY, p4: '"notice"'})).body.transaction_output_list), [A1, B2]);
        assert.deepEqual(ids((await ask(outputPaid, {p0: KEY, p4: 'tangled:hosts'})).body.transaction_output_list), [A1]);
        assert.equal((await ask(outputPaid, {p0: KEY, p1: address(KEY)})).body.transaction_output_count, 5);
        assert.equal((await ask(outputPaid, {p0: KEY, p1: address(OTHER)})).body.transaction_output_count, 0);
        assert.deepEqual(ids((await ask(outputPaid, {p0: KEY, p2: 1100})).body.transaction_output_list), [A2, B2, A3]);
        assert.deepEqual(ids((await ask(outputPaid, {p0: KEY, p3: 5150, p8: 'create_date desc'})).body.transaction_output_list), [A3, B2]);
        assert.deepEqual(ids((await ask(outputPaid, {p0: KEY, p8: 'transaction_date desc', p6: 1, p7: 2})).body.transaction_output_list), [B2, A2]);
    });

    test('the fee output kept unless asked to leave it out', async() => {
        assert.equal((await ask(outputPaid, {p0: PROXYB})).body.transaction_output_count, 2);
        assert.equal((await ask(outputPaid, {p0: PROXYB, p5: '0'})).body.transaction_output_count, 0);
    });

    test('refuses a missing key, a bad date and a bad order', async() => {
        assert.equal((await ask(outputPaid, {})).code, 400);
        assert.equal((await ask(outputPaid, {p0: KEY, p2: 'x'})).code, 400);
        assert.equal((await ask(outputPaid, {p0: KEY, p8: 'rowid'})).code, 400);
    });
});

describe('list_transaction_output_attribute_window (N2)', () => {
    test('every shard\'s rows containing a text, with each shard\'s newest cursor', async() => {
        const {body} = await ask(attributeWindow, {p0: '"notice"'});
        assert.deepEqual(body.shard_list, [{shard_id: 'shard0', cursor_max: 3}, {shard_id: 'shard1', cursor_max: 2}]);
        assert.deepEqual(body.transaction_output_attribute_list.map(r => [r.cursor_shard_id, r.cursor, r.transaction_id]),
            [['shard0', 1, A1], ['shard0', 3, A4], ['shard1', 2, B2]]);
        const row = body.transaction_output_attribute_list[0];
        assert.equal(row.attribute_value, NOTICE_HOSTS);
        assert.equal(row.transaction_date, 1000);
        assert.equal(row.address_key_identifier_sender, OTHER);
        assert.equal(row.address_sender, address(OTHER));
    });

    test('a window between two cursors, newest first, a limit, one shard', async() => {
        const window = await ask(attributeWindow, {p1: 'shard0', p2: 1, p3: 3});
        assert.deepEqual(window.body.transaction_output_attribute_list.map(r => r.cursor), [2, 3]);
        assert.deepEqual(window.body.shard_list, [{shard_id: 'shard0', cursor_max: 3}]);
        const newest = await ask(attributeWindow, {p4: 'desc', p5: 1});
        assert.deepEqual(newest.body.transaction_output_attribute_list.map(r => [r.cursor_shard_id, r.transaction_id]), [['shard0', A4], ['shard1', B2]]);
        assert.equal((await ask(attributeWindow, {p2: 3})).body.transaction_output_attribute_list.length, 0);
    });

    test('refuses a bad cursor, order or limit', async() => {
        assert.equal((await ask(attributeWindow, {p2: -1})).code, 400);
        assert.equal((await ask(attributeWindow, {p4: 'up'})).code, 400);
        assert.equal((await ask(attributeWindow, {p5: 10001})).code, 400);
    });
});

describe('get_transaction_link (N3)', () => {
    test('parents and children two steps each way, across the shards', async() => {
        const {body} = await ask(transactionLink, {p0: A3});
        assert.equal(body.transaction_id, A3);
        assert.deepEqual(body.transaction_level_list, [
            [{transaction_id: A1, is_stable: 1, transaction_link_list: []}],
            [{transaction_id: A2, is_stable: 1, transaction_link_list: [A1]}, {transaction_id: B1, is_stable: 1, transaction_link_list: []}],
            [{transaction_id: A3, is_stable: 0, transaction_link_list: [A2, B1]}],
            [{transaction_id: B2, is_stable: 1, transaction_link_list: [A3]}],
            [{transaction_id: B4, is_stable: 0, transaction_link_list: [B2]}]
        ]);
    });

    test('a transaction the node does not hold', async() => {
        const {body} = await ask(transactionLink, {p0: id('nothere')});
        assert.deepEqual(body.transaction_level_list, [[], [], [{transaction_id: id('nothere'), is_stable: null, transaction_link_list: []}], [], []]);
        assert.equal((await ask(transactionLink, {p0: 'x'})).code, 400);
    });
});

describe('list_node_transaction_count (N4)', () => {
    test('what each node made and proxied, its last date and its fee address, and the total', async() => {
        const {body} = await ask(nodeTransactionCount, {p0: 1000});
        assert.equal(body.transaction_count, 8);
        const node = Object.fromEntries(body.node_list.map(n => [n.node_id, n]));
        assert.deepEqual(node[NA], {node_id: NA, transaction_made_count: 4, transaction_proxied_count: 2, transaction_date_last: 1300, proxy_fee_address: address(PROXYA)});
        assert.deepEqual(node[NB], {node_id: NB, transaction_made_count: 4, transaction_proxied_count: 2, transaction_date_last: 1400, proxy_fee_address: address(PROXYB)});
    });

    test('a range with an end', async() => {
        const {body} = await ask(nodeTransactionCount, {p0: 1000, p1: 1150});
        assert.equal(body.transaction_count, 4);
        const node = Object.fromEntries(body.node_list.map(n => [n.node_id, n]));
        assert.equal(node[NA].transaction_made_count, 3);
        assert.equal(node[NA].transaction_proxied_count, 1);
        assert.equal(node[NB].transaction_proxied_count, 2);
        assert.equal((await ask(nodeTransactionCount, {})).code, 400);
    });
});

describe('get_wallet_summary (N5)', () => {
    test('counts and sums each transaction taken whole, invalid ones left out', async() => {
        const {body} = await ask(walletSummary, {p0: KEY});
        assert.deepEqual(body, {
            transaction_count         : 5,
            transaction_own_count     : 1,
            transaction_date_last     : 1200,
            amount_received           : 300,
            transaction_received_count: 2,
            amount_paid               : 260,
            transaction_paid_count    : 2,
            amount_fee                : 35,
            transaction_output_count  : 5,
            amount_output             : 360,
            transaction_input_count   : 3
        });
        assert.equal((await ask(walletSummary, {})).code, 400);
    });
});

describe('list_payment_received (rows 33, 51)', () => {
    test('payments by others, own moves and invalid ones left out, each with its sender', async() => {
        const {body} = await ask(paymentReceived, {p0: KEY, p3: 1});
        assert.deepEqual(body.transaction_output_list.map(r => [r.transaction_id, r.amount, r.address_key_identifier_sender, r.sender_count, r.is_stable]),
            [[B1, 200, THIRD, 1, 1], [A1, 100, OTHER, 1, 1]]);
        assert.equal(body.transaction_output_count, 2);
        assert.equal(body.amount_total, 300);
        assert.equal(body.transaction_date_first, 1000);
        assert.equal(body.cursor_next, null);
    });

    test('a page at a time by the cursor; no totals unless asked', async() => {
        const first = await ask(paymentReceived, {p0: KEY, p2: 1});
        assert.deepEqual(ids(first.body.transaction_output_list), [B1]);
        assert.equal(first.body.cursor_next, 5050);
        assert.equal(first.body.transaction_output_count, undefined);
        const second = await ask(paymentReceived, {p0: KEY, p1: first.body.cursor_next, p2: 1});
        assert.deepEqual(ids(second.body.transaction_output_list), [A1]);
        const third = await ask(paymentReceived, {p0: KEY, p1: second.body.cursor_next, p2: 1});
        assert.deepEqual(third.body, {transaction_output_list: [], cursor_next: null});
        assert.equal((await ask(paymentReceived, {p0: KEY, p2: 1001})).code, 400);
    });
});

describe('list_wallet_transaction_page with_amount (p6)', () => {
    test('what each transaction paid to and spent from the wallet, a spend across shards counted', async() => {
        const {body} = await ask(walletTransactionPage, {p0: KEY, p2: 100, p6: '1'});
        const row = Object.fromEntries(body.transaction_list.map(r => [r.transaction_id, [r.amount_received, r.amount_spent, r.is_stable]]));
        assert.deepEqual(row, {
            [A1]: [100, 0, 1],
            [A2]: [30, 100, 1],
            [A3]: [25, 30, 0],
            [B1]: [200, 0, 1],
            [B2]: [5, 225, 1]
        });
    });

    test('the answer is as before without it', async() => {
        const {body} = await ask(walletTransactionPage, {p0: KEY, p2: 100});
        assert.equal(body.transaction_count, 5);
        assert.ok(body.transaction_list.every(r => !('amount_received' in r) && !('amount_spent' in r) && !('is_stable' in r)));
    });
});

describe('list_transaction_input with_output_amount (p12)', () => {
    test('each input with the amount of the output it spends, from either shard', async() => {
        const {body} = await ask(transactionInput, {p0: B2, p12: '1'});
        assert.deepEqual(body.map(i => [i.input_position, i.output_amount]).sort(), [[0, 200], [1, 25]]);
        const held = await ask(transactionInput, {p0: A1, p12: '1'});
        assert.equal(held.body[0].output_amount, null);
        const before = await ask(transactionInput, {p0: B2});
        assert.ok(before.body.every(i => !('output_amount' in i)));
    });
});

describe('get_address_balance by key identifier (p1)', () => {
    test('the balance of every address of a key', async() => {
        assert.deepEqual((await ask(addressBalance, {p1: KEY})).body, {stable: 5, unstable: 0});
        assert.deepEqual((await ask(addressBalance, {p0: address(KEY)})).body, {stable: 5, unstable: 0});
        assert.deepEqual((await ask(addressBalance, {p1: OTHER})).body, {stable: 360, unstable: 0});
        assert.equal((await ask(addressBalance, {})).code, 400);
    });
});

describe('get_transaction_extended without a shard id, with_amount (p2)', () => {
    test('each input\'s amount and each output\'s valid spender', async() => {
        const transaction = await withSpendDetail(database, {
            transaction_id         : A1,
            transaction_input_list : [{output_transaction_id: id('ext0'), output_position: 0}],
            transaction_output_list: [{output_position: -1}, {output_position: 0}, {output_position: 1}]
        });
        // A1's first output is spent by A2 and by B3, an invalid double spend: A2 is named
        assert.deepEqual(transaction.transaction_output_list.map(o => o.spent_transaction_id), [null, A2, null]);
        assert.equal(transaction.transaction_input_list[0].amount, null);
    });

    test('found in whichever shard holds it, the extras only when asked', async() => {
        const {body} = await ask(transactionExtended, {p0: B2, p2: '1'});
        assert.equal(body.transaction_id, B2);
        assert.deepEqual(body.transaction_input_list.map(i => i.amount), [200, 25]);
        assert.deepEqual(body.transaction_output_list.map(o => [o.output_position, o.spent_transaction_id]), [[-1, null], [0, null], [1, null], [2, null]]);
        const spent = await ask(transactionExtended, {p0: A3, p2: '1'});
        assert.deepEqual(spent.body.transaction_output_list.map(o => [o.output_position, o.spent_transaction_id]), [[-1, null], [0, B2]]);
        const plain = await ask(transactionExtended, {p0: A3});
        assert.ok(plain.body.transaction_input_list.every(i => !('amount' in i)));
        assert.ok(plain.body.transaction_output_list.every(o => !('spent_transaction_id' in o)));
        assert.equal((await ask(transactionExtended, {})).code, 400);
    });
});

describe('list_transaction filters (p12-p16)', () => {
    test('by version, by proxy, by a node that made or proxied it', async() => {
        assert.deepEqual(ids((await ask(transactionList, {p12: '0a20'})).body), [A3]);
        assert.deepEqual(ids((await ask(transactionList, {p13: NB})).body).sort(), [A1, B2]);
        assert.deepEqual(ids((await ask(transactionList, {p14: NA})).body).sort(), [A1, A2, A3, A4, B1, B2]);
        assert.deepEqual(ids((await ask(transactionList, {p14: NA, p0: 1100, p8: 1})).body).sort(), [A2, A3, B2]);
    });

    test('the count alone, over every shard', async() => {
        assert.deepEqual((await ask(transactionList, {p14: NA, p15: '1'})).body, {transaction_count: 6});
        assert.deepEqual((await ask(transactionList, {p6: 5100, p12: '0a30', p15: '1'})).body, {transaction_count: 5});
    });

    test('each row with its parents, output count and output amount', async() => {
        const {body} = await ask(transactionList, {p16: '1', p9: 'create_date desc', p10: 3});
        assert.deepEqual(ids(body), [B4, A4, A3]);
        const a3 = body.find(r => r.transaction_id === A3);
        assert.deepEqual([a3.transaction_parent_id_list, a3.output_count, a3.output_amount], [[A2, B1], 1, 25]);
        assert.equal(a3.transaction_date, 1200);
    });

    test('the answer is as before without them', async() => {
        const {body} = await ask(transactionList, {p9: 'create_date desc', p10: 2});
        assert.deepEqual(ids(body), [B4, A4]);
        assert.ok(body.every(r => !('transaction_parent_id_list' in r) && typeof r.transaction_date === 'number'));
        assert.equal((await ask(transactionList, {p14: 'x'})).code, 400);
        assert.equal((await ask(transactionList, {p12: '0a30', p9: 'create_date; drop'})).code, 400);
    });
});

describe('list_transaction_output_attribute_sent raw (p16-p18)', () => {
    test('what the key sent with data, as stored, with every recipient and its amount', async() => {
        const {body} = await ask(attributeSent, {p10: KEY, p16: '1'});
        assert.deepEqual(ids(body), [B2, A2]);
        assert.equal(body[0].attribute_value, NOTICE_PLAIN);
        assert.deepEqual(body[0].recipient_list.map(r => [r.address_key_identifier, r.amount]), [[THIRD, 150], [OTHER, 50]]);
        assert.deepEqual(body[1].recipient_list.map(r => [r.address, r.amount]), [[address(OTHER), 60]]);
        assert.equal(body[1].attribute_value, FILES);
    });

    test('only those paying a counterparty, ids only, a version', async() => {
        assert.deepEqual(ids((await ask(attributeSent, {p10: KEY, p16: '1', p17: THIRD})).body), [B2]);
        assert.deepEqual(ids((await ask(attributeSent, {p10: KEY, p16: '1', p17: OTHER, p13: 'transaction_date asc'})).body), [A2, B2]);
        assert.deepEqual(ids((await ask(attributeSent, {p10: OTHER, p16: '1', p17: KEY})).body), [A1]);
        const idsOnly = await ask(attributeSent, {p10: KEY, p16: '1', p18: '1'});
        assert.deepEqual(Object.keys(idsOnly.body[0]).sort(), ['shard_id', 'transaction_create_date', 'transaction_date', 'transaction_id', 'version']);
        assert.deepEqual(ids((await ask(attributeSent, {p10: KEY, p16: '1', p6: 5120})).body), [B2]);
        assert.equal((await ask(attributeSent, {p16: '1'})).code, 400);
    });
});

describe('list_wallet_counterparty (N6)', () => {
    test('everyone the wallet dealt with, paid alone, paid by, or many at once', async() => {
        const {body} = await ask(walletCounterparty, {p0: KEY});
        const by = Object.fromEntries(body.counterparty_list.map(c => [c.address_key_identifier, c]));
        assert.deepEqual(by[OTHER], {address_key_identifier: OTHER, transaction_paid_count: 1, transaction_paid_by_count: 1, transaction_broadcast_count: 1, transaction_date_last: 1150});
        assert.deepEqual(by[THIRD], {address_key_identifier: THIRD, transaction_paid_count: 0, transaction_paid_by_count: 0, transaction_broadcast_count: 2, transaction_date_last: 1150});
        assert.equal(body.counterparty_list.length, 2);

        // from the cursor on: only what arrived since
        const [a] = shards.map(s => s.db);
        await add(a, A5, {date: 1500, create: 5500, origin: NA, inputs: [{key: THIRD, from: [id('ext4'), 0]}], outputs: [{key: KEY, amount: 7}]});
        const next = await ask(walletCounterparty, {p0: KEY, p1: body.cursor});
        assert.deepEqual(next.body.counterparty_list, [{address_key_identifier: THIRD, transaction_paid_count: 0, transaction_paid_by_count: 1, transaction_broadcast_count: 0, transaction_date_last: 1500}]);
        const again = await ask(walletCounterparty, {p0: KEY, p1: next.body.cursor});
        assert.deepEqual(again.body.counterparty_list, []);
        assert.equal((await ask(walletCounterparty, {p0: KEY, p1: '{"shard0": 1}'})).code, 400);
    });
});
