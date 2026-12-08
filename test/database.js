// the databases of the tests, on the engine the tests run with
// (MILLIX_DATABASE_ENGINE): SQLite in memory as before, or, on the enterprise
// version's engine, a MySQL database of its own on the server the
// MILLIX_DATABASE_* settings name, dropped when the test is over.
import {after} from 'node:test';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import mysql from 'mysql2';
import sqlite3 from 'sqlite3';
import config from '../core/config/config';
import {mainDatabaseName, readPasswordFile} from '../database/engine';
import {connectionOptions, Pool as MysqlPool} from '../database/mysql/pool';

export const isMysql = config.DATABASE_ENGINE === 'mysql';

const SCRIPT = {
    main : {
        sqlite: 'initialize-millix-sqlite3.sql',
        mysql : 'initialize-millix-mysql.sql'
    },
    shard: {
        sqlite: 'initialize-millix-shard-sqlite3.sql',
        mysql : 'initialize-millix-shard-mysql.sql'
    }
};

const scriptPath = file => path.join(__dirname, '..', 'scripts', file);

function dropDatabase(name) {
    const admin = mysql.createConnection(connectionOptions(config.DATABASE_CONNECTION, undefined));
    return new Promise(resolve => admin.query(`DROP DATABASE IF EXISTS ${mysql.escapeId(name)}`, () => admin.end(() => resolve())));
}

// the MySQL databases this test file opened and has not dropped yet. a test
// that never closes its database (SQLite's in memory just goes away) leaves
// it to the hook below, which runs when the file's tests are over.
const opened = new Map();
after(() => Promise.all([...opened.values()].map(close => close())));

// a run that was killed leaves its databases behind: the next run drops the
// test databases made more than STALE_SECONDS ago. their names carry the
// time they were made at.
const STALE_SECONDS = 1800;
let swept           = null;

function sweepStaleDatabases() {
    if (swept) {
        return swept;
    }
    const admin  = mysql.createConnection(connectionOptions(config.DATABASE_CONNECTION, undefined));
    const prefix = `${mainDatabaseName()}_t_`;
    swept        = new Promise(resolve => admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?', [prefix.replace(/_/g, '\\_') + '%'], (error, rows) => {
        const now   = Math.floor(Date.now() / 1000);
        const stale = error ? [] : rows.map(row => row.name).filter(name => {
            const madeAt = parseInt(name.substring(prefix.length).split('_')[0]);
            return !(now - madeAt < STALE_SECONDS);
        });
        const dropNext = () => stale.length === 0 ? admin.end(() => resolve()) : admin.query(`DROP DATABASE IF EXISTS ${mysql.escapeId(stale.pop())}`, dropNext);
        dropNext();
    }));
    return swept;
}

/**
 * a new database for one test.
 *
 * schema: 'main' or 'shard', the node's own schema of that name, or
 * {sqlite}: the test's own small tables in SQLite's words, which MySQL is
 * given with its own names for the same types (testTables), or
 * {sqlite, mysqlSchema: 'main' | 'shard', mysql}: the test's own tables on
 * SQLite and the node's whole schema on MySQL, then the statements of mysql.
 *
 * answers what the repositories are given: on SQLite the sqlite3 connection,
 * on MySQL the node's MySQL pool. both have run, get, all, exec, close.
 * t, when given, closes it after the test.
 */
export async function openTestDatabase(t, schema, {shardZero} = {}) {
    let database;
    if (!isMysql) {
        const sql = typeof schema === 'string' ? fs.readFileSync(scriptPath(SCRIPT[schema].sqlite), 'utf8') : schema.sqlite;
        database  = new sqlite3.Database(':memory:');
        await new Promise((resolve, reject) => database.exec(sql, error => error ? reject(error) : resolve()));
        database.closeTestDatabase = () => new Promise((resolve, reject) => database.close(error => error ? reject(error) : resolve()));
    }
    else {
        readPasswordFile();
        await sweepStaleDatabases();
        const name       = `${mainDatabaseName()}_t_${Math.floor(Date.now() / 1000)}_${crypto.randomBytes(6).toString('hex')}`;
        const schemaName = typeof schema === 'string' ? schema : schema.mysqlSchema;
        const directory  = fs.mkdtempSync(path.join(require('os').tmpdir(), 'millix-test-schema-'));
        const initScript = path.join(directory, 'init.sql');
        fs.writeFileSync(initScript, schemaName ? fs.readFileSync(scriptPath(SCRIPT[schemaName].mysql), 'utf8') : 'CREATE TABLE IF NOT EXISTS schema_information (`key` VARCHAR(255) PRIMARY KEY, `value` TEXT);');
        database = new MysqlPool(config.DATABASE_CONNECTION, name, initScript, {
            size               : 4,
            shardZero          : shardZero ? shardZero.databaseName : undefined,
            // the node's own schema comes with the node's procedures
            procedureScriptFile: schemaName ? path.join(__dirname, '..', config.DATABASE_CONNECTION.SCRIPT_PROCEDURE) : undefined,
            procedureVersion   : config.DATABASE_CONNECTION.PROCEDURE_VERSION
        });
        try {
            await database.initialize();
            const own = typeof schema === 'string' ? undefined : schema.mysql || (!schemaName && testTables(schema.sqlite));
            if (own && own.trim()) {
                await new Promise((resolve, reject) => database.execNative(own, error => error ? reject(error) : resolve()));
            }
        }
        finally {
            fs.rmSync(directory, {
                recursive: true,
                force    : true
            });
        }
        database.closeTestDatabase = () => {
            if (!opened.delete(name)) {
                return Promise.resolve();
            }
            return new Promise(resolve => database.close(() => resolve())).then(() => dropDatabase(name));
        };
        opened.set(name, database.closeTestDatabase);
    }
    if (t) {
        t.after(() => database.closeTestDatabase());
    }
    return database;
}

/**
 * a test's own small tables and rows, written for SQLite, in MySQL's words:
 * a text column that is a key needs a length there, and "transaction" is a
 * reserved word that MySQL quotes with backticks
 */
export function testTables(sql) {
    if (/\bTRIGGER\b/i.test(sql)) {
        throw new Error('a trigger is written for each engine: execEngine');
    }
    return sql.replace(/"transaction"/g, '`transaction`')
              .replace(/\bTEXT\b/g, 'VARCHAR(255)')
              .replace(/\bINTEGER\b/g, 'BIGINT');
}

/**
 * runs the statements written for the engine the tests run with (a trigger,
 * which the two engines write differently)
 */
export function execEngine(database, sqlite, mysqlSQL) {
    return new Promise((resolve, reject) => isMysql ? database.execNative(mysqlSQL, error => error ? reject(error) : resolve())
                                                    : database.exec(sqlite, error => error ? reject(error) : resolve()));
}

/**
 * a statement in the words of the engine the tests run with, where the
 * two have no common form
 */
export function engineSQL(sqlite, mysqlSQL) {
    return isMysql ? mysqlSQL : sqlite;
}
