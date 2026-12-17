import {test} from 'node:test';
import {once} from 'node:events';
import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import config, {SHARD_ZERO_NAME} from '../core/config/config';
import eventBus from '../core/event-bus';
import task from '../core/task';
import wallet from '../core/wallet/wallet';
import walletSync, {WalletSync} from '../core/wallet/wallet-sync';
import WalletSyncQueue, {WalletSyncCancellation} from '../core/wallet/wallet-sync-queue';
import database from '../database/database';
import {describeOperation} from '../database/pool/sqlite-operation';
import SqliteStore from '../database/queue-sqlite';
import Transaction from '../database/repositories/transaction';

const walletKey = 'wallet-key';
const externalKey = 'external-key';

function callbackResult(callback) {
    return new Promise((resolve, reject) => callback((error, result) => error ? reject(error) : resolve(result)));
}

function deferred() {
    let resolve;
    const promise = new Promise(done => resolve = done);
    return {promise, resolve};
}

async function openShard(t, shardID, size) {
    const db = new sqlite3.Database(':memory:');
    t.after(() => callbackResult(callback => db.close(callback)));
    const schema = await readFile(path.join(__dirname, '../scripts/initialize-millix-shard-sqlite3.sql'), 'utf8');
    await callbackResult(callback => db.exec(schema, callback));
    await callbackResult(callback => db.run(`
        WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM numbers WHERE i < ?)
        INSERT INTO \`transaction\` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, status)
        SELECT printf('tx%05d',i), ?, i, 'origin', 'payload', CASE WHEN i % 23 = 0 THEN 3 ELSE 1 END FROM numbers`,
    [size, shardID], callback));
    await callbackResult(callback => db.run(`
        WITH RECURSIVE numbers(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM numbers WHERE i < ?)
        INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier,
                                        amount, is_stable, is_spent, is_double_spend, create_date)
        SELECT printf('tx%05d',i), ?, 0, 'address', CASE i % 4 WHEN 0 THEN ? WHEN 1 THEN ? ELSE 'other' END,
               1, i % 11 != 0, i % 13 = 0, i % 17 = 0, CASE WHEN i <= 10500 THEN 100 ELSE 101 END FROM numbers`,
    [size, shardID, externalKey, walletKey], callback));
    return new Transaction(db);
}

async function setup(t, force = false, size = 850, sync = new WalletSync()) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'millix-spend-'));
    const previous = {
        shards: database.shards,
        key: wallet.defaultKeyIdentifier,
        force: config.FORCE_QUEUE_UPDATE,
        external: config.EXTERNAL_WALLET_KEY_IDENTIFIER,
        folder: config.DATABASE_CONNECTION.FOLDER
    };
    t.after(async () => {
        await sync.close();
        database.shards = previous.shards;
        wallet.defaultKeyIdentifier = previous.key;
        config.FORCE_QUEUE_UPDATE = previous.force;
        config.EXTERNAL_WALLET_KEY_IDENTIFIER = previous.external;
        config.DATABASE_CONNECTION.FOLDER = previous.folder;
        await rm(directory, {recursive: true, force: true});
    });
    const main = await openShard(t, SHARD_ZERO_NAME, size);
    const second = await openShard(t, 'second', 850);
    database.shards = {[SHARD_ZERO_NAME]: {getRepository: () => main}, second: {getRepository: () => second}};
    config.DATABASE_CONNECTION.FOLDER = directory;
    config.FORCE_QUEUE_UPDATE = force;
    config.EXTERNAL_WALLET_KEY_IDENTIFIER = [externalKey];
    wallet.defaultKeyIdentifier = walletKey;
    return {sync, main, second};
}

async function taskIDs(queue) {
    await queue._store.ready;
    const rows = await callbackResult(callback => queue._store.getAll(callback));
    return rows.map(row => row.id).sort();
}

async function expectedOutputs(repository, walletOnly, walletQueue) {
    const rows = await callbackResult(callback => repository.database.all(`
        SELECT o.transaction_id, o.shard_id, o.output_position
        FROM transaction_output o JOIN \`transaction\` t USING (transaction_id)
        WHERE o.is_spent = 0 AND o.is_double_spend = 0 AND t.status != 3 AND ${walletOnly
        ? 'o.address_key_identifier = ? AND o.is_stable = 1' : `o.address_key_identifier ${walletQueue ? 'IN' : 'NOT IN'} (?, ?)`}`,
    walletOnly ? [walletKey] : [walletKey, externalKey], callback));
    return rows.map(row => `${row.transaction_id}_${row.shard_id}_${row.output_position}`);
}

