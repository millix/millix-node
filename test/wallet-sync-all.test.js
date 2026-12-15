import {after, before, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import sqlite3 from 'sqlite3';
import config from '../core/config/config';
import mutex from '../core/mutex';
import wallet from '../core/wallet/wallet';
import peer from '../net/peer';
import network from '../net/network';
import database from '../database/database';
import Transaction from '../database/repositories/transaction';
import syncAll from '../api/9lhABqaSzAO3w0LR/index';
import {newKey} from './helper';

// a node that begins following a wallet late asks for every payment of it,
// spent or not (wallet_transaction_sync with all), and is sent them a page at a time

const TABLES = `CREATE TABLE transaction_output (transaction_id TEXT, output_position INT, address_key_identifier TEXT);
                CREATE TABLE transaction_input (transaction_id TEXT, output_transaction_id TEXT, output_position INT, address_key_identifier TEXT);`;

function openDatabase() {
    const db = new sqlite3.Database(':memory:');
    return new Promise((resolve, reject) => db.exec(`${TABLES} ATTACH DATABASE ':memory:' AS shard_zero;
        CREATE TABLE shard_zero.transaction_output (transaction_id TEXT, output_position INT, address_key_identifier TEXT);
        CREATE TABLE shard_zero.transaction_input (transaction_id TEXT, output_transaction_id TEXT, output_position INT, address_key_identifier TEXT);`,
        err => err ? reject(err) : resolve(db)));
}

const run = (db, sql, p = []) => new Promise((resolve, reject) => db.run(sql, p, err => err ? reject(err) : resolve()));

describe('a wallet\'s every payment, spent or not', () => {
    const owner = newKey(), stranger = newKey();
    const restore = [];
    let db, repository;

    function stub(object, name, value) {
        const original = object[name];
        object[name]   = value;
        restore.push(() => object[name] = original);
    }

    before(async() => {
        db         = await openDatabase();
        repository = new Transaction(db);
        // P1 paid the wallet and was spent by S1 before the asking node joined; P2 paid it and is unspent; Q paid someone else
        await run(db, 'INSERT INTO transaction_output VALUES (?, 0, ?)', ['P1', owner.address_base]);
        await run(db, 'INSERT INTO transaction_input VALUES (?, ?, 0, ?)', ['S1', 'P1', owner.address_base]);
        await run(db, 'INSERT INTO transaction_output VALUES (?, 0, ?)', ['S1', stranger.address_base]);
        await run(db, 'INSERT INTO shard_zero.transaction_output VALUES (?, 0, ?)', ['P2', owner.address_base]);
        await run(db, 'INSERT INTO transaction_output VALUES (?, 0, ?)', ['Q', stranger.address_base]);
    });
    after(() => {
        restore.reverse().forEach(fn => fn());
        db.close();
    });

    test('the ordinary catch-up leaves out the payment spent since; the one for all sends it', async() => {
        const ordinary = (await repository.getTransactionToSyncWallet(owner.address_base)).map(t => t.transaction_id).sort();
        assert.ok(!ordinary.includes('P1'));
        const all = (await repository.getTransactionToSyncWalletAll(owner.address_base, 0, 10)).map(t => t.transaction_id);
        assert.deepEqual(all, ['P1', 'P2', 'S1']);
    });

    test('a page at a time, one more than the page so the answer can say there is more', async() => {
        assert.deepEqual((await repository.getTransactionToSyncWalletAll(owner.address_base, 0, 2)).map(t => t.transaction_id), ['P1', 'P2', 'S1']);
        assert.deepEqual((await repository.getTransactionToSyncWalletAll(owner.address_base, 1, 2)).map(t => t.transaction_id), ['S1']);
    });

    test('a peer answers an ask for all a page at a time, and the asking node asks for the next page', async() => {
        const sent = [], asked = [], ws = {connectionID: 'c1'};
        stub(database, 'getRepository', () => repository);
        stub(network, 'getWebSocketByID', () => ws);
        stub(config, 'WALLET_TRANSACTION_SYNC_ALL_PAGE_SIZE', 2);
        stub(peer, 'walletTransactionSyncResponse', (list, socket, page) => sent.push({list, page}));
        stub(peer, 'walletTransactionSync', (akid, socket, all, page) => asked.push({akid, all, page}));
        stub(peer, 'transactionSyncRequest', () => Promise.resolve());
        wallet._onSyncWalletBalance({address_key_identifier: owner.address_base, all: true, page: 0}, ws);
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.deepEqual(sent[0].list, ['P1', 'P2']);
        assert.deepEqual(sent[0].page, {address_key_identifier: owner.address_base, all: true, page: 0, more: true});
        wallet._onSyncWalletBalanceResponse({transaction_id_list: sent[0].list, ...sent[0].page}, ws);
        assert.deepEqual(asked.at(-1), {akid: owner.address_base, all: true, page: 1});
        wallet._onSyncWalletBalanceResponse({transaction_id_list: ['S1'], address_key_identifier: owner.address_base, all: true, page: 1, more: false}, ws);
        assert.equal(asked.length, 1);
    });

    test('through the api every connected peer is asked; a call without a key identifier is refused', () => {
        const asked = [];
        Object.defineProperty(network, 'registeredClients', {configurable: true, get: () => [{}, {}]});
        restore.push(() => delete network.registeredClients);
        stub(peer, 'walletTransactionSync', (akid, socket, all, page) => asked.push({akid, all, page}));
        const res = {statusCode: 200, status(code) { res.statusCode = code; return res; }, send(body) { res.body = body; return res; }};
        syncAll.handler(null, {query: {p0: owner.address_base}}, res);
        assert.equal(res.body.peers_asked, 2);
        assert.deepEqual(asked, [{akid: owner.address_base, all: true, page: 0}, {akid: owner.address_base, all: true, page: 0}]);
        syncAll.handler(null, {query: {}}, res);
        assert.equal(res.statusCode, 400);
    });
});
