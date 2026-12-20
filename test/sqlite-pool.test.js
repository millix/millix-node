import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {promisify} from 'node:util';
import {Pool} from '../database/pool/pool';
import {describeOperation} from '../database/pool/sqlite-operation';

async function openPool(t, size) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'millix-pool-'));
    const script = path.join(directory, 'init.sql');
    await writeFile(script, 'CREATE TABLE entries(value INTEGER UNIQUE);');
    const pool = new Pool(directory, 'test.sqlite', script, size);
    const db = {pool};
    for (const method of ['get', 'all', 'allBackground', 'run', 'exec', 'close']) {
        db[method] = promisify(pool[method]).bind(pool);
    }
    t.after(async () => {
        await db.close();
        await rm(directory, {force: true, recursive: true});
    });
    await pool.initialize();
    return db;
}

const rows = 'SELECT value FROM entries ORDER BY rowid';
const insert = value => ({sql: 'INSERT INTO entries VALUES (?)', parameters: [value]});

test('SQLite invalidates the revision for queued writes, failures and attachment barriers', async t => {
    const {pool, all, allBackground, get, exec} = await openPool(t, 1);
    const initial = pool.writeRevision;
    assert.ok(initial != null);
    const read = all(rows);
    assert.equal(pool.writeRevision, initial);
    await Promise.all([read, allBackground(rows), get('WITH x AS (SELECT 1) SELECT * FROM x')]);
    assert.equal(pool.writeRevision, initial);

    const busy = all(rows);
    const write = pool.runTransaction([insert(1)]);
    const next = get('INSERT INTO entries VALUES (2) RETURNING value');
    assert.equal(pool.writeRevision, null);
    await busy;
    await write;
    assert.equal(pool.writeRevision, null);
    assert.deepEqual(await next, {value: 2});
    const written = pool.writeRevision;
    assert.ok(written != null && written !== initial);

    await assert.rejects(pool.runTransaction([insert(2)]), /UNIQUE/);
    const failed = pool.writeRevision;
    assert.ok(failed != null && failed !== written);
    const attach = exec("ATTACH DATABASE ':memory:' AS shard_zero");
    assert.equal(pool.writeRevision, null);
    await attach;
    assert.ok(pool.writeRevision != null && pool.writeRevision !== failed);
});

test('a worker rolls back all statements if a required ledger update was skipped', async t => {
    const {pool, all} = await openPool(t, 3);
    await assert.rejects(pool.runTransaction([
        insert(1),
        {sql: 'UPDATE entries SET value = 2 WHERE value = 99', expectedChanges: 1}
    ]), /expected 1 rows, updated 0/);
    assert.deepEqual(await all(rows), []);
    assert.deepEqual(await pool.runTransaction([{...insert(2), expectedChanges: 1}]), [1]);
    assert.deepEqual(await all(rows), [{value: 2}]);
});

test('one writer runs transactions, scripts and RETURNING statements in order while readers keep working', {timeout: 15000}, async t => {
    const {pool, all, get, exec, run} = await openPool(t, 3);
    const [writer, ...readers] = pool.workerList;
    // Pause before SQLite sees the first write. Even a fast machine must
    // finish both reads before the writer can take its second job.
    let release;
    const post = writer.postMessage.bind(writer);
    t.mock.method(writer, 'postMessage').mock.mockImplementationOnce(message => {
        release = () => post(message);
    });
    const warn = t.mock.method(console, 'warn', () => {});
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const writes = Promise.all([
        pool.runTransaction([insert(1), insert(2)]),
        run('INSERT INTO entries VALUES (3)'),
        exec('INSERT INTO entries VALUES (4); INSERT INTO entries VALUES (5);'),
        get('INSERT INTO entries VALUES (6) RETURNING value'),
        all('WITH next AS (SELECT 7) INSERT INTO entries SELECT * FROM next RETURNING value')
    ]);
    try {
        const reads = Promise.all([all(rows), get(' WITH tally AS (SELECT count(*) AS n FROM entries) SELECT * FROM tally')]);
        assert.ok(readers.every(worker => ['all', 'get'].includes(worker.job.message.type)));
        assert.deepEqual(await reads, [[], {n: 0}]);
    }
    finally {
        now = 400;
        release();
    }
    const [changes, , , returned, list] = await writes;
    assert.deepEqual(changes, [1, 1]);
    assert.deepEqual(returned, {value: 6});
    assert.deepEqual(list, [{value: 7}]);
    assert.deepEqual((await all(rows)).map(row => row.value), [1, 2, 3, 4, 5, 6, 7]);
    assert.equal(warn.mock.callCount(), 1);
    assert.deepEqual(warn.mock.calls[0].arguments, ['[pool-worker] sqlite write queue', {
        database: 'test.sqlite', job: 2, operation: 'run', statement: 'INSERT', waitMs: 400, pending: 3
    }]);
});

