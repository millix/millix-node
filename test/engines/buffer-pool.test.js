// get_database_cache and set_database_cache (ticket node-141) on the test
// MySQL (run on the Starlink mini through ~/keel/rig/node-mysql.sh, which sets
// MILLIX_DATABASE_*): the cache read with the ledger's size, the
// recommendation, a change refused to a user without the permission, a change
// made by one with it (MILLIX_TEST_ADMIN_USER, the test server's root, and
// put back after), and the SQLite answer.
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const {Pool}                = require('../../database/mysql/pool');
const config                = require('../../core/config/config').default;
const database              = require('../../database/database').default;
const bufferPool            = require('../../database/mysql/buffer-pool');
const getCache              = require('../../api/PuzHjB7Dr8pZXVOE/index').default;
const setCache              = require('../../api/UYB34NHCZfwTzlKF/index').default;

const DATABASE   = 'millix_test_cache';
const GB         = 1024 * 1024 * 1024;
const connection = {
    HOST         : process.env.MILLIX_DATABASE_HOST || '127.0.0.1',
    PORT         : parseInt(process.env.MILLIX_DATABASE_PORT) || 3306,
    SOCKET_PATH  : process.env.MILLIX_DATABASE_SOCKET,
    USER         : process.env.MILLIX_DATABASE_USER || 'millix',
    PASSWORD_FILE: process.env.MILLIX_DATABASE_PASSWORD_FILE
};

let admin, pool, root, runEngine, saved, original;

// an endpoint's answer to a request with these parameters
function ask(endpoint, method, parameters) {
    return new Promise(resolve => {
        const res = {
            code  : 200,
            status: code => (res.code = code, res),
            send  : body => resolve({code: res.code, body})
        };
        endpoint.handler(null, method === 'POST' ? {method, body: parameters} : {method, query: parameters}, res);
    });
}

const current = async() => Number((await pool.query('SELECT @@GLOBAL.innodb_buffer_pool_size AS size'))[0].size);

// a resize runs in the background; the next one waits for it to end
async function resized() {
    for (let i = 0; i < 120; i++) {
        const [row] = await root.query('SHOW GLOBAL STATUS LIKE \'Innodb_buffer_pool_resize_status_code\'');
        if (!row || Number(row.Value) === 0) {
            return;
        }
        await new Promise(r => setTimeout(r, 500));
    }
    throw new Error('the buffer pool resize did not end');
}

