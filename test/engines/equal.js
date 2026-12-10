// The test of every MySQL statement: a repository method gives the same
// answer, or leaves the same rows, on SQLite and on MySQL.
//
//   await equal('transaction', 'getWalletBalance', key, true)
//   await equal({name: 'transaction', shard: 'shard_zero'}, 'getFreeOutput', key)
//   await sameAfter('transaction', 'updateTransactionAsStable', [id], ['transaction', 'transaction_output'])
//
// Each call runs on a fresh copy of the run's fixture (test/engines/fixture.js)
// on each engine, so one case cannot change another: a node's database
// started on the copy (database.initialize), the method called on its
// repository, the copies dropped after. A repository is named as
// database.getRepository names it; 'transaction' is the genesis shard's
// unless shard names another ('shard_zero' or a shard id).
//
// Answers are compared deeply: rows sorted, keys sorted, numbers (and
// numbers MySQL gives as text, such as a SUM) compared as numbers.
// babel and the test configuration, also when a test runs with plain node --test
require('../setup');
const assert            = require('node:assert');
const crypto            = require('crypto');
const fs                = require('fs');
const os                = require('os');
const path              = require('path');
const sqlite3           = require('sqlite3');
const configModule      = require('../../core/config/config');
const repositories      = require('../../database/repositories/repositories');
const {Pool: MysqlPool} = require('../../database/mysql/pool');
const {fixture, dropDatabases, ROW_CURSOR_TABLES} = require('./fixture');

const config        = configModule.default;
const SQLITE_THROWS = /SQLite statement sent to MySQL/;

// MILLIX_SQL_LOG gathers only the statements the repository sends on MySQL
// while its method runs, never the fixture's, the copies' or the start's:
// scripts/mysql/explain-check.js reads what it gathered
const SQL_LOG = process.env.MILLIX_SQL_LOG;
delete process.env.MILLIX_SQL_LOG;

// ---- the reads a start makes that their lanes have not yet written for
// MySQL: while a copy starts (and only then) the MySQL side answers them as
// the SQLite side of the same copy does; once a lane writes one, its own
// statement runs ----

let starting = null;

function untilWritten(prototype, method, answer) {
    const written     = prototype[method];
    prototype[method] = function(...args) {
        const fallBack = err => {
            if (starting && SQLITE_THROWS.test(err && (err.message || err))) {
                return answer.call(this, starting, ...args);
            }
            throw err;
        };
        try {
            return Promise.resolve(written.apply(this, args)).catch(fallBack);
        }
        catch (err) {
            return Promise.resolve(fallBack(err));
        }
    };
}

untilWritten(repositories.Shard.prototype, 'listShard', sqlite => sqlite.getRepository('shard').listShard());
untilWritten(repositories.Shard.prototype, 'addShard', () => undefined);
untilWritten(repositories.Normalization.prototype, 'load', function(sqlite) {
    const loaded = sqlite.getRepository('normalization');
    this.entries = {...loaded.entries};
    this.types   = {...loaded.types};
});
untilWritten(repositories.Address.prototype, 'loadAddressVersion', function(sqlite) {
    const loaded             = sqlite.getRepository('address');
    this.addressVersionList  = loaded.addressVersionList.map(version => ({...version}));
    this.supportedVersionSet = new Set(loaded.supportedVersionSet);
});

// ---- fresh copies of the fixture ----

function withEngine(engine, fn) {
    const saved = {
        engine  : config.DATABASE_ENGINE,
        folder  : config.DATABASE_CONNECTION.FOLDER,
        database: config.DATABASE_CONNECTION.DATABASE
    };
    configModule.setDatabaseEngine(config, engine);
    const restore = () => {
        configModule.setDatabaseEngine(config, saved.engine);
        config.DATABASE_CONNECTION.FOLDER   = saved.folder;
        config.DATABASE_CONNECTION.DATABASE = saved.database;
    };
    return Promise.resolve().then(fn).finally(restore);
}