test('a slow read on the writer reports progress separately from queue time for the next script', {timeout: 15000}, async t => {
    t.mock.timers.enable({apis: ['setInterval']});
    const {pool, all, exec, close} = await openPool(t, 1);
    await exec('CREATE TABLE transaction_output(transaction_id TEXT)');
    const writer = pool.workerList[0];
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const warn = t.mock.method(console, 'warn', () => {});
    let release;
    const post = writer.postMessage.bind(writer);
    t.mock.method(writer, 'postMessage').mock.mockImplementationOnce(message => {
        release = () => post(message);
    });
    const query = all("SELECT 'sensitive literal' FROM transaction_output WHERE transaction_id = ?", ['private ID']);
    const script = exec('CREATE TEMPORARY TABLE transaction_unspent AS SELECT 1; DROP TABLE transaction_unspent');
    try {
        now = 1000;
        t.mock.timers.tick(1000);
        assert.deepEqual(warn.mock.calls[0].arguments, ['[pool-worker] sqlite slow operation', {
            database: 'test.sqlite', job: 2, role: 'writer', state: 'running', operation: 'all',
            statement: 'SELECT', table: 'transaction_output', waitMs: 0, executionMs: 1000, pendingWrites: 1
        }]);
        now = 10000;
        t.mock.timers.tick(9000);
        assert.equal(warn.mock.callCount(), 1);
        now = 31000;
        t.mock.timers.tick(21000);
        assert.equal(warn.mock.callCount(), 2);
        assert.equal(warn.mock.calls[1].arguments[1].executionMs, 31000);
    }
    finally {
        now = 81020;
        release();
    }
    assert.deepEqual(await query, []);
    await script;
    assert.equal(warn.mock.callCount(), 4);
    const {workerMs, ...completed} = warn.mock.calls[2].arguments[1];
    assert.ok(Number.isInteger(workerMs) && workerMs >= 0 && workerMs < 81020);
    assert.deepEqual(completed, {
        ...warn.mock.calls[0].arguments[1], state: 'completed', executionMs: 81020
    });
    assert.deepEqual(warn.mock.calls[3].arguments, ['[pool-worker] sqlite write queue', {
        database: 'test.sqlite', job: 3, operation: 'exec', statement: 'CREATE', table: 'transaction_unspent',
        maintenance: 'checkup', waitMs: 81020, pending: 0
    }]);
    const stop = t.mock.method(global, 'clearInterval');
    await close();
    assert.ok(stop.mock.calls.some(call => call.arguments[0] === pool.slowTimer));
});

test('a burst of slow readers cannot suppress a slow writer failure or expose bindings', {timeout: 15000}, async t => {
    t.mock.timers.enable({apis: ['setInterval']});
    const {pool, all} = await openPool(t, 3);
    const warn = t.mock.method(console, 'warn', () => {});
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const queries = Promise.all([all(rows), all(rows)]);
    const failed = assert.rejects(pool.runTransaction([insert('private-value'), insert('private-value')]), /UNIQUE/);
    now = 1600;
    await Promise.all([queries, failed]);
    assert.equal(warn.mock.callCount(), 2);
    const logs = warn.mock.calls.map(call => call.arguments[1]);
    assert.equal(logs.find(log => log.role === 'reader').state, 'completed');
    assert.deepEqual(logs.find(log => log.role === 'writer'), {
        database: 'test.sqlite', job: 3, role: 'writer', state: 'failed', operation: 'transaction',
        statement: 'INSERT', statements: 2, waitMs: 0, executionMs: 1600, pendingWrites: 0
    });
    assert.deepEqual(await all(rows), []);
});

test('slow job descriptions use only known SQL labels, never free-form identifiers or values', () => {
    const describe = sql => describeOperation({type: 'exec', data: {sql}});
    assert.equal(describe('PRAGMA wal_checkpoint(TRUNCATE)').maintenance, 'wal_checkpoint');
    assert.equal(describe('SELECT * FROM transaction_output WHERE transaction_id = ? AND output_position = ?').maintenance, 'getTransactionOutput');
    assert.equal(describe('DROP TABLE IF EXISTS transaction_expired; ...').maintenance, 'expireTransactionsOnShard');
    assert.equal(describe('DROP TABLE IF EXISTS transaction_input_chain; ...').maintenance, 'setPathAsStableFrom');
    assert.equal(describe('SELECT (SELECT COUNT(*) FROM `transaction` t WHERE t.is_stable = 0 AND t.status <> 3 AND t.create_date < ?) AS eligible').maintenance,
        'consensusBacklog');
    assert.equal(describe("UPDATE 'transaction' AS t SET is_stable = 1 WHERE transaction_id = 'private'").maintenance,
        'updateTransactionAsStable');
    assert.deepEqual(describe('DELETE FROM private_table WHERE id = "private"'), {operation: 'exec', statement: 'DELETE'});
    assert.deepEqual(describe('private text'), {operation: 'exec', statement: 'other'});
});