test('SQLite walks the wallet cursor index without sorting or skipping fully spent pages', async t => {
    const main = await openShard(t, SHARD_ZERO_NAME, 200);
    await callbackResult(callback => main.database.run('UPDATE transaction_output SET is_spent = 1 WHERE rowid <= 40', callback));
    const end = await main.getSpendQueueEnd('wallet', walletKey);
    const read = t.mock.method(main, '_readSpendQueueRows');
    const page = await main.getWalletSpendQueuePage(walletKey, null, end, 10);
    assert.equal(page.length, 10);
    assert.ok(page.every(row => !row.eligible));
    const next = await main.getWalletSpendQueuePage(walletKey, page.at(-1), end, 10);
    assert.equal(next[0].cursor, 41);
    assert.equal(next[0].eligible, 1);
    for (const {arguments: [sql, parameters]} of read.mock.calls) {
        assert.equal(describeOperation({type: 'all', data: {sql}}).maintenance, 'spendQueuePage');
        const plan = await callbackResult(callback => main.database.all('EXPLAIN QUERY PLAN ' + sql, parameters, callback));
        assert.ok(plan.some(row => /SEARCH o USING INDEX idx_transaction_output_address_key_identifier_create_date/.test(row.detail)));
        assert.ok(!plan.some(row => /TEMP B-TREE/.test(row.detail)));
    }
});

test('seeds the wallet backlog offline in bounded pages without retaining tickets', async t => {
    const {sync, main, second} = await setup(t, false, 12000);
    const session = await sync.initialize();
    const pageSize = config.DATABASE_ENGINE === 'sqlite' ? 32 : 200;
    const read = main.getWalletSpendQueuePage.bind(main);
    let pages = 0;
    t.mock.method(main, 'getWalletSpendQueuePage', async (...args) => {
        const page = await read(...args);
        assert.equal(args[3], pageSize);
        assert.ok(page.length <= pageSize);
        pages++;
        return page;
    });
    const write = session.walletQueue.enqueueBatch.bind(session.walletQueue);
    t.mock.method(session.walletQueue, 'enqueueBatch', async items => {
        assert.ok(items.length <= pageSize);
        return write(items);
    });
    sync.startSpendQueueBackfill(session);
    await session.backfill;
    const expected = [...await expectedOutputs(main, true), ...await expectedOutputs(second, true)].sort();
    assert.deepEqual(await taskIDs(session.walletQueue), expected);
    assert.equal(session.walletQueue.length, expected.length);
    assert.ok(pages > 10);
    assert.deepEqual(Object.keys(session.walletQueue._tickets), []);
    assert.deepEqual(Object.keys(session.walletQueue._queuedTime), []);
    assert.deepEqual(Object.keys(sync.pendingTransactions), []);
    assert.deepEqual(await taskIDs(session.spendQueue), []);
});

test('force rebuild routes outputs and persists unique missing-input jobs', async t => {
    const {sync, main, second} = await setup(t, true);
    for (const [repository, shardID] of [[main, SHARD_ZERO_NAME], [second, 'second']]) {
        await callbackResult(callback => repository.database.run(`
            INSERT INTO transaction_input (transaction_id, shard_id, input_position, output_transaction_id)
            VALUES ('tx00001', ?, 0, 'missing'), ('tx00001', ?, 1, 'tx00001'),
                   ('tx00001', ?, 2, 'unresolved'), ('tx00001', ?, 3, NULL)`,
        Array(4).fill(shardID), callback));
    }
    const session = await sync.initialize();
    await session.unresolvedQueue.enqueue({id: 'transaction_unresolved', data: {transaction_sync_rejected: true}});
    sync.startSpendQueueBackfill(session);
    await session.backfill;
    assert.deepEqual(await taskIDs(session.walletQueue), [...await expectedOutputs(main, false, true), ...await expectedOutputs(second, false, true)].sort());
    assert.deepEqual(await taskIDs(session.spendQueue), [...await expectedOutputs(main, false, false), ...await expectedOutputs(second, false, false)].sort());
    assert.deepEqual(await taskIDs(session.transactionQueue), ['missing']);
    assert.equal(await sync.hasPendingTransaction('missing'), true);
    assert.equal(await sync.hasPendingTransaction('unresolved'), false);
    assert.deepEqual(Object.keys(sync.pendingTransactions), []);
});

test('consensus is scheduled and live events work while the first backfill query is held', async t => {
    const {main} = await setup(t, false, 850, walletSync);
    const enter = deferred();
    const release = deferred();
    t.after(() => release.resolve());
    const read = main.getWalletSpendQueuePage.bind(main);
    t.mock.method(main, 'getWalletSpendQueuePage', async (...args) => {
        enter.resolve();
        await release.promise;
        return read(...args);
    });
    let liveEvents = 0;
    t.mock.method(wallet, '_onNewTransaction', () => liveEvents++);
    const schedule = t.mock.method(task, 'scheduleTask', () => {});
    t.after(() => wallet.stop());
    await wallet.initialize(true);
    await enter.promise;
    assert.ok(schedule.mock.calls.some(call => call.arguments[0] === 'wallet_transaction_consensus_do_transaction_validation'));
    eventBus.emit('transaction_new', {});
    assert.equal(liveEvents, 1);
    release.resolve();
    await walletSync.session.backfill;
});

