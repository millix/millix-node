import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {Database} from '../database/database';
import {Pool} from '../database/pool/pool';
import {describeOperation} from '../database/pool/sqlite-operation';
import Transaction from '../database/repositories/transaction';
import {isMysql, openTestDatabase} from './database';

const outputs = 'INSERT INTO transaction_output (transaction_id, output_position, is_stable, status, is_spent, shard_id, address, address_key_identifier, amount)';
const inputs = 'INSERT INTO transaction_input (transaction_id, input_position, output_transaction_id, output_position, status, shard_id)';

test('checkup repairs all outputs of a transaction with an exclusively invalid spend of a stable, valid output', async t => {
    const db = await openTestDatabase(t, 'shard');
    const repository = new (Database.repositoryClass('Transaction'))(db);
    const write = isMysql ? db.query.bind(db) : promisify(db.run).bind(db);
    const read = isMysql ? db.query.bind(db) : promisify(db.all).bind(db);
    await write(`${outputs} VALUES
        ('repair', 0, 1, 1, 1, 's', 'a', 'k', 1), ('repair', 1, 1, 1, 1, 's', 'a', 'k', 1),
        ('unstable', 0, 0, 1, 1, 's', 'a', 'k', 1), ('invalid', 0, 1, 3, 1, 's', 'a', 'k', 1),
        ('live', 0, 1, 1, 1, 's', 'a', 'k', 1), ('other', 0, 1, 1, 1, 's', 'a', 'k', 1),
        ('free', 0, 1, 1, 0, 's', 'a', 'k', 1), ('free', 1, 1, 1, 1, 's', 'a', 'k', 1)`);
    await write(`${inputs} VALUES
        ('bad', 0, 'repair', 0, 3, 's'), ('bad', 1, 'unstable', 0, 3, 's'),
        ('bad', 2, 'invalid', 0, 3, 's'), ('bad', 3, 'live', 0, 3, 's'),
        ('bad', 4, 'other', 1, 3, 's'), ('bad', 5, 'free', 0, 3, 's'),
        ('duplicate', 0, 'repair', 0, 3, 's'), ('still-live', 0, 'live', 0, 2, 's'),
        ('different-position', 0, 'repair', 1, 1, 's'), ('missing', 0, NULL, NULL, 3, 's')`);
    await repository.checkup();
    const rows = await read('SELECT transaction_id FROM transaction_output WHERE is_spent = 0 ORDER BY transaction_id');
    assert.deepEqual(rows.map(row => row.transaction_id), ['free', 'repair', 'repair']);
});

test('SQLite checkup rechecks current spenders and output flags in each atomic repair', {skip: isMysql}, async t => {
    const db = await openTestDatabase(t, 'main');
    const repository = new Transaction(db);
    const run = promisify(db.run).bind(db);
    const all = promisify(db.all).bind(db);
    await run(`${outputs} VALUES
        ('new', 0, 1, 1, 1, 's', 'a', 'k', 1), ('changed', 0, 1, 1, 1, 's', 'a', 'k', 1),
        ('gone', 0, 1, 1, 1, 's', 'a', 'k', 1), ('repair', 0, 1, 1, 1, 's', 'a', 'k', 1)`);
    await run(`${inputs} SELECT 'bad-' || transaction_id, 0, transaction_id, 0, 3, 's' FROM transaction_output`);
    const read = repository._allRows.bind(repository);
    t.mock.method(repository, '_allRows', async (...args) => {
        const page = await read(...args);
        if (page[0]?.candidates) {
            await run(`${inputs} VALUES ('live', 0, 'new', 0, 1, 's')`);
            await run("UPDATE transaction_output SET is_stable = 0 WHERE transaction_id = 'changed'");
            await run("DELETE FROM transaction_input WHERE output_transaction_id = 'gone'");
        }
        return page;
    });
    await repository.checkup();
    assert.deepEqual(await all('SELECT transaction_id FROM transaction_output WHERE is_spent = 0'), [{transaction_id: 'repair'}]);
});

