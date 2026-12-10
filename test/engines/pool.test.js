// database/mysql/pool.js on the test MySQL (run on the Starlink mini through
// ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*): a statement, a
// CALL, a transaction that rolls back, and the SQLite surface refused.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const fs                    = require('fs');
const os                    = require('os');
const path                  = require('path');
const {Pool}                = require('../../database/mysql/pool');

const DATABASE   = 'millix_test_pool';
const connection = {
    HOST         : process.env.MILLIX_DATABASE_HOST || '127.0.0.1',
    PORT         : parseInt(process.env.MILLIX_DATABASE_PORT) || 3306,
    SOCKET_PATH  : process.env.MILLIX_DATABASE_SOCKET,
    USER         : process.env.MILLIX_DATABASE_USER || 'millix',
    PASSWORD_FILE: process.env.MILLIX_DATABASE_PASSWORD_FILE
};

let admin, pool, logFile;

before(async() => {
    admin = new Pool(connection, undefined, undefined, {size: 1});
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.query(`CREATE DATABASE ${DATABASE} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
    pool = new Pool(connection, DATABASE);
    await pool.query('CREATE TABLE item (item_id INT PRIMARY KEY, name VARCHAR(32) NOT NULL)');
    await pool.query('CREATE PROCEDURE item_count(IN p_min INT) BEGIN SELECT COUNT(*) AS item_count FROM item WHERE item_id >= p_min; SELECT p_min AS asked; END');
    logFile                    = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pool-test-')), 'sql.log');
    process.env.MILLIX_SQL_LOG = logFile;
});

after(async() => {
    delete process.env.MILLIX_SQL_LOG;
    await pool.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.close();
});

test('query runs SELECT 1 and returns its rows', async() => {
    assert.deepStrictEqual(await pool.query('SELECT 1 AS one'), [{one: 1}]);
});

test('call runs CALL and returns its result sets', async() => {
    await pool.query('INSERT INTO item (item_id, name) VALUES (?, ?), (?, ?)', [1, 'a', 2, 'b']);
    const sets = await pool.call('item_count', [2]);
    assert.strictEqual(sets.length, 2);
    assert.strictEqual(sets[0][0].item_count, 1);
    assert.strictEqual(sets[1][0].asked, 2);
});

test('transaction rolls back when its function fails', async() => {
    await assert.rejects(pool.transaction(async(session) => {
        await session.query('INSERT INTO item (item_id, name) VALUES (?, ?)', [3, 'c']);
        assert.strictEqual((await session.query('SELECT COUNT(*) AS n FROM item'))[0].n, 3);
        throw new Error('planted');
    }), /planted/);
    assert.strictEqual((await pool.query('SELECT COUNT(*) AS n FROM item'))[0].n, 2);
});

test('transaction commits when its function succeeds', async() => {
    await pool.transaction(session => session.query('INSERT INTO item (item_id, name) VALUES (?, ?)', [4, 'd']));
    assert.strictEqual((await pool.query('SELECT COUNT(*) AS n FROM item'))[0].n, 3);
});

test('the SQLite surface throws, naming the statement', () => {
    assert.throws(() => pool.run('INSERT OR IGNORE INTO item (item_id) VALUES (?)', 1), /^Error: SQLite statement sent to MySQL: INSERT OR IGNORE INTO item/);
    for (const method of ['get', 'all', 'exec', 'serialize']) {
        assert.throws(() => pool[method]('SELECT 1'), /SQLite statement sent to MySQL/);
    }
});

test('MILLIX_SQL_LOG gathers every statement with its values', () => {
    const lines = fs.readFileSync(logFile, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    assert.ok(lines.some(line => line.sql === 'SELECT 1 AS one' && line.database === DATABASE));
    assert.ok(lines.some(line => /^CALL `item_count`/.test(line.sql) && line.values[0] === 2));
});
