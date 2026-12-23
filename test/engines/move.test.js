// The switch between SQLite and MySQL (database/move), both ways: with writes
// going on during the copy, killed at any moment, refused where it must be.
// It needs a MySQL server for tests:
//   MOVE_TEST_SERVER='{"socket": "/…/mysql.sock", "user": "millix", "database": "millix_move_test"}'
//   MOVE_TEST_PASSWORD_FILE=<file>
//   and, for the user who may not make triggers, MOVE_TEST_LIMITED_USER and
//   MOVE_TEST_LIMITED_PASSWORD_FILE
//   node --require ./test/setup.js --test --test-force-exit test/engines/move.test.js
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const {spawn}               = require('child_process');
const fs                    = require('fs');
const os                    = require('os');
const path                  = require('path');
const config                = require('../../core/config/config').default;
const choice                = require('../../core/config/database-choice').default;
const {DatabaseMove}        = require('../../database/move/move');
const {connectionOptions}   = require('../../database/mysql/pool');
const mysql                 = require('mysql2/promise');
const {make, digest, NODE, Random} = require('./move/ledger');

const SERVER = JSON.parse(process.env.MOVE_TEST_SERVER || 'null');
const ROWS   = Number(process.env.MOVE_TEST_ROWS) || 2500;
const skip   = SERVER ? false : 'MOVE_TEST_SERVER is not set';
const base   = fs.mkdtempSync(path.join(os.tmpdir(), 'millix-move-'));
const model  = path.join(base, 'model');
let number   = 0;

const read = file => JSON.parse(fs.readFileSync(path.join(file, 'database.json'), 'utf8'));

// a folder of its own for a test, with a ledger or empty, and a database name of its own on the server
function place(isEmpty) {
    const folder = path.join(base, `node${++number}`);
    fs.mkdirSync(path.join(folder, 'shard'), {recursive: true});
    if (!isEmpty) {
        fs.cpSync(model, folder, {recursive: true});
        const {execFileSync} = require('child_process');
        execFileSync('sqlite3', [path.join(folder, 'millix.sqlite'), `UPDATE shard SET schema_path = '${folder}/shard/'`]);
        fs.writeFileSync(path.join(folder, 'node.json'), '{}');
    }
    return {folder, server: {...SERVER, database: `${SERVER.database}_${process.pid}_${number}`}};
}

// one start of the stand-in node. resolves what it said
function start({folder, server}, to, {seed = 1, kill, killAt, whileStopped = false, user, passwordFile, smallTable} = {}) {
    return new Promise(resolve => {
        const child = spawn(process.execPath, ['--require', './test/setup.js', 'test/engines/move/node.js', folder, model, to || '', String(seed), String(whileStopped)], {
            env: {
                ...process.env,
                SMALL_TABLE       : String(smallTable || 500),
                TEST_SERVER       : JSON.stringify({...server, ...(user ? {user} : {})}),
                TEST_PASSWORD_FILE: passwordFile || process.env.MOVE_TEST_PASSWORD_FILE
            }
        });
        let said    = '';
        child.stdout.on('data', data => {
            said += data;
        });
        child.stderr.on('data', data => {
            said += data;
        });
        const timer = kill && setTimeout(() => child.kill('SIGKILL'), kill);
        // killed as soon as the switch is at a stage, or a moment after
        const watch = killAt && setInterval(() => {
            let kept;
            try {
                kept = read(folder);
            }
            catch (e) {
                return;
            }
            if (kept.move?.stage === killAt.stage) {
                clearInterval(watch);
                setTimeout(() => child.kill('SIGKILL'), killAt.after);
            }
        }, 1);
        child.on('exit', (code, signal) => {
            clearTimeout(timer);
            clearInterval(watch);
            resolve({said, code, signal});
        });
    });
}

// starts the node again until it is on the other database
async function switched(node, to, options = {}) {
    const log    = [];
    const stages = [];
    const random = new Random(options.seed || 7);
    for (let starts = 1; starts <= 60; starts++) {
        // left alone now and then: a switch whose end is cut off five times in a row is given up
        const isKilled = options.kills && starts <= options.kills && starts % 4 !== 0;
        const run      = await start(node, to, {...options, seed: starts, kill: isKilled ? 900 + random.next(2500) : undefined});
        log.push(`${run.said}(${run.code ?? run.signal})\n`);
        const file = path.join(node.folder, 'database.json');
        stages.push(fs.existsSync(file) ? read(node.folder).move?.stage || read(node.folder).engine : 'nothing');
        if (/^switched$/m.test(run.said)) {
            return {log: log.join('--\n'), starts, stages};
        }
        if (/^(failed|refused|broke)/m.test(run.said)) {
            throw new Error(log.join('--\n'));
        }
    }
    throw new Error(log.join('--\n'));
}