test('SQLite checkup resumes inside a repeated source and probes the exact output before repairing siblings', {skip: isMysql}, async t => {
    const db = await openTestDatabase(t, 'shard');
    const repository = new Transaction(db);
    const run = promisify(db.run).bind(db);
    const all = promisify(db.all).bind(db);
    await run(`WITH RECURSIVE seq(n) AS (SELECT 0 UNION ALL SELECT n + 1 FROM seq WHERE n < 127)
        ${outputs} SELECT 'wide', n, 1, 1, 1, 's', 'a', 'k', 1 FROM seq`);
    await run(`${outputs} VALUES ('mixed', 0, 1, 1, 1, 's', 'a', 'k', 1)`);
    // The highest ID was inserted first. Its last position is on a later
    // page of the same ID. A cursor on the ID alone would skip that repair.
    for (const id of ['wide', 'mixed']) {
        await run(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 300)
            ${inputs} SELECT ? || n, 0, ?, 0, 3, 's' FROM seq`, [id, id]);
        // A live spender beyond the reader's bounded probe must veto an update.
        await run(`${inputs} VALUES (?, 0, ?, 0, 1, 's')`, ['live-' + id, id]);
        if (id === 'wide') {
            await run(`${inputs} VALUES ('repair', 0, 'wide', 127, 3, 's')`);
        }
    }

    const read = t.mock.method(repository, '_allRows');
    await repository.checkup();
    assert.deepEqual(await all('SELECT transaction_id FROM transaction_output WHERE is_spent = 1'), [{transaction_id: 'mixed'}]);
    const pages = read.mock.calls.filter(call => call.arguments[0].includes('checkup.id'));
    assert.ok(pages.length > 2);
    const [sql, bindings] = pages[1].arguments;
    const plan = await all('EXPLAIN QUERY PLAN ' + sql, bindings);
    assert.ok(plan.some(row => /status=\? AND output_transaction_id=\? AND rowid>\?/.test(row.detail)), 'seeks past duplicate rows');
    assert.ok(plan.some(row => /SEARCH o USING INDEX .*\(transaction_id=\? AND output_position=\?\)/.test(row.detail)), 'avoids sibling output scans');
});

test('a legacy SQLite database missing the status index pages even through long clean ranges', {skip: isMysql}, async t => {
    const db = await openTestDatabase(t, 'main');
    const repository = new Transaction(db);
    const run = promisify(db.run).bind(db);
    const all = promisify(db.all).bind(db);
    await run('DROP INDEX idx_transaction_input_status_output_transaction_id');
    await run(`${outputs} VALUES ('target', 0, 1, 1, 1, 's', 'a', 'k', 1), ('later', 0, 1, 1, 1, 's', 'a', 'k', 1)`);
    await run(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 700)
        ${inputs} SELECT 'live-' || n, 0, 'ordinary', 0, 1, 's' FROM seq`);
    await run(`${inputs} VALUES ('invalid', 0, 'target', 0, 3, 's')`);
    let pages = 0;
    const read = repository._allRows.bind(repository);
    t.mock.method(repository, '_allRows', async (sql, params) => {
        const rows = await read(sql, params);
        if (sql.includes('checkup.id') && ++pages === 1) {
            await run(`${inputs} VALUES ('arrived', 0, 'later', 0, 3, 's')`);
            const plan = await all('EXPLAIN QUERY PLAN ' + sql, params);
            assert.ok(plan.some(row => /SEARCH transaction_input USING INTEGER PRIMARY KEY/.test(row.detail)));
        }
        return rows;
    });
    await repository.checkup();
    assert.ok(pages > 2);
    assert.deepEqual(await all('SELECT transaction_id FROM transaction_output WHERE is_spent = 1'), [{transaction_id: 'later'}]);
    await repository.checkup();
    assert.deepEqual(await all('SELECT transaction_id FROM transaction_output WHERE is_spent = 1'), []);
});

test('SQLite checkup pages invalid inputs on a reader and lets queued writes through between batches', {timeout: 30000}, async t => {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'millix-checkup-'));
    const pool = new Pool(directory, 'shard.sqlite', path.join(__dirname, '../scripts/initialize-millix-shard-sqlite3.sql'), 2);
    t.after(async () => {
        await promisify(pool.close).call(pool);
        await rm(directory, {force: true, recursive: true});
    });
    await pool.initialize();
    const repository = new Transaction(pool);
    const all = promisify(pool.all).bind(pool);
    const run = promisify(pool.run).bind(pool);
    await run(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1600)
        ${outputs} SELECT printf('%04d', n), 0, 1, 1, n > 600, 's', 'a', 'k', 1 FROM seq`);
    await run(`${inputs} SELECT 'bad-' || transaction_id, 0, transaction_id, 0, 3, 's' FROM transaction_output`);
    await run('CREATE TABLE progress (repaired INTEGER)');
    const pages = t.mock.method(pool.workerList[1], 'postMessage');
    const write = pool.run.bind(pool);
    let queued;
    const updates = t.mock.method(pool, 'run', (...args) => {
        write(...args);
        queued ??= run('INSERT INTO progress SELECT COUNT(*) FROM transaction_output WHERE is_spent = 0');
    });
    await repository.checkup();
    await queued;
    const [{repaired}] = await all('SELECT repaired FROM progress');
    assert.ok(repaired > 600 && repaired < 1600);
    assert.deepEqual(await all('SELECT COUNT(*) AS remaining FROM transaction_output WHERE is_spent = 1'), [{remaining: 0}]);
    const batches = updates.mock.callCount();
    assert.ok(batches > 1);
    const reads = pages.mock.calls.map(call => call.arguments[0]).filter(job => job.data.sql.includes('checkup.id'));
    assert.ok(reads.length > 1);
    const [sql, parameters] = updates.mock.calls[0].arguments;
    for (const job of [reads[1], {type: 'run', data: {sql, parameters}}]) {
        assert.equal(describeOperation(job).maintenance, 'checkup');
        const plan = await all('EXPLAIN QUERY PLAN ' + job.data.sql, job.data.parameters);
        assert.ok(plan.some(row => /SEARCH i USING INDEX .*\(output_transaction_id=\? AND output_position=\?\)/.test(row.detail)));
        assert.ok(plan.every(row => !/^SCAN (transaction_|i\b|o\b)/.test(row.detail)));
    }
    await repository.checkup();
    assert.equal(updates.mock.callCount(), batches, 'a clean ledger needs no writes');
});