test('backfill retries SQLite contention and preserves live and locked jobs', async t => {
    const {sync, main} = await setup(t);
    const session = await sync.initialize();
    const id = `tx00001_${SHARD_ZERO_NAME}_0`;
    const store = session.walletQueue._store;
    await session.walletQueue.enqueue({transaction_output_id: id, priority: 4});
    const lock = await callbackResult(callback => store.takeFirstN(1, callback));
    const read = main.getWalletSpendQueuePage.bind(main);
    let reads = 0;
    t.mock.method(main, 'getWalletSpendQueuePage', async (...args) => {
        if (++reads === 1) throw new Error('SQLITE_LOCKED: database table is locked');
        return read(...args);
    });
    const original = store.putTasksIfAbsent.bind(store);
    let attempts = 0;
    t.mock.method(store, 'putTasksIfAbsent', (jobs, callback) => {
        if (++attempts === 1) return callback(Object.assign(new Error('busy fixture'), {code: 'SQLITE_BUSY'}));
        return original(jobs, callback);
    });
    const otherID = 'live_other_0';
    sync.startSpendQueueBackfill(session);
    await session.walletQueue.enqueue({transaction_output_id: otherID});
    await session.backfill;
    const locked = await callbackResult(callback => store.getLock(lock, callback));
    assert.equal(locked[id].priority, 4);
    assert.deepEqual(await callbackResult(callback => store.getLock('', callback)), {});
    const ids = await taskIDs(session.walletQueue);
    assert.equal(ids.filter(value => value === id).length, 1);
    assert.ok(ids.includes(otherID));
    assert.ok(reads > 1);
    assert.ok(attempts > 1);
});

test('closing waits for the current page and a new session can skip seeding with no key', async t => {
    const {sync, main} = await setup(t);
    const old = await sync.initialize();
    const enter = deferred();
    const release = deferred();
    t.after(() => release.resolve());
    t.mock.method(main, 'getWalletSpendQueuePage', async () => {
        enter.resolve();
        await release.promise;
        return [{eligible: 1, transaction_id: 'stale', output_position: 0, shard_id: SHARD_ZERO_NAME}];
    });
    sync.startSpendQueueBackfill(old);
    await enter.promise;
    const close = sync.close();
    const reopened = sync.initialize();
    assert.equal(sync.session, null);
    release.resolve();
    await close;
    const next = await reopened;
    assert.notEqual(next, old);
    wallet.defaultKeyIdentifier = undefined;
    sync.startSpendQueueBackfill(next);
    assert.equal(next.backfill, undefined);
    assert.deepEqual(await taskIDs(next.walletQueue), []);
});

test('a bulk insert wakes the consumer and preserves queue length during an active batch', {timeout: 3000}, async t => {
    const signal = new WalletSyncCancellation();
    const entered = deferred();
    const release = deferred();
    const processed = [];
    const queue = new WalletSyncQueue((jobs, done) => {
        processed.push(...jobs.map(job => job.id));
        if (processed.length === 2) {
            entered.resolve();
            release.promise.then(() => done());
        }
        else {
            done();
        }
    }, {
        store: new SqliteStore(),
        batchSize: 2,
        priority: (job, callback) => callback(null, job.priority || 0)
    }, signal);
    t.after(() => {
        release.resolve();
        signal.abort();
        return callbackResult(callback => queue.destroy(callback));
    });

    await queue.enqueueBatch([{id: 'first'}, {id: 'second'}]);
    await entered.promise;
    await Promise.all([queue.enqueue({id: 'live'}), queue.enqueueBatch([{id: 'first'}, {id: 'third'}])]);
    const drained = once(queue, 'drain');
    release.resolve();
    await drained;
    assert.deepEqual(processed, ['first', 'second', 'live', 'third']);
    assert.equal(queue.length, 0);
    assert.deepEqual(await taskIDs(queue), []);
});

test('spend queue cancellation releases pending timers and their listeners', {timeout: 1000}, async () => {
    const signal = new WalletSyncCancellation();
    await signal.wait(1);
    assert.equal(signal.listenerCount('abort'), 0);

    const waiting = [signal.wait(60000), signal.wait(60000)];
    assert.equal(signal.listenerCount('abort'), 2);
    signal.abort();
    await Promise.all(waiting);
    await signal.wait(60000);
    assert.equal(signal.aborted, true);
    assert.equal(signal.listenerCount('abort'), 0);
});

test('a wallet cursor excludes rows appended after its upper bound', async t => {
    const {main} = await setup(t);
    const end = await main.getSpendQueueEnd('wallet', walletKey);
    await callbackResult(callback => main.database.run(`
        INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier,
                                        amount, is_stable, create_date)
        VALUES ('tx00001', ?, 1, 'address', ?, 1, 1, 100),
               ('tx00001', ?, 2, 'address', ?, 1, 1, 99)`,
    [SHARD_ZERO_NAME, walletKey, SHARD_ZERO_NAME, walletKey], callback));
    let after;
    let count = 0;
    for (;;) {
        const page = await main.getWalletSpendQueuePage(walletKey, after, end, 100);
        assert.ok(page.every(row => row.cursor <= end.cursor));
        count += page.length;
        if (page.length < 100) break;
        after = page[page.length - 1];
    }
    assert.equal(count, 213);
});
