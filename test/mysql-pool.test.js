import {test} from 'node:test';
import assert from 'node:assert/strict';
import mysql from 'mysql2/promise';
import {Pool} from '../database/mysql/pool';

function createPool(t, driver) {
    t.mock.method(mysql, 'createPool', () => driver);
    return new Pool({HOST: 'localhost'}, 'test');
}

test('MySQL reads preserve the write revision while overlapping writes and calls invalidate it', async t => {
    const pending = [];
    const pool = createPool(t, {
        query: () => new Promise((resolve, reject) => pending.push({resolve, reject})),
        end: async () => {}
    });
    const initial = pool.writeRevision;
    assert.ok(initial != null);
    const read = pool.query('  select 1');
    assert.equal(pool.writeRevision, initial);
    pending.shift().resolve([[{value: 1}]]);
    assert.deepEqual(await read, [{value: 1}]);
    assert.equal(pool.writeRevision, initial);

    const call = pool.call('persist', [1]);
    assert.equal(pool.writeRevision, null);
    const write = pool.query('UPDATE entries SET value = 2');
    pending.shift().resolve([[[{value: 2}]]]);
    assert.deepEqual(await call, [[{value: 2}]]);
    assert.equal(pool.writeRevision, null);
    pending.shift().reject(new Error('write failed'));
    await assert.rejects(write, /write failed/);
    const failed = pool.writeRevision;
    assert.ok(failed != null && failed !== initial);
    t.mock.method(pool.pool, 'query', () => { throw new Error('driver unavailable'); });
    assert.throws(() => pool.query('INSERT INTO entries VALUES (3)'), /driver unavailable/);
    const rejected = pool.writeRevision;
    assert.ok(rejected != null && rejected !== failed);
    const closing = pool.close();
    assert.equal(pool.writeRevision, null);
    await closing;
    assert.ok(pool.writeRevision != null && pool.writeRevision !== rejected);
});

test('the MySQL write revision stays unavailable through commit or rollback and release', async t => {
    const statements = [];
    const pool = createPool(t, {
        getConnection: async () => ({
            query: async sql => {
                assert.equal(pool.writeRevision, null);
                statements.push(sql);
                return [[]];
            },
            release: () => assert.equal(pool.writeRevision, null)
        })
    });
    const initial = pool.writeRevision;
    const transaction = pool.transaction(session => session.query('SELECT 1'));
    assert.equal(pool.writeRevision, null);
    assert.deepEqual(await transaction, []);
    const committed = pool.writeRevision;
    assert.ok(committed != null && committed !== initial);
    await assert.rejects(pool.transaction(() => { throw new Error('failed'); }), /failed/);
    assert.ok(pool.writeRevision != null && pool.writeRevision !== committed);
    assert.deepEqual(statements, ['START TRANSACTION', 'SELECT 1', 'COMMIT', 'START TRANSACTION', 'ROLLBACK']);
});