test('a failed transaction rolls back before the next write, and idle writers can read', {timeout: 15000}, async t => {
    const {pool, all} = await openPool(t, 2);
    const failed = assert.rejects(pool.runTransaction([insert(1), insert(1)]), /UNIQUE/);
    const next = pool.runTransaction([insert(2)]);
    await Promise.all([failed, next]);
    const reads = Promise.all([all(rows), all(rows)]);
    assert.ok(pool.workerList.every(worker => worker.job.message.type === 'all'));
    assert.deepEqual(await reads, [[{value: 2}], [{value: 2}]]);
});

test('one worker preserves read and write order, and close drains all accepted work', {timeout: 15000}, async t => {
    const {run, all, allBackground, close} = await openPool(t, 1);
    const work = Promise.all([
        run('INSERT INTO entries VALUES (1)'),
        allBackground(rows),
        run('INSERT INTO entries VALUES (2)'),
        all(rows),
        close()
    ]);
    await assert.rejects(all(rows), {error: 'database_closed'});
    const [, first, , second] = await work;
    assert.deepEqual(first, [{value: 1}]);
    assert.deepEqual(second, [{value: 1}, {value: 2}]);
});

test('one background page runs per pool, leaving the writer free and respecting attachment barriers', {timeout: 15000}, async t => {
    const {pool, allBackground, all, run, exec} = await openPool(t, 3);
    const [writer, reader, scanner] = pool.workerList;
    let release;
    const post = scanner.postMessage.bind(scanner);
    t.mock.method(scanner, 'postMessage').mock.mockImplementationOnce(message => {
        release = () => post(message);
    });
    const first = allBackground(rows);
    const second = allBackground(rows);
    const foreground = all(rows);
    const write = run('INSERT INTO entries VALUES (1)');
    const attach = exec("ATTACH DATABASE ':memory:' AS shard_zero");
    const later = all('SELECT name FROM shard_zero.sqlite_master');
    try {
        assert.ok(scanner.job.background);
        assert.ok(!reader.job.background);
        assert.equal(writer.job.message.type, 'run');
        await Promise.all([foreground, write]);
        assert.ok(!reader.job && !writer.job);
        assert.ok(pool.queue[0].background);
        assert.ok(pool.queue[1].broadcast);
        assert.ok(pool.queue[2].read);
    }
    finally {
        release();
    }
    await Promise.all([first, attach]);
    assert.deepEqual(await second, [{value: 1}]);
    assert.deepEqual(await later, []);
});

test('a busy reader gives priority to foreground work but cannot starve the next background page', {timeout: 15000}, async t => {
    const {pool, allBackground, all} = await openPool(t, 3);
    t.mock.timers.enable({apis: ['setTimeout']});
    let now = 0;
    t.mock.method(performance, 'now', () => now);
    const [writer, reader, busy] = pool.workerList;
    let release;
    const post = busy.postMessage.bind(busy);
    t.mock.method(busy, 'postMessage').mock.mockImplementationOnce(message => {
        release = () => post(message);
    });
    const first = all(rows);
    try {
        const page = allBackground(rows);
        assert.ok(!reader.job && !writer.job);
        assert.deepEqual(await all(rows), []);
        assert.ok(pool.queue[0].background);
        now = 50;
        t.mock.timers.tick(now);
        assert.ok(reader.job.background);
        assert.deepEqual(await page, []);
        assert.ok(busy.job);
    }
    finally {
        release();
    }
    await first;
});

test('ATTACH covers every connection before later reads, and survives writer replacement without replaying the lost job', {timeout: 15000}, async t => {
    const {pool, run, exec, all, close} = await openPool(t, 2);
    const attached = 'SELECT name FROM shard_zero.sqlite_master';
    const active = Promise.all([
        run('INSERT INTO entries VALUES (1)'),
        exec("ATTACH DATABASE ':memory:' AS shard_zero"),
        all(attached),
        all(attached)
    ]);
    assert.deepEqual((await active).slice(2), [[], []]);
    await assert.rejects(run("ATTACH DATABASE ':memory:' AS shard_zero"), /already in use/);
    const [writer] = pool.workerList;
    t.mock.method(writer, 'postMessage', () => {});
    const lost = assert.rejects(run('INSERT INTO entries VALUES (2)'), /worker exited/);
    const later = run('INSERT INTO entries VALUES (3)');
    await writer.terminate();
    await Promise.all([lost, later]);
    assert.deepEqual(await Promise.all([all(attached), all(attached)]), [[], []]);
    assert.deepEqual(await all(rows), [{value: 1}, {value: 3}]);
    await Promise.all([all(rows), run('INSERT INTO entries VALUES (4)'), all(rows), close()]);
});