async function onServer({server, folder}, fn) {
    choice.folder     = folder;
    choice.kept       = {engine: 'sqlite', mysql: server};
    fs.copyFileSync(process.env.MOVE_TEST_PASSWORD_FILE, path.join(folder, 'database_password'));
    const connection  = await mysql.createConnection(connectionOptions(choice.connection('mysql'), undefined));
    try {
        return await fn(connection);
    }
    finally {
        await connection.end();
    }
}

const names = node => onServer(node, async connection => (await connection.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?', [`${node.server.database}%`]))[0].map(row => row.name));

async function same(node, engineA, engineB, mainB) {
    choice.folder = node.folder;
    choice.kept   = read(node.folder);
    assert.deepStrictEqual(await digest(engineB, node.folder, model, mainB), await digest(engineA, node.folder, model));
}

// what a switch notes in the source is gone from every file of the ledger
function isTidy(folder) {
    const {execFileSync} = require('child_process');
    for (const file of [path.join(folder, 'millix.sqlite'), ...fs.readdirSync(path.join(folder, 'shard')).filter(name => name.endsWith('.sqlite')).map(name => path.join(folder, 'shard', name))]) {
        assert.strictEqual(execFileSync('sqlite3', [file, 'SELECT count(*) FROM sqlite_master WHERE name LIKE \'database_move%\'']).toString().trim(), '0');
    }
}

const oldMain = node => path.join(node.folder, 'database_old', 'millix.sqlite');

before(async() => {
    config.DATABASE_CONNECTION.FOLDER = model;
    await make(model, ROWS);
});

after(async() => {
    if (SERVER) {
        await onServer({server: SERVER, folder: base}, async connection => {
            const [rows] = await connection.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?', [`${SERVER.database}\\_${process.pid}\\_%`]);
            for (const {name} of rows) {
                await connection.query(`DROP DATABASE \`${name}\``);
            }
        });
    }
    fs.rmSync(base, {recursive: true, force: true});
});

// the first of these tests: the server counts a filled table again within some
// seconds, but only after the tables the others leave it to count
test('the size of a ledger on the server is what it is now, not what MySQL noted before', {skip}, async() => {
    const node = place(true);
    await onServer(node, async connection => {
        const {database} = node.server;
        const noted      = async() => Number((await connection.query('SELECT SUM(data_length) AS size FROM information_schema.tables WHERE table_schema = ?', [database]))[0][0].size);
        await connection.query(`CREATE DATABASE \`${database}\``);
        await connection.query(`CREATE TABLE \`${database}\`.filled (id INT AUTO_INCREMENT PRIMARY KEY, content LONGTEXT)`);
        const empty = await noted();
        for (let i = 0; i < 40; i++) {
            await connection.query(`INSERT INTO \`${database}\`.filled (content) VALUES (REPEAT('x', 200000))`);
        }
        let size = 0;
        for (let waited = 0; size < 4000000 && waited < 30; waited++) {
            await new Promise(resolve => setTimeout(resolve, 1000));
            size = await new DatabaseMove().ledgerSize('mysql');
        }
        assert.ok(size >= 4000000, `${size}`);
        assert.strictEqual(await noted(), empty, 'MySQL still answers what it noted');
    });
});

test('to MySQL and back while the node writes: every row the same, the old copy put aside', {skip}, async t => {
    const node = place();
    const there = await switched(node, 'mysql');
    t.diagnostic(there.log.match(/writes \d+/g)?.join(', '));
    await same(node, 'mysql', 'sqlite', oldMain(node));
    const kept = read(node.folder);
    assert.strictEqual(kept.engine, 'mysql');
    assert.strictEqual(kept.old_copy.engine, 'sqlite');
    assert.ok(!kept.move && !kept.untidy && !kept.old_copy.is_untidy);
    assert.ok(!fs.existsSync(path.join(node.folder, 'millix.sqlite')), 'no old ledger where the node would open it');
    assert.ok(!JSON.stringify(kept).includes(fs.readFileSync(process.env.MOVE_TEST_PASSWORD_FILE, 'utf8').trim()), 'no password in the choice');
    assert.strictEqual(fs.statSync(path.join(node.folder, 'database_password')).mode & 0o777, 0o600);
    assert.ok(!there.log.includes(fs.readFileSync(process.env.MOVE_TEST_PASSWORD_FILE, 'utf8').trim()), 'no password in the log');

    const back = await switched(node, 'sqlite');
    t.diagnostic(back.log.match(/writes \d+/g)?.join(', '));
    await same(node, 'mysql', 'sqlite');
    assert.strictEqual(read(node.folder).engine, 'sqlite');
    assert.ok(!fs.existsSync(path.join(node.folder, 'database_old')), 'the copy before is replaced');
    assert.ok(!fs.existsSync(path.join(node.folder, 'database_move')));

    // and there again, over this node's own old copy
    await switched(node, 'mysql');
    await same(node, 'mysql', 'sqlite', oldMain(node));
});

test('killed again and again, both ways: nothing is lost', {skip}, async t => {
    const node = place();
    const there = await switched(node, 'mysql', {kills: 20});
    t.diagnostic(`${there.starts} starts: ${there.stages.join(' ')}`);
    await same(node, 'mysql', 'sqlite', oldMain(node));
    const back = await switched(node, 'sqlite', {kills: 20, seed: 11});
    t.diagnostic(`${back.starts} starts: ${back.stages.join(' ')}`);
    await same(node, 'mysql', 'sqlite');
});

test('a MySQL user who may not make triggers: refused with the command, copied with the node stopped when asked', {skip: skip || !process.env.MOVE_TEST_LIMITED_USER}, async() => {
    const node = place();
    const user = {user: process.env.MOVE_TEST_LIMITED_USER, passwordFile: process.env.MOVE_TEST_LIMITED_PASSWORD_FILE};
    await switched(node, 'mysql', user);
    await onServer(node, async connection => {
        for (const name of await names(node)) {
            await connection.query(`ANALYZE TABLE \`${name}\`.\`transaction\``);
        }
    });
    fs.copyFileSync(user.passwordFile, path.join(node.folder, 'database_password'));
    const refused = await start(node, 'sqlite', user);
    assert.match(refused.said, /^refused triggers .*log_bin_trust_function_creators/m);
    assert.strictEqual(read(node.folder).engine, 'mysql');
    await switched(node, 'sqlite', {...user, whileStopped: true});
    await same(node, 'mysql', 'sqlite');
});

test('another node\'s ledger, a wrong password and a server that is not there are refused, and nothing changes', {skip}, async() => {
    const other = place();
    await switched(other, 'mysql');
    const node = place();
    await onServer(other, connection => connection.query(`UPDATE \`${other.server.database}\`.database_move SET value = '"another node"' WHERE name = 'node'`));
    const taken = await start({...node, server: other.server}, 'mysql');
    assert.match(taken.said, /^refused taken /m);
    const wrong = path.join(base, 'wrong-password');
    fs.writeFileSync(wrong, 'not the password');
    assert.match((await start(node, 'mysql', {passwordFile: wrong})).said, /^refused refused /m);
    assert.match((await start({...node, server: {host: '127.0.0.1', port: 1, user: 'millix', database: 'millix'}}, 'mysql')).said, /^refused unreachable /m);
    assert.match((await start({...node, server: {host: 'no-such-host.invalid', user: 'millix'}}, 'mysql')).said, /^refused unreachable /m);
    assert.ok(!fs.existsSync(path.join(node.folder, 'database.json')), 'nothing was kept');
    assert.ok((await names(other)).length >= 3, 'the other ledger is still there');
});

test('the server the node was on answers again after the user went on with SQLite: the node goes back to that ledger, never over it', {skip}, async() => {
    const node = place();
    await switched(node, 'mysql');
    choice.folder = node.folder;
    choice.kept   = read(node.folder);
    choice.apply('mysql');
    const move   = new DatabaseMove();
    const before = await digest('mysql', node.folder, model);
    await move.useSqlite();
    config.DATABASE_ENGINE = 'sqlite';
    assert.strictEqual(read(node.folder).engine, 'sqlite');
    assert.deepStrictEqual(await digest('sqlite', node.folder, model), before, 'the old copy is the ledger again');
    const said = [await start(node, 'mysql', {seed: 3}), await start(node, '', {kill: 5000})];
    assert.match(said[1].said, /started on mysql/, said.map(run => run.said).join('--\n'));
    assert.strictEqual(read(node.folder).engine, 'mysql');
});

test('a first run asks nobody twice, and moves an empty ledger at once', {skip}, async() => {
    const folder = path.join(base, `node${++number}`);
    choice.load(folder);
    assert.deepStrictEqual(read(folder), {engine: 'sqlite', asked: false});
    choice.load(folder);
    assert.strictEqual(choice.kept.asked, false);
    const move = new DatabaseMove();
    config.DATABASE_ENGINE = 'sqlite';
    await move.start('sqlite', undefined, NODE);
    assert.strictEqual(read(folder).asked, true);
});

test('a switch cancelled, or given up, leaves the node on its ledger and nothing behind', {skip}, async() => {
    const node = place();
    // far enough to have triggers and a half made copy
    await start(node, 'mysql', {kill: 2500});
    choice.folder = node.folder;
    choice.kept   = read(node.folder);
    config.DATABASE_ENGINE = 'sqlite';
    assert.ok(choice.kept.move, 'a switch is under way');
    const move = new DatabaseMove();
    await move.cancel();
    const kept = read(node.folder);
    assert.ok(kept.engine === 'sqlite' && !kept.move && !kept.untidy, JSON.stringify(kept));
    assert.deepStrictEqual(await names(node), []);
    isTidy(node.folder);
});

test('killed at every stage of its own, both ways: nothing is lost', {skip}, async t => {
    const node = place();
    for (const [to, from] of [['mysql', 'sqlite'], ['sqlite', 'mysql']]) {
        const met = [];
        for (const [stage, ...moments] of [['preparing', 0, 40], ['copying', 0, 60, 200], ['indexing', 0, 30], ['checking', 0, 60], ['following', 0], ['ready', 0], ['finishing', 0, 40], ['placing', 0, 5]]) {
            for (const after of moments) {
                const {signal, said} = await start(node, to, {seed: met.length + 1, killAt: {stage, after}});
                assert.doesNotMatch(said, /^(failed|refused|broke)/m, `${stage} ${after}: ${said}`);
                signal && met.push(`${stage}+${after}`);
            }
        }
        t.diagnostic(`to ${to}, killed at ${met.join(' ')}`);
        if (read(node.folder).move) {
            await switched(node, to);
        }
        assert.strictEqual(read(node.folder).engine, to);
        to === 'mysql' ? await same(node, 'mysql', 'sqlite', oldMain(node)) : await same(node, 'sqlite', 'mysql');
    }
    isTidy(node.folder);
});

test('a switch that cannot be finished is given up at the fifth start, on the ledger as it was', {skip}, async() => {
    const node = place();
    for (let starts = 0; !fs.existsSync(path.join(node.folder, 'database.json')) || read(node.folder).move?.stage !== 'ready'; starts++) {
        assert.ok(starts < 10);
        await start(node, 'mysql');
    }
    const kept      = read(node.folder);
    kept.move.tries = 5;
    fs.writeFileSync(path.join(node.folder, 'database.json'), JSON.stringify(kept));
    const before    = await digest('sqlite', node.folder, model);
    assert.match((await start(node)).said, /started on sqlite[^]*failed failed The switch could not be finished/);
    assert.deepStrictEqual(await digest('sqlite', node.folder, model), before);
    assert.deepStrictEqual(await names(node), []);
    isTidy(node.folder);
});

test('a computer that lost its power copies again from the beginning; one switched off as it should goes on', {skip}, async() => {
    for (const clean of [false, true]) {
        const node = place();
        for (let starts = 0; !fs.existsSync(path.join(node.folder, 'database.json')) || read(node.folder).move?.stage !== 'ready'; starts++) {
            assert.ok(starts < 10);
            await start(node, 'mysql');
        }
        const kept      = read(node.folder);
        kept.move.boot -= 100000;
        kept.move.clean = clean;
        fs.writeFileSync(path.join(node.folder, 'database.json'), JSON.stringify(kept));
        const {said} = await start(node);
        assert.match(said, clean ? /started on mysql/ : /started on sqlite/);
        if (!clean) {
            // copied again beside the running node, to its end
            await switched(node, 'mysql');
        }
        await same(node, 'mysql', 'sqlite', oldMain(node));
    }
});