async function copySqlite(made) {
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'millix-equal-'));
    fs.mkdirSync(path.join(folder, 'shard'));
    fs.copyFileSync(made.sqlite.main, path.join(folder, path.basename(made.sqlite.main)));
    fs.copyFileSync(made.sqlite.jobEngine, path.join(folder, path.basename(made.sqlite.jobEngine)));
    for (const file of Object.values(made.sqlite.shards)) {
        fs.copyFileSync(file, path.join(folder, 'shard', path.basename(file)));
    }
    // the shard rows name the fixture's folder: the copy's shards are its own
    const database = new sqlite3.Database(path.join(folder, path.basename(made.sqlite.main)));
    await new Promise((resolve, reject) => database.run('UPDATE shard SET schema_path = ?', [path.join(folder, 'shard') + '/'], err => err ? reject(err) : resolve()));
    await new Promise(resolve => database.close(() => resolve()));
    return folder;
}

async function copyMysql(made) {
    const name   = `millix_fx_${Math.floor(Date.now() / 1000)}_${crypto.randomBytes(3).toString('hex')}`;
    const pairs  = [[made.mysql.main, name], [made.mysql.jobEngine, `${name}_job_engine`]];
    for (const source of Object.values(made.mysql.shards)) {
        pairs.push([source, name + source.substring(made.mysql.main.length)]);
    }
    const admin = new MysqlPool(config.DATABASE_CONNECTION, undefined, undefined, {size: 1});
    try {
        for (const [source, target] of pairs) {
            await admin.query(`CREATE DATABASE \`${target}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
            for (const {table} of await admin.query('SELECT table_name AS `table` FROM information_schema.tables WHERE table_schema = ?', [source])) {
                await admin.query(`CREATE TABLE \`${target}\`.\`${table}\` LIKE \`${source}\`.\`${table}\``);
                await admin.query(`INSERT INTO \`${target}\`.\`${table}\` SELECT * FROM \`${source}\`.\`${table}\``);
            }
        }
    }
    finally {
        await admin.close();
    }
    return name;
}

function closeDatabase(database) {
    const pools = [database.databaseMillix, database.databaseJobEngine];
    for (const [shardID, shard] of Object.entries(database.shards || {})) {
        if (shardID !== 'shard_zero') {
            pools.push(shard.database);
        }
    }
    return Promise.all(pools.filter(Boolean).map(pool => new Promise(resolve => pool.close(() => resolve()))));
}

/**
 * a node's database started on a fresh copy of the fixture on each engine;
 * fn(side) runs with that engine set, for each side in turn
 */
async function onCopies(fn) {
    const made          = await fixture();
    const {Database}    = require('../../database/database');
    const sqliteFolder  = await copySqlite(made);
    const mysqlFolder   = fs.mkdtempSync(path.join(os.tmpdir(), 'millix-equal-'));
    let mysqlName       = null;
    const sides         = {};
    try {
        await withEngine('sqlite', async() => {
            config.DATABASE_CONNECTION.FOLDER = sqliteFolder + '/';
            sides.sqlite                      = new Database();
            await sides.sqlite.initialize();
        });
        await withEngine('mysql', async() => {
            mysqlName                           = await copyMysql(made);
            config.DATABASE_CONNECTION.FOLDER   = mysqlFolder + '/';
            config.DATABASE_CONNECTION.DATABASE = mysqlName;
            sides.mysql                         = new Database();
            starting                            = sides.sqlite;
            try {
                await sides.mysql.initialize();
            }
            finally {
                starting = null;
            }
        });
        const results = {};
        for (const engine of ['sqlite', 'mysql']) {
            await withEngine(engine, async() => {
                if (engine === 'mysql') {
                    config.DATABASE_CONNECTION.DATABASE = mysqlName;
                }
                results[engine] = await fn(sides[engine], engine, made);
            });
        }
        return results;
    }
    finally {
        for (const side of Object.values(sides)) {
            await closeDatabase(side);
        }
        if (mysqlName) {
            await dropDatabases([mysqlName]);
        }
        fs.rmSync(sqliteFolder, {recursive: true, force: true});
        fs.rmSync(mysqlFolder, {recursive: true, force: true});
    }
}

