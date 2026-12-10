// get_database_binary_log and set_database_binary_log (ticket node-142) on the
// test MySQL (run on the Starlink mini through ~/keel/rig/node-mysql.sh, which
// sets MILLIX_DATABASE_*): the read with its recommendation, every change
// refused to the node's user without the permission, turn_off answered with
// how (MySQL turns it off only at its start), the keep period set and put
// back, the files cleared, and the SQLite answer. MILLIX_TEST_ADMIN_USER (the
// test server's root) is the user with the permission.
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const {Pool}                = require('../../database/mysql/pool');
const config                = require('../../core/config/config').default;
const database              = require('../../database/database').default;
const binaryLog             = require('../../database/mysql/binary-log');
const getLog                = require('../../api/p9vUMD78z29o6AAX/index').default;
const setLog                = require('../../api/o3J1BG29TcfvYj8W/index').default;

const connection = {
    HOST         : process.env.MILLIX_DATABASE_HOST || '127.0.0.1',
    PORT         : parseInt(process.env.MILLIX_DATABASE_PORT) || 3306,
    SOCKET_PATH  : process.env.MILLIX_DATABASE_SOCKET,
    USER         : process.env.MILLIX_DATABASE_USER || 'millix',
    PASSWORD_FILE: process.env.MILLIX_DATABASE_PASSWORD_FILE
};
const admin      = !process.env.MILLIX_TEST_ADMIN_USER && 'MILLIX_TEST_ADMIN_USER not given';

let pool, root, runEngine, saved, expire;

// an endpoint's answer, run as the pool's user on the engine given
function ask(endpoint, method, parameters, as, engine = 'mysql') {
    config.DATABASE_ENGINE  = engine;
    database.databaseMillix = as;
    return new Promise(resolve => {
        const res = {
            code  : 200,
            status: code => (res.code = code, res),
            send  : body => resolve({code: res.code, body})
        };
        endpoint.handler(null, method === 'POST' ? {method, body: parameters} : {method, query: parameters}, res);
    }).finally(() => config.DATABASE_ENGINE = runEngine);
}

const files       = async() => (await root.query('SHOW BINARY LOGS')).map(r => Number(r.File_size));
const expireNow   = async() => Number((await pool.query('SELECT @@GLOBAL.binlog_expire_logs_seconds AS e'))[0].e);
const persisted   = async() => (await root.query('SELECT variable_value FROM performance_schema.persisted_variables WHERE variable_name = \'binlog_expire_logs_seconds\''))[0];

before(async() => {
    pool = new Pool(connection, undefined, undefined, {size: 1});
    if (!admin) {
        root = new Pool({
            ...connection,
            USER         : process.env.MILLIX_TEST_ADMIN_USER,
            PASSWORD_FILE: undefined,
            PASSWORD     : undefined
        }, undefined, undefined, {size: 1});
        expire = {
            value    : await expireNow(),
            persisted: await persisted()
        };
    }
    runEngine = config.DATABASE_ENGINE;
    saved     = database.databaseMillix;
});

after(async() => {
    config.DATABASE_ENGINE  = runEngine;
    database.databaseMillix = saved;
    if (root) {
        // the keep period as it was
        if (expire.persisted) {
            await root.query('SET PERSIST binlog_expire_logs_seconds = ?', [Number(expire.persisted.variable_value)]);
        }
        else {
            await root.query('SET GLOBAL binlog_expire_logs_seconds = ?', [expire.value]);
            await root.query('RESET PERSIST IF EXISTS binlog_expire_logs_seconds');
        }
        assert.strictEqual(await expireNow(), expire.value);
        await root.close();
    }
    await pool.close();
});

test('get on MySQL: on, its files\' size and count, how long they are kept, and the recommendation to turn it off', {skip: admin}, async() => {
    const {code, body} = await ask(getLog, 'GET', {}, root);
    const sizes        = await files();
    assert.strictEqual(code, 200, JSON.stringify(body));
    assert.strictEqual(body.engine, 'mysql');
    assert.strictEqual(body.binary_log, true);
    assert.strictEqual(body.binary_log_file_count, sizes.length);
    assert.ok(body.binary_log_size > 0 && body.binary_log_size <= sizes.reduce((a, b) => a + b, 0));
    assert.strictEqual(body.binlog_expire_logs_seconds, expire.value);
    assert.strictEqual(typeof body.binlog_expire_logs_auto_purge, 'boolean');
    assert.strictEqual(body.change_recommended, true);
    assert.match(body.reason, /Turn it off: nothing in the node uses it, and it grows by every write\./);
    assert.ok(body.reason.includes(binaryLog.MEANS));
    assert.match(body.reason, /whole MySQL server/);
});