before(async() => {
    admin = new Pool(connection, undefined, undefined, {size: 1});
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.query(`CREATE DATABASE ${DATABASE} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
    pool = new Pool(connection, DATABASE);
    await pool.query('CREATE TABLE item (item_id INT PRIMARY KEY, name VARCHAR(255) NOT NULL, KEY idx_item_name (name))');
    const rows = [];
    for (let i = 0; i < 2000; i++) {
        rows.push([i, `item ${i} `.repeat(10)]);
    }
    await pool.query('INSERT INTO item (item_id, name) VALUES ?', [rows]);
    // the table's size as MySQL's statistics give it, which a busy table keeps current
    await pool.query('ANALYZE TABLE item');
    if (process.env.MILLIX_TEST_ADMIN_USER) {
        root = new Pool({
            ...connection,
            USER         : process.env.MILLIX_TEST_ADMIN_USER,
            PASSWORD_FILE: undefined,
            PASSWORD     : undefined
        }, undefined, undefined, {size: 1});
    }
    original  = await current();
    runEngine = config.DATABASE_ENGINE;
    saved     = {
        databaseMillix: database.databaseMillix,
        shards        : database.shards
    };
});

after(async() => {
    config.DATABASE_ENGINE = runEngine;
    Object.assign(database, saved);
    if (root) {
        await resized();
        await root.query('SET GLOBAL innodb_buffer_pool_size = ?', [original]);
        await root.query('RESET PERSIST IF EXISTS innodb_buffer_pool_size');
        await resized();
        await root.close();
    }
    await pool.close();
    await admin.query(`DROP DATABASE IF EXISTS ${DATABASE}`);
    await admin.close();
});

test('read: the cache, the unit it is made in and the ledger\'s size on disk', async() => {
    const read = await bufferPool.readBufferPool(pool, [DATABASE]);
    const [v]  = await pool.query('SELECT @@GLOBAL.innodb_buffer_pool_size AS size, @@GLOBAL.innodb_buffer_pool_chunk_size AS unit');
    assert.strictEqual(read.size, Number(v.size));
    assert.strictEqual(read.unit, Number(v.unit));
    assert.ok(read.ledgerSize > 100 * 1024, `ledger ${read.ledgerSize} bytes holds the 2000 rows and their index`);
    // the sum of what the tables hold, nothing outside the databases named
    const none = await bufferPool.readBufferPool(pool, ['millix_test_cache_none']);
    assert.strictEqual(none.ledgerSize, 0);
});

test('recommend: half the memory left after the browser and the node, in whole units, never over the ledger', () => {
    const unit = 256 * 1024 * 1024;
    // Price's Dec 10 case: 6G cache, 24 GB machine, 297 GB of data
    const big  = bufferPool.recommend({size: 6 * GB, unit, ledgerSize: 297 * GB, memoryTotal: 24 * GB, memoryReserved: 5 * GB});
    assert.strictEqual(big.recommended, Math.floor(9.5 * GB / unit) * unit);
    assert.strictEqual(big.change, true);
    assert.match(big.reason, /most reads go to the disk/);
    assert.match(big.reason, /whole MySQL server/);
    // a ledger smaller than half: the ledger's size, in whole units
    const small = bufferPool.recommend({size: unit, unit, ledgerSize: 3 * GB + 1, memoryTotal: 64 * GB, memoryReserved: 5 * GB});
    assert.strictEqual(small.recommended, 3 * GB);
    assert.ok(small.recommended <= 3 * GB + 1);
    assert.strictEqual(small.change, true);
    // the whole ledger already fits
    const fits = bufferPool.recommend({size: 8 * GB, unit, ledgerSize: 2 * GB, memoryTotal: 64 * GB, memoryReserved: 5 * GB});
    assert.strictEqual(fits.change, false);
    assert.match(fits.reason, /already fits/);
    // a tuned server already larger than the rule: no change
    const tuned = bufferPool.recommend({size: 20 * GB, unit, ledgerSize: 297 * GB, memoryTotal: 24 * GB, memoryReserved: 5 * GB});
    assert.strictEqual(tuned.change, false);
    // memory left under one unit: one unit
    const tiny = bufferPool.recommend({size: unit, unit, ledgerSize: 297 * GB, memoryTotal: 4 * GB, memoryReserved: 5 * GB});
    assert.strictEqual(tiny.recommended, unit);
    // MySQL on another machine: no size recommended
    const remote = bufferPool.recommend({size: 6 * GB, unit, ledgerSize: 297 * GB, memoryTotal: null, memoryReserved: 5 * GB});
    assert.strictEqual(remote.recommended, null);
    assert.strictEqual(remote.change, false);
    assert.match(remote.reason, /another machine/);
});

test('get_database_cache on MySQL: the cache, the memory, the ledger (main and every shard) and the recommendation', async() => {
    config.DATABASE_ENGINE  = 'mysql';
    database.databaseMillix = pool;
    database.shards         = {shard: {database: {databaseName: DATABASE}}};
    // the node's MySQL connection: on this machine
    const runConnection        = config.DATABASE_CONNECTION;
    config.DATABASE_CONNECTION = {...runConnection, SOCKET_PATH: connection.SOCKET_PATH, HOST: connection.HOST};
    const {code, body}         = await ask(getCache, 'GET', {});
    config.DATABASE_ENGINE     = runEngine;
    config.DATABASE_CONNECTION = runConnection;
    assert.strictEqual(code, 200, JSON.stringify(body));
    assert.strictEqual(body.engine, 'mysql');
    assert.strictEqual(body.innodb_buffer_pool_size, await current());
    assert.ok(body.ledger_size > 100 * 1024);
    assert.ok(body.buffer_pool_unit > 0);
    assert.ok(body.memory_total > 0);
    assert.ok(body.memory_reserved >= bufferPool.BROWSER_MEMORY);
    assert.strictEqual(body.recommended_buffer_pool_size % body.buffer_pool_unit, 0);
    assert.strictEqual(typeof body.change_recommended, 'boolean');
    assert.ok(body.reason.length > 20);
    // it reads only
    assert.strictEqual(await current(), original);
});

test('set_database_cache refused: the node\'s MySQL user lacks the permission; one sentence, nothing changed', async() => {
    config.DATABASE_ENGINE  = 'mysql';
    database.databaseMillix = pool;
    const {code, body}      = await ask(setCache, 'POST', {p0: original + 128 * 1024 * 1024});
    config.DATABASE_ENGINE  = runEngine;
    assert.strictEqual(code, 403, JSON.stringify(body));
    assert.strictEqual(body.api_status, 'fail');
    assert.strictEqual(body.api_message, bufferPool.REFUSED_MESSAGE);
    assert.strictEqual(await current(), original);
});

test('set_database_cache: a user with the permission sets it live and kept; answers the size MySQL took', {skip: !process.env.MILLIX_TEST_ADMIN_USER && 'MILLIX_TEST_ADMIN_USER not given'}, async() => {
    const [v]               = await root.query('SELECT @@GLOBAL.innodb_buffer_pool_chunk_size AS unit');
    const unit              = Number(v.unit);
    const asked             = original + 2 * unit + 1;    // not a whole chunk: MySQL takes a whole one
    config.DATABASE_ENGINE  = 'mysql';
    database.databaseMillix = root;
    const {code, body}      = await ask(setCache, 'POST', {p0: asked});
    config.DATABASE_ENGINE  = runEngine;
    assert.strictEqual(code, 200, JSON.stringify(body));
    const took = await current();
    assert.strictEqual(body.innodb_buffer_pool_size, took);
    assert.strictEqual(took % unit, 0);
    assert.ok(Math.abs(took - asked) < unit && took > original, `asked ${asked}, MySQL took ${took}`);
    // kept across restarts: in mysqld-auto.cnf
    const [kept] = await root.query('SELECT variable_value FROM performance_schema.persisted_variables WHERE variable_name = \'innodb_buffer_pool_size\'');
    assert.strictEqual(Number(kept.variable_value), took);
});

test('set_database_cache asks for a whole number of bytes', async() => {
    const before            = await current();
    config.DATABASE_ENGINE  = 'mysql';
    database.databaseMillix = pool;
    const answers           = [await ask(setCache, 'POST', {}), await ask(setCache, 'POST', {p0: 'big'}), await ask(setCache, 'POST', {p0: 0})];
    config.DATABASE_ENGINE  = runEngine;
    answers.forEach(({code}) => assert.strictEqual(code, 400));
    assert.strictEqual(await current(), before);
});

test('on SQLite: get answers {engine: "sqlite"} and nothing else; set changes nothing', async() => {
    const before           = await current();
    config.DATABASE_ENGINE = 'sqlite';
    const get              = await ask(getCache, 'GET', {});
    const set              = await ask(setCache, 'POST', {p0: original * 2});
    config.DATABASE_ENGINE = runEngine;
    assert.deepStrictEqual(get, {code: 200, body: {engine: 'sqlite'}});
    assert.strictEqual(set.code, 400);
    assert.strictEqual(await current(), before);
});