function repositoryOf(database, repository, made) {
    const {name, shard} = typeof repository === 'string' ? {name: repository} : repository;
    if (database.shardRepositories.has(name)) {
        const repositoryShard = database.getShard(shard || made.ledger.shardID);
        if (!repositoryShard) {
            throw new Error(`no shard ${shard || made.ledger.shardID}`);
        }
        return repositoryShard.getRepository(name);
    }
    const found = database.getRepository(name);
    if (!found) {
        throw new Error(`no repository ${name}`);
    }
    return found;
}

async function call(target, method, args, engine) {
    if (typeof target[method] !== 'function') {
        throw new Error(`${target.constructor.name} has no method ${method}`);
    }
    if (engine === 'mysql' && SQL_LOG) {
        process.env.MILLIX_SQL_LOG = SQL_LOG;
    }
    try {
        return await target[method](...args);
    }
    catch (err) {
        const error = new Error(`${engine}: ${target.constructor.name}.${method} failed: ${err && (err.message || err)}`);
        error.cause = err;
        throw error;
    }
    finally {
        delete process.env.MILLIX_SQL_LOG;
    }
}

// ---- comparing ----

const NUMBER = /^-?\d+(\.\d+)?$/;

/**
 * an answer in one form for both engines: numbers as numbers (a bigint or
 * a number MySQL gives as text), objects with their keys sorted, rows sorted
 */
function normalize(value) {
    if (typeof value === 'bigint') {
        return Number(value);
    }
    if (typeof value === 'string' && NUMBER.test(value) && value.length < 16) {
        return Number(value);
    }
    if (Buffer.isBuffer(value)) {
        return value.toString('hex');
    }
    if (value instanceof Date) {
        return value.toISOString();
    }
    if (value instanceof Set) {
        return normalize([...value]);
    }
    if (value instanceof Map) {
        return normalize(Object.fromEntries(value));
    }
    if (Array.isArray(value)) {
        return value.map(normalize).sort((a, b) => {
            const x = JSON.stringify(a), y = JSON.stringify(b);
            return x < y ? -1 : x > y ? 1 : 0;
        });
    }
    if (value && typeof value === 'object') {
        const out = {};
        for (const key of Object.keys(value).sort()) {
            out[key] = normalize(value[key]);
        }
        return out;
    }
    return value;
}

/**
 * fails unless repository.method(...args) answers the same on both engines;
 * resolves the answer
 */
async function equal(repository, method, ...args) {
    const answers = await onCopies((database, engine, made) => call(repositoryOf(database, repository, made), method, args, engine));
    assert.deepStrictEqual(normalize(answers.mysql), normalize(answers.sqlite), `${typeof repository === 'string' ? repository : repository.name}.${method} answers differently on MySQL`);
    return answers.sqlite;
}

// a table whose rowid the API hands out as a cursor: on MySQL its row_cursor
// column, compared with SQLite's rowid
function readRows(target, table, engine) {
    if (engine === 'mysql') {
        return target.database.query(`SELECT * FROM \`${table}\``);
    }
    const select = ROW_CURSOR_TABLES.includes(table) ? 'rowid AS row_cursor, *' : '*';
    return new Promise((resolve, reject) => target.database.all(`SELECT ${select} FROM \`${table}\``, (err, rows) => err ? reject(err instanceof Error ? err : new Error(err.message || err)) : resolve(rows)));
}

/**
 * fails unless repository.method(...args), a writing method, leaves the same
 * rows on both engines in each of tables (in the database that holds the
 * repository's tables); resolves the rows
 */
async function sameAfter(repository, method, args, tables) {
    const rows = await onCopies(async(database, engine, made) => {
        const target = repositoryOf(database, repository, made);
        await call(target, method, args, engine);
        const result = {};
        for (const table of tables) {
            result[table] = (await readRows(target, table, engine)).map(row => ({...row}));
        }
        return result;
    });
    for (const table of tables) {
        assert.deepStrictEqual(normalize(rows.mysql[table]), normalize(rows.sqlite[table]), `${typeof repository === 'string' ? repository : repository.name}.${method} leaves ${table} differently on MySQL`);
    }
    return rows.sqlite;
}

module.exports = {
    ROW_CURSOR_TABLES,
    equal,
    sameAfter,
    normalize,
    fixture,
    // a test that needs two nodes' databases open at once (cloud sync)
    withEngine,
    copySqlite,
    copyMysql,
    closeDatabase
};