test('get as the node\'s user, who may not see the files: no size, one sentence why, the recommendation still', async() => {
    const {code, body} = await ask(getLog, 'GET', {}, pool);
    assert.strictEqual(code, 200, JSON.stringify(body));
    assert.strictEqual(body.binary_log, true);
    assert.strictEqual(body.binary_log_size, null);
    assert.strictEqual(body.binary_log_file_count, null);
    assert.ok(body.reason.includes(binaryLog.REFUSED.files));
    assert.strictEqual(body.change_recommended, true);
});

test('turn_off: MySQL turns it off only at its start; the answer says how and nothing changes', async() => {
    for (const as of [pool, root].filter(Boolean)) {
        const {code, body} = await ask(setLog, 'POST', {p0: 'turn_off'}, as);
        assert.strictEqual(code, 200, JSON.stringify(body));
        assert.strictEqual(body.done, false);
        assert.strictEqual(body.restart_needed, true);
        assert.strictEqual(body.message, binaryLog.TURN_OFF_MESSAGE);
        assert.strictEqual(Number((await pool.query('SELECT @@GLOBAL.log_bin AS b'))[0].b), 1);
    }
    // the why: no statement can turn it off or keep it off
    if (root) {
        await assert.rejects(root.query('SET PERSIST_ONLY log_bin = OFF'), /non persistent read only variable/);
    }
});

test('purge and expire refused to the node\'s user: one sentence each, nothing changed', async() => {
    const before = root ? await files() : null;
    const value  = await expireNow();
    const purge  = await ask(setLog, 'POST', {p0: 'purge'}, pool);
    assert.strictEqual(purge.code, 403, JSON.stringify(purge.body));
    assert.strictEqual(purge.body.api_message, binaryLog.REFUSED.purge);
    const exp = await ask(setLog, 'POST', {p0: 'expire', p1: 3600}, pool);
    assert.strictEqual(exp.code, 403, JSON.stringify(exp.body));
    assert.strictEqual(exp.body.api_message, binaryLog.REFUSED.expire);
    assert.strictEqual(await expireNow(), value);
    if (root) {
        assert.ok((await files()).length >= before.length);
    }
});

test('expire: the keep period set live and kept across restarts; answers what MySQL took', {skip: admin}, async() => {
    const {code, body} = await ask(setLog, 'POST', {p0: 'expire', p1: 86400}, root);
    assert.strictEqual(code, 200, JSON.stringify(body));
    assert.strictEqual(body.binlog_expire_logs_seconds, 86400);
    assert.strictEqual(await expireNow(), 86400);
    assert.strictEqual(Number((await persisted()).variable_value), 86400);
    assert.match(body.message, /keeps the binary log's files 1 day;/);
});

test('purge: clears the files it holds; answers the size and files before and after', {skip: admin}, async() => {
    const before       = await files();
    const {code, body} = await ask(setLog, 'POST', {p0: 'purge'}, root);
    const now          = await files();
    assert.strictEqual(code, 200, JSON.stringify(body));
    assert.strictEqual(body.done, true);
    assert.ok(body.binary_log_file_count_before >= before.length);
    assert.ok(body.binary_log_size_before > 0);
    assert.strictEqual(body.binary_log_file_count, 1);
    assert.strictEqual(now.length, 1);
    assert.ok(body.binary_log_size < body.binary_log_size_before);
    assert.match(body.message, /MySQL cleared \d+ files of the binary log/);
});

test('set asks for one known action and a whole number of seconds for expire', async() => {
    const value   = await expireNow();
    const answers = [
        await ask(setLog, 'POST', {}, pool),
        await ask(setLog, 'POST', {p0: 'delete'}, pool),
        await ask(setLog, 'POST', {p0: 'expire'}, pool),
        await ask(setLog, 'POST', {p0: 'expire', p1: -1}, pool),
        await ask(setLog, 'POST', {p0: 'expire', p1: 'week'}, pool)
    ];
    answers.forEach(({code}) => assert.strictEqual(code, 400));
    assert.strictEqual(await expireNow(), value);
});

test('on SQLite: get answers {engine: "sqlite"} and nothing else; set changes nothing', async() => {
    const value = await expireNow();
    const get   = await ask(getLog, 'GET', {}, pool, 'sqlite');
    const set   = await ask(setLog, 'POST', {p0: 'expire', p1: 60}, pool, 'sqlite');
    assert.deepStrictEqual(get, {code: 200, body: {engine: 'sqlite'}});
    assert.strictEqual(set.code, 400);
    assert.strictEqual(await expireNow(), value);
});
