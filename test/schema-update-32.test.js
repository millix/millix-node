// schema-update-32: an index for the unstable queue in first-seen order
// (findUnstableTransaction), on main and shard databases.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import Schema from '../database/repositories/schema';

const SCRIPTS = path.join(__dirname, '..', 'scripts');
const INDEX   = 'idx_transaction_is_stable_create_date';

function all(connection, sql) {
    return new Promise((resolve, reject) => connection.all(sql, (error, rows) => error ? reject(error) : resolve(rows)));
}

function exec(connection, sql) {
    return new Promise((resolve, reject) => connection.exec(sql, error => error ? reject(error) : resolve()));
}

const columns = async connection => (await all(connection, `PRAGMA index_info(${INDEX})`)).map(row => row.name);

for (const [kind, initialize, migrationDirectory] of [
    ['main', 'initialize-millix-sqlite3.sql', 'migration'],
    ['shard', 'initialize-millix-shard-sqlite3.sql', 'migration/shard']
]) {
    test(`a ${kind} database at 31 gets the first-seen queue index, once`, async t => {
        const connection = new sqlite3.Database(':memory:');
        t.after(() => new Promise((resolve, reject) => connection.close(error => error ? reject(error) : resolve())));
        await exec(connection, await readFile(path.join(SCRIPTS, initialize), 'utf8'));
        const fresh = await columns(connection);
        assert.deepEqual(fresh, ['is_stable', 'create_date', 'transaction_date', 'transaction_id']);

        await exec(connection, `DROP INDEX ${INDEX}; UPDATE schema_information SET value = "31" WHERE key = "version"`);
        const schema = new Schema(connection);
        for (let run = 0; run < 2; run++) {
            await schema.migrate(32, path.join(SCRIPTS, migrationDirectory));
            assert.equal(await schema.getVersion(), '32');
            assert.deepEqual(await columns(connection), fresh);
        }
    });
}
