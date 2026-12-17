import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import {promisify} from 'node:util';
import {Pool} from '../database/pool/pool';

async function openPool(t, size) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'millix-pool-'));
    const script = path.join(directory, 'init.sql');
    await writeFile(script, 'CREATE TABLE entries(value INTEGER UNIQUE);');
    const pool = new Pool(directory, 'test.sqlite', script, size);
    const db = {pool};
    for (const method of ['get', 'all', 'run', 'exec', 'close']) {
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
        database: 'test.sqlite', operation: 'run', waitMs: 400, pending: 3
    }]);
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
    const {run, all, close} = await openPool(t, 1);
    const work = Promise.all([
        run('INSERT INTO entries VALUES (1)'),
        all(rows),
        run('INSERT INTO entries VALUES (2)'),
        all(rows),
        close()
    ]);
    await assert.rejects(all(rows), {error: 'database_closed'});
    const [, first, , second] = await work;
    assert.deepEqual(first, [{value: 1}]);
    assert.deepEqual(second, [{value: 1}, {value: 2}]);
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
