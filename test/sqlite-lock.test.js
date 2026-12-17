import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import {Pool} from '../database/pool/pool';
import sqliteLock from '../database/pool/sqlite-lock.cjs';
import runTransaction from '../database/pool/run-transaction.cjs';
import Transaction from '../database/repositories/transaction';

const result = run => new Promise((resolve, reject) => run((error, value) => error ? reject(error) : resolve(value)));
const busy = () => Object.assign(new Error('database is locked'), {code: 'SQLITE_BUSY'});

function mockDelays(t) {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.method(global, 'setTimeout', (callback, delay) => {
        now += delay;
        queueMicrotask(callback);
    });
    return delay => now += delay;
}

test('plain reads retry transient lock errors and report one diagnostic without query text or parameters', async t => {
    mockDelays(t);
    const warn = t.mock.method(console, 'warn', () => {});
    for (const method of ['all', 'get']) {
        const failures = [busy(), new Error('SQLITE_LOCKED: database table is locked')];
        const query = ' SELECT secret_column FROM payments WHERE id = ?';
        const parameters = ['secret_parameter'];
        const db = {
            filename: '/private/wallet/shard.sqlite',
            [method]: t.mock.fn((sql, values, callback) => {
                assert.equal(sql, query);
                assert.equal(values, parameters);
                callback(failures.shift(), 'success');
            })
        };
        assert.equal(await result(done => sqliteLock.execute(db, method, query, parameters, done)), 'success');
        assert.equal(db[method].mock.callCount(), 3);
        const diagnostic = warn.mock.calls.at(-1).arguments[1];
        assert.deepEqual(diagnostic, {
            database: 'shard.sqlite', operation: method, code: 'SQLITE_LOCKED',
            retries: 2, elapsedMs: 100, recovered: true
        });
    }
    assert.equal(warn.mock.callCount(), 2);
});

test('a locked prepared read releases its statement and retries with the current bindings', async t => {
    mockDelays(t);
    const warn = t.mock.method(console, 'warn', () => {});
    const statements = new Map();
    const locked = {all: (parameters, done) => done(busy()), finalize: t.mock.fn()};
    const ready = {all: (parameters, done) => done(null, parameters)};
    const db = {prepare: t.mock.fn((sql, done) => done.call(ready))};
    db.prepare.mock.mockImplementationOnce((sql, done) => done.call(locked));
    const read = value => result(done => sqliteLock.execute(db, 'all', 'SELECT ?', [value], done, statements));
    assert.deepEqual(await read(1), [1]);
    assert.equal(locked.finalize.mock.callCount(), 1);
    assert.equal(warn.mock.calls[0].arguments[1].retries, 1);
    assert.deepEqual(await read(2), [2]);
    assert.equal(db.prepare.mock.callCount(), 2);
});

test('persistent lock retries are bounded and preserve the original error', async t => {
    const advance = mockDelays(t);
    const warn = t.mock.method(console, 'warn', () => {});
    const error = busy();
    const db = {all: t.mock.fn((sql, values, done) => done(error))};
    await assert.rejects(result(done => sqliteLock.execute(db, 'all', 'SELECT 1', [], done)), e => e === error);
    assert.equal(db.all.mock.callCount(), 3);
    assert.equal(warn.mock.calls[0].arguments[1].recovered, false);

    // A native busy wait has already used the lock budget.
    db.all.mock.mockImplementation((sql, values, done) => {
        advance(sqliteLock.BUSY_TIMEOUT_MS);
        done(error);
    });
    await assert.rejects(result(done => sqliteLock.execute(db, 'all', 'SELECT 1', [], done)), e => e === error);
    assert.equal(db.all.mock.callCount(), 4);
});

test('lock handling never replays writes, scripts, or non-lock errors', async t => {
    t.mock.method(console, 'warn', () => {});
    for (const [method, sql, error] of [
        ['run', 'UPDATE balances SET amount = amount + 1', busy()],
        ['get', 'INSERT INTO payments DEFAULT VALUES RETURNING id', busy()],
        ['exec', 'SELECT 1; UPDATE balances SET amount = 0', busy()],
        ['all', 'SELECT 1', new Error('SQLITE_CORRUPT: malformed')]
    ]) {
        const db = {[method]: t.mock.fn((...args) => args.at(-1)(error))};
        await assert.rejects(result(done => sqliteLock.execute(db, method, sql, [], done)), e => e === error);
        assert.equal(db[method].mock.callCount(), 1);
    }
});

test('only BEGIN IMMEDIATE can retry, and a lock during a transaction triggers rollback', async t => {
    mockDelays(t);
    t.mock.method(console, 'warn', () => {});
    const statements = [{sql: 'first'}, {sql: 'second'}];
    for (const failure of ['second', 'COMMIT']) {
        const calls = [];
        const db = {run(sql, values, done) {
            calls.push(sql);
            done.call({changes: 1}, calls.length === 1 || sql === failure ? busy() : null);
        }};
        await assert.rejects(runTransaction(db, statements), {code: 'SQLITE_BUSY'});
        assert.deepEqual(calls, ['BEGIN IMMEDIATE', 'BEGIN IMMEDIATE', 'first', 'second',
            ...(failure === 'COMMIT' ? ['COMMIT'] : []), 'ROLLBACK']);
    }
});

test('a deferred verdict that hits a writer lock rolls back without replaying the first write', async t => {
    mockDelays(t);
    t.mock.method(console, 'warn', () => {});
    const calls = [];
    const db = {run(sql, values, done) {
        calls.push(sql);
        done.call({changes: 1}, sql === 'first' ? busy() : null);
    }};
    await assert.rejects(runTransaction(db, [{sql: 'first'}, {sql: 'second'}], {deferLock: true}), {code: 'SQLITE_BUSY'});
    assert.deepEqual(calls, ['BEGIN DEFERRED', 'first', 'ROLLBACK']);
});

test('a shard can atomically finalize while the attached wallet database is writing', {timeout: 15000}, async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'millix-lock-'));
    const file = path.join(directory, 'root.sqlite');
    const root = new sqlite3.Database(file);
    const pool = new Pool(directory, 'shard.sqlite', path.join(__dirname, '../scripts/initialize-millix-shard-sqlite3.sql'), 1);
    t.after(async () => {
        await result(done => root.close(done));
        await result(done => pool.close(done));
        await rm(directory, {force: true, recursive: true});
    });
    await result(done => root.exec('PRAGMA journal_mode = WAL; CREATE TABLE node_attribute(node_id, attribute_type_id, value);', done));
    await pool.initialize();
    await result(done => pool.run('ATTACH DATABASE ? AS shard_zero', [file], done));
    pool.shardZero = 'shard_zero';
    const repository = new Transaction(pool);
    await result(done => pool.exec(`
        PRAGMA busy_timeout = 5;
        INSERT INTO \`transaction\` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash)
        VALUES ('payment','s',1,'n','h'), ('broken','s',2,'n','h');
        INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount)
        VALUES ('payment','s',0,'a','k',1), ('broken','s',0,'a','k',1);
        CREATE TABLE audit(id);
        CREATE TRIGGER record_stable AFTER UPDATE OF is_stable ON \`transaction\`
            BEGIN INSERT INTO audit VALUES (NEW.transaction_id); END;
        CREATE TRIGGER skip_output BEFORE UPDATE ON transaction_output WHEN OLD.transaction_id = 'broken'
            BEGIN SELECT RAISE(IGNORE); END;`, done));
    await result(done => root.exec("BEGIN IMMEDIATE; INSERT INTO node_attribute VALUES ('node', 'type', 'value')", done));
    const warn = t.mock.method(console, 'warn', () => {});
    // Both failures must retain their operation labels despite being adjacent.
    const insert = 'INSERT OR REPLACE INTO node_attribute (node_id, attribute_type_id, value) VALUES (?,?,?)';
    for (let i = 0; i < 2; i++) {
        await assert.rejects(result(done => pool.run(insert, ['sensitive', 'type', 'value'], done)), /SQLITE_BUSY/);
    }
    const failed = warn.mock.calls.map(call => call.arguments[1]).filter(item => item.state === 'failed');
    assert.equal(failed.length, 2);
    assert.notEqual(failed[0].job, failed[1].job);
    assert.ok(failed.every(item => item.code === 'SQLITE_BUSY' && item.maintenance === 'addNodeAttribute'));
    assert.ok(!JSON.stringify(failed).includes('sensitive'));
    // A generic cross-database transaction still reserves both databases.
    await assert.rejects(pool.runTransaction([{sql: 'INSERT INTO audit VALUES (1)'}, {sql: insert, parameters: ['n', 'k', 'v']}]), /SQLITE_BUSY/);
    assert.deepEqual(await repository.updateTransactionAsStable('payment', [0]), {stabilized: 1, parents: 0});
    await assert.rejects(repository.updateTransactionAsStable('broken', [0]), /expected 1 rows/);
    assert.deepEqual(await result(done => pool.all('SELECT * FROM audit', done)), [{id: 'payment'}]);
    assert.equal((await repository._readStableFlags('broken'))[0].header_stable, 0);
    await result(done => root.run('COMMIT', done));
    assert.deepEqual(await result(done => root.all('SELECT node_id FROM node_attribute', done)), [{node_id: 'node'}]);
});

test('pooled SQLite waits for a competing writer and applies the transaction once', {timeout: 15000}, async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'millix-lock-'));
    const name = 'test.sqlite';
    const holder = new sqlite3.Database(path.join(directory, name));
    const pool = new Pool(directory, name, null, 1);
    t.after(async () => {
        await result(done => holder.close(done));
        await result(done => pool.close(done));
        await rm(directory, {force: true, recursive: true});
    });
    await result(done => holder.exec('PRAGMA journal_mode = WAL; CREATE TABLE steps(id INTEGER)', done));
    await pool.initialize();
    const {timeout} = await result(done => pool.get('PRAGMA busy_timeout', done));
    assert.equal(timeout, sqliteLock.BUSY_TIMEOUT_MS);
    await result(done => holder.run('BEGIN IMMEDIATE', done));
    const insert = pool.runTransaction([{sql: 'INSERT INTO steps VALUES (?)', parameters: [1]}]);
    const release = new Promise((resolve, reject) => {
        setTimeout(() => holder.run('ROLLBACK', error => error ? reject(error) : resolve()), 50);
    });
    const [changes] = await Promise.all([insert, release]);
    assert.deepEqual(changes, [1]);
    assert.deepEqual(await result(done => pool.all('SELECT id FROM steps', done)), [{id: 1}]);
});
