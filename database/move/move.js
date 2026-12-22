// The switch between the node's two database engines, with its ledger moved
// along, both ways (SQLite → MySQL and MySQL → SQLite).
//
// The node goes on running while its large tables are copied. A trigger on
// each of them notes the key of every row that changes in the meantime, and
// those rows are brought over after the copy. Then the node ends itself to be
// started again, and before that start opens a database it brings over the
// last changes and the small tables, compares the two sides and takes the new
// engine. The choice kept in the data folder (core/config/database-choice.js)
// is written with the new engine as the last step: a stop or a failure at any
// moment before it leaves the node on the engine it had, whose rows a switch
// never changes. The stages, kept with the choice:
//   preparing   the target's empty databases are made
//   copying     the large tables, beside the running node
//   indexing    the target's indexes
//   checking    every copied row compared with its source
//   following   the rows changed meanwhile, and each table's row count
//   ready       the node ends itself, to finish at its next start
//   finishing   the last changes, the small tables, a comparison
//   placing     the target made ready to be opened
//   failed      with its reason; the node is on the engine it had
//
// The database left behind stays as it was at the switch (the old copy) until
// the user deletes it or another switch replaces it. Only a finished switch
// makes an old copy: a ledger that was in use when its server went away is
// never copied over, the node goes back to it as it is.
import fs from 'fs';
import os from 'os';
import path from 'path';
import sqlite3 from 'sqlite3';
import {execFile, execFileSync} from 'child_process';
import {Worker} from 'worker_threads';
import choice from '../../core/config/database-choice';
import config from '../../core/config/config';
import console from '../../core/console';
import Migration from '../../scripts/migration/migration';
import {Database} from '../database';
import {jobEngineDatabaseName, mainDatabaseName, readPasswordFile, shardDatabaseName} from '../engine';
import {connectionOptions, Pool as MysqlPool} from '../mysql/pool';
import {Pool as SqlitePool} from '../pool/pool';
import Schema from '../repositories/schema';

const CHANGE_TABLE   = 'database_move_change';
const PROGRESS_TABLE = 'database_move_progress';
const MARK_TABLE     = 'database_move';
const MOVE_FOLDER    = 'database_move';
const OLD_FOLDER     = 'database_old';
// a table of at most this many rows is copied while the node is stopped: it
// takes seconds, and needs no triggers
const SMALL_TABLE    = 50000;
// changes left when the node is stopped for the last of them
const FOLLOWED       = 2000;
const ROUNDS         = 200;
// tables copied at once: few beside a running node, whose own reads share
// the threads SQLite works on
const TABLES_RUNNING = 2;
const TABLES_STOPPED = 4;
// a statement that waits for a table's lock holds up every later one on that
// table: it waits this long (seconds), then tries again
const LOCK_WAIT      = 2;
const LOCK_TRIES     = 60;
// a server that does not answer is asked again before the switch is given up
const RETRY_WAIT     = 10000;
const RETRIES        = 60;
// finishing is tried this often, in as many starts
const FINISH_TRIES   = 5;
const PROCESS_WAIT   = 60000;
const FREE_LEFT      = 2e9;
const FREE_CHECK     = 30000;
// a server on this computer writes each row twice: its table and its binary log
const LOCAL_SERVER_ROOM = 2.5;
export const MYSQL_VERSION_MIN = [8, 0, 19];

const TRIGGERS_REFUSED = 'The MySQL server lets this user follow the changes of a running node once its administrator has run: SET PERSIST log_bin_trust_function_creators = 1';

export class DatabaseMoveError extends Error {
    constructor(reason, message) {
        super(message);
        this.reason = reason;
    }
}

const quoted = name => `\`${name}\``;

// SQLite in this thread, for the few statements around a copy
async function withSqlite(file, mode, fn) {
    const database = await new Promise((resolve, reject) => {
        const opened = new sqlite3.Database(file, mode, err => err ? reject(new Error(`${file}: ${err.message}`)) : resolve(opened));
    });
    database.configure('busyTimeout', 60000);
    const promised = method => (sql, parameters = []) => new Promise((resolve, reject) => database[method](sql, parameters, (err, rows) => err ? reject(err) : resolve(rows)));
    try {
        return await fn({
            all : promised('all'),
            run : promised('run'),
            exec: sql => new Promise((resolve, reject) => database.exec(sql, err => err ? reject(err) : resolve()))
        });
    }
    finally {
        await new Promise(resolve => database.close(() => resolve()));
    }
}

async function withMysql(connection, databaseName, fn) {
    readPasswordFile(connection);
    const pool = new MysqlPool(connection, databaseName, undefined, {size: 1});
    try {
        return await fn(pool);
    }
    finally {
        await pool.close();
    }
}

// MySQL answers a table's size and row count as it last noted them, up to a day
// ago: from here on this connection reads them as they are
const readsNow = pool => pool.query('SET SESSION information_schema_stats_expiry = 0');

const mysqlDatabases = pool => pool.query('SELECT schema_name AS name FROM information_schema.schemata').then(rows => rows.map(row => row.name));

/**
 * what a MySQL error says, for the user: one sentence
 */
export function mysqlReason(error, connection) {
    const at = connection.SOCKET_PATH || `${connection.HOST}:${connection.PORT}`;
    switch (error.code) {
        case 'ECONNREFUSED':
        case 'ENOENT':
            return ['unreachable', `No MySQL server answers at ${at}.`];
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
            return ['unreachable', `There is no server named ${connection.HOST}.`];
        case 'ETIMEDOUT':
        case 'EHOSTUNREACH':
        case 'ENETUNREACH':
        case 'ECONNRESET':
        case 'EPIPE':
        case 'PROTOCOL_CONNECTION_LOST':
        case 'ER_SERVER_SHUTDOWN':
        case 'ER_CON_COUNT_ERROR':
            return ['unreachable', `The MySQL server at ${at} does not answer.`];
        case 'ER_ACCESS_DENIED_ERROR':
        case 'ER_NOT_SUPPORTED_AUTH_MODE':
            return ['refused', 'The MySQL server refused this user and password.'];
        case 'ER_DBACCESS_DENIED_ERROR':
        case 'ER_TABLEACCESS_DENIED_ERROR':
        case 'ER_SPECIFIC_ACCESS_DENIED_ERROR':
        case 'ER_CMDACCESS_DENIED_ERROR':
            return ['not_allowed', `This MySQL user may not make the databases ${mainDatabaseName(connection)}…`];
        case 'ER_BINLOG_CREATE_ROUTINE_NEED_SUPER':
            return ['triggers', TRIGGERS_REFUSED];
        case 'ER_RECORD_FILE_FULL':
        case 'ER_DISK_FULL':
        case 'ER_DISK_FULL_NOWAIT':
            return ['full', 'The MySQL server has no room left.'];
        default:
            return ['failed', error.sqlMessage || error.message];
    }
}

/**
 * the copying thread, asked one thing at a time or several at once
 */
class CopyWorker {
    constructor() {
        this.worker  = new Worker(new URL('./copy-worker.mjs', import.meta.url));
        this.waiting = new Map();
        this.number  = 0;
        this.worker.on('message', ({id, result, error, progress}) => {
            const asked = this.waiting.get(id);
            if (!asked) {
                return;
            }
            if (progress !== undefined) {
                return asked.progressed && asked.progressed(progress);
            }
            this.waiting.delete(id);
            error ? asked.reject(Object.assign(new Error(error.message), {code: error.code})) : asked.resolve(result);
        });
        const ended = error => {
            this.ended = error;
            for (const asked of this.waiting.values()) {
                asked.reject(error);
            }
            this.waiting.clear();
        };
        this.worker.on('error', ended);
        this.worker.on('exit', () => ended(this.ended || new DatabaseMoveError('stopped', 'the copy was stopped')));
    }

    ask(action, data, progressed) {
        if (this.ended) {
            return Promise.reject(this.ended);
        }
        return new Promise((resolve, reject) => {
            const id = ++this.number;
            this.waiting.set(id, {resolve, reject, progressed});
            this.worker.postMessage({id, action, data});
        });
    }

    stop() {
        return this.worker.terminate();
    }
}

const wait = time => new Promise(resolve => setTimeout(resolve, time));

// an ended process is still listed, in the state Z, until the one that started
// it asks how it ended. Tangled does not ask as long as it runs
const isLeftover = pid => {
    try {
        const state = process.platform === 'linux' ? fs.readFileSync(`/proc/${pid}/stat`, 'utf8').split(') ').pop()
                                                   : execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], {encoding: 'utf8'});
        return state.trim().startsWith('Z');
    }
    catch (error) {
        return false;
    }
};

export const isRunning = pid => {
    try {
        process.kill(pid, 0);
    }
    catch (error) {
        return error.code === 'EPERM';
    }
    // Windows lists none that has ended
    return process.platform === 'win32' || !isLeftover(pid);
};

// when this computer was started (seconds). it moves a little when the clock is set
const startedAt        = () => Math.round(Date.now() / 1000 - os.uptime());
const isSameStart      = (a, b) => Math.abs(a - b) < 300;
const isThisComputer   = connection => !!connection.SOCKET_PATH || ['127.0.0.1', 'localhost', '::1'].includes(connection.HOST);

// the free bytes of the drive a folder is on, or null where it cannot be told
function freeSpace(folder) {
    return new Promise(resolve => {
        if (os.platform() === 'win32') {
            return resolve(null);
        }
        execFile('df', ['-Pk', folder], (error, out) => {
            const free = error ? NaN : Number(out.trim().split('\n').pop().split(/\s+/)[3]) * 1024;
            resolve(Number.isFinite(free) ? free : null);
        });
    });
}

async function several(list, atOnce, fn) {
    const left = [...list];
    await Promise.all(Array.from({length: Math.min(atOnce, left.length)}, async() => {
        while (left.length > 0) {
            await fn(left.shift());
        }
    }));
}

export class DatabaseMove {
    constructor() {
        this.worker      = null;
        this.pairs       = [];
        this.progress    = null;
        this.running     = null;
        this.interrupted = null;
        this.smallTable  = SMALL_TABLE;
        // ends the node so that it is started again. index.js sets it where
        // something starts the node again (a pid file); elsewhere the switch
        // waits for the next start
        this.restart     = () => console.log('[database-move] start the node again to finish the switch');
    }

    get record() {
        return choice.kept.move || null;
    }

    // a switch the user asked for that is not finished or given up
    get isMoving() {
        return !!this.record && this.record.stage !== 'failed';
    }

    _stage(stage, changes = {}) {
        this._goOn();
        choice.update({move: {...this.record, ...changes, stage}});
        console.log('[database-move]', this.record.from, 'to', this.record.to, stage);
    }

    // a cancelled switch and a node that is ending stop at the next step
    _goOn() {
        if (this.interrupted) {
            throw new DatabaseMoveError('stopped', 'the copy was stopped');
        }
    }

    get _moveFolder() {
        return path.join(choice.folder, MOVE_FOLDER);
    }

    get _oldFolder() {
        return path.join(choice.folder, OLD_FOLDER);
    }

    /**
     * the databases of a ledger, each with where it is on both engines, read
     * from the ledger's own list of shards on the engine given
     */
    async _listPairs(from) {
        const sqlite    = choice.connection('sqlite');
        const mysql     = choice.connection('mysql');
        const fileOf    = name => path.join(from === 'sqlite' ? choice.folder : this._moveFolder, name);
        const pairs     = [
            {id: 'main', kind: 'main', from, file: fileOf(sqlite.FILENAME_MILLIX), database: mainDatabaseName(mysql), script: sqlite.SCRIPT_INIT_MILLIX, home: sqlite.FILENAME_MILLIX}
        ];
        const statement = 'SELECT shard_id, schema_path, schema_name FROM shard ORDER BY shard_id';
        const shards    = from === 'sqlite' ?
                          await withSqlite(pairs[0].file, sqlite3.OPEN_READONLY, database => database.all(statement)) :
                          await withMysql(mysql, pairs[0].database, pool => pool.query(statement));
        const onServer  = from === 'mysql' ? await withMysql(mysql, undefined, mysqlDatabases) : [];
        for (const shard of shards) {
            if (path.basename(shard.schema_name) !== shard.schema_name) {
                throw new DatabaseMoveError('failed', `shard ${shard.shard_id} names no file (${shard.schema_name})`);
            }
            const home     = path.join('shard', shard.schema_name);
            const database = shardDatabaseName(shard.shard_id, mysql);
            // the file the node opens: the path kept in the shard's row
            const file     = from === 'sqlite' ? shard.schema_path + shard.schema_name : fileOf(home);
            // a shard the node only knows of has no database
            if (from === 'sqlite' ? fs.existsSync(file) : onServer.includes(database)) {
                pairs.push({id: shard.shard_id, kind: 'shard', from, file, database, script: sqlite.SCRIPT_INIT_MILLIX_SHARD, home});
            }
        }
        return pairs;
    }

    async _openPairs() {
        const {from, to} = this.record;
        const mysql      = choice.connection('mysql');
        this.worker      = new CopyWorker();
        for (const pair of this.pairs) {
            const sides = {
                sqlite: {engine: 'sqlite', file: pair.file},
                mysql : {engine: 'mysql', options: {...connectionOptions(mysql, pair.database), connectionLimit: TABLES_STOPPED + 1}}
            };
            pair.specs  = await this.worker.ask('open', {pair: pair.id, source: sides[from], target: sides[to]});
            pair.tables = pair.specs.map(spec => spec.table);
        }
    }

    async _closePairs() {
        if (this.worker) {
            const worker = this.worker;
            this.worker  = null;
            await Promise.all(this.pairs.map(pair => worker.ask('close', {pair: pair.id}).catch(() => undefined)));
            await worker.stop();
        }
    }

    // ---------------------------------------------------------------- target

    /**
     * what this node wrote on the MySQL server beside a ledger: {node, state}
     * with the state copying, in_use or old_copy, or null
     */
    static async readMark(pool, databaseName) {
        const [there] = await pool.query('SELECT 1 AS found FROM information_schema.tables WHERE table_schema = ? AND table_name = ?', [databaseName, MARK_TABLE]);
        if (!there) {
            return null;
        }
        const mark = {};
        for (const {name, value} of await pool.query(`SELECT name, value FROM ${quoted(databaseName)}.${MARK_TABLE}`)) {
            mark[name] = JSON.parse(value);
        }
        return mark;
    }

    /**
     * the mark on a server's ledger, or null. throws a DatabaseMoveError when
     * the server cannot be asked
     */
    static async markOf(connection) {
        try {
            return await withMysql(connection, undefined, pool => DatabaseMove.readMark(pool, mainDatabaseName(connection)));
        }
        catch (error) {
            throw new DatabaseMoveError(...mysqlReason(error, connection));
        }
    }

    static async writeMark(pool, databaseName, mark) {
        await pool.query(`CREATE TABLE IF NOT EXISTS ${quoted(databaseName)}.${MARK_TABLE} (name VARCHAR(64) NOT NULL PRIMARY KEY, value MEDIUMTEXT NOT NULL)`);
        for (const [name, value] of Object.entries(mark)) {
            await pool.query(`REPLACE INTO ${quoted(databaseName)}.${MARK_TABLE} (name, value) VALUES (?, ?)`, [name, JSON.stringify(value)]);
        }
    }

    // whether a database on the server is one the node makes from this main name
    static _isOf(mainName) {
        return name => name === mainName || name === `${mainName}_job_engine` || (name.startsWith(`${mainName}_shard_`) && /^[0-9a-f]{24}$/.test(name.slice(mainName.length + 7)));
    }

    /**
     * takes this node's unfinished or old copy off the server, never a ledger in use
     */
    static async _dropMysql(connection, nodeID) {
        const main = mainDatabaseName(connection);
        await withMysql(connection, undefined, async pool => {
            const mark = await DatabaseMove.readMark(pool, main);
            if (!mark || mark.node !== nodeID || !['copying', 'old_copy'].includes(mark.state)) {
                return;
            }
            // the main one last: its mark says whose they are
            const names = (await mysqlDatabases(pool)).filter(DatabaseMove._isOf(main)).sort((a, b) => (a === main) - (b === main));
            for (const name of names) {
                await pool.query(`DROP DATABASE ${quoted(name)}`);
            }
        });
    }

    /**
     * whether the ledger can go to this MySQL server: its version, what the
     * user may do, and that the names are free, hold this node's own old copy
     * or the ledger it was on when the server went away (holds_ledger: the
     * node goes back to it as it is). throws a DatabaseMoveError with why not
     */
    static async check(connection, nodeID) {
        const main = mainDatabaseName(connection);
        try {
            return await withMysql(connection, undefined, async pool => {
                const [{version}] = await pool.query('SELECT VERSION() AS version');
                const numbers     = String(version).split(/[.-]/).slice(0, 3).map(Number);
                const differs     = MYSQL_VERSION_MIN.findIndex((least, i) => numbers[i] !== least);
                if (/mariadb/i.test(version) || (differs > -1 && !(numbers[differs] > MYSQL_VERSION_MIN[differs]))) {
                    throw new DatabaseMoveError('version', `The server runs ${version}; the node needs MySQL ${MYSQL_VERSION_MIN.join('.')} or newer.`);
                }
                const mark   = await DatabaseMove.readMark(pool, main);
                const isOwn  = !!mark && mark.node === nodeID;
                const there  = (await mysqlDatabases(pool)).filter(DatabaseMove._isOf(main));
                const [used] = there.length > 0 ? await pool.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema IN (?) AND table_name <> ? LIMIT 1', [there, MARK_TABLE]) : [];
                if (used && !isOwn) {
                    throw new DatabaseMoveError('taken', `The database ${main} on this server already holds a ledger.`);
                }
                if (!there.includes(main)) {
                    await pool.query(`CREATE DATABASE ${quoted(main)} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
                    await pool.query(`DROP DATABASE ${quoted(main)}`);
                }
                return {version, database: main, holds_ledger: isOwn && mark.state === 'in_use'};
            });
        }
        catch (error) {
            throw error instanceof DatabaseMoveError ? error : new DatabaseMoveError(...mysqlReason(error, connection));
        }
    }

    /**
     * makes the target's databases, empty: the node's own schema with its
     * migrations, and only the keys and unique indexes
     */
    async _prepareTarget() {
        const {node, to}   = this.record;
        const connection   = choice.connection(to);
        const progressSql  = text => `CREATE TABLE ${PROGRESS_TABLE} (table_name VARCHAR(64) NOT NULL PRIMARY KEY, last_key ${text} NOT NULL, copied BIGINT NOT NULL, is_done SMALLINT NOT NULL, applied BIGINT NOT NULL, checked ${text} NOT NULL)`;
        if (to === 'mysql') {
            await DatabaseMove.check(connection, node);
            await DatabaseMove._dropMysql(connection, node);
            await Database.createMysqlDatabase(this.pairs[0].database, connection);
            await withMysql(connection, undefined, pool => DatabaseMove.writeMark(pool, this.pairs[0].database, {node, state: 'copying'}));
            for (const pair of this.pairs) {
                this._goOn();
                await Database.createMysqlDatabase(pair.database, connection);
                await withMysql(connection, pair.database, async pool => {
                    // the schema script; the procedures and indexes come after the rows
                    await Database.loadMysqlScripts(pool, Database.mysqlScripts(pair.kind).slice(0, 1));
                    await new Migration().migrateMysql(pool, pair.kind);
                    await pool.query(progressSql('TEXT'));
                });
            }
            return;
        }
        fs.rmSync(this._moveFolder, {recursive: true, force: true});
        fs.mkdirSync(path.join(this._moveFolder, 'shard'), {recursive: true});
        for (const pair of this.pairs) {
            this._goOn();
            const pool = new SqlitePool(path.dirname(pair.file), path.basename(pair.file), pair.script, 1);
            await pool.initialize();
            try {
                const schema = new Schema(pool);
                for (let version = parseInt(await schema.getVersion()); version < parseInt(connection.SCHEMA_VERSION); version = parseInt(await schema.getVersion())) {
                    await schema.migrate(version + 1, pair.kind === 'shard' ? connection.SCRIPT_MIGRATION_SHARD_DIR : connection.SCRIPT_MIGRATION_DIR);
                }
            }
            finally {
                await new Promise(resolve => pool.close(resolve));
            }
            await withSqlite(pair.file, sqlite3.OPEN_READWRITE, async database => {
                await database.exec(`${progressSql('TEXT')}; CREATE TABLE ${MARK_TABLE} (name TEXT NOT NULL PRIMARY KEY, value TEXT NOT NULL);`);
                // the indexes a table does not need to stay right are made once its rows are in
                for (const {name, sql} of await database.all('SELECT name, sql FROM sqlite_master WHERE type = \'index\' AND sql IS NOT NULL AND sql NOT LIKE \'CREATE UNIQUE%\'')) {
                    await database.run(`INSERT INTO ${MARK_TABLE} (name, value) VALUES (?, ?)`, [name, sql]);
                    await database.run(`DROP INDEX ${quoted(name)}`);
                }
            });
        }
    }

    async _makeIndexes(pair) {
        if (this.record.to === 'mysql') {
            return withMysql(choice.connection('mysql'), pair.database, pool => Database.loadMysqlScripts(pool, Database.mysqlScripts(pair.kind).slice(1)));
        }
        const onTarget = (sql, parameters) => this.worker.ask('run', {pair: pair.id, side: 'target', sql, parameters});
        for (const {name, value} of await onTarget(`SELECT name, value FROM ${MARK_TABLE}`)) {
            if ((await onTarget('SELECT 1 FROM sqlite_master WHERE type = \'index\' AND name = ?', [name])).length === 0) {
                await onTarget(value);
            }
        }
    }

    // ---------------------------------------------------------------- source

    // runs statements that change a source database's triggers. on MySQL one
    // that waits for the table's lock is stopped soon and tried again
    async _onSource(pair, fn) {
        if (pair.from === 'sqlite') {
            return withSqlite(pair.file, sqlite3.OPEN_READWRITE, database => fn(sql => database.exec(sql), sql => database.all(sql)));
        }
        return withMysql(choice.connection('mysql'), pair.database, async pool => {
            await pool.query(`SET SESSION lock_wait_timeout = ${LOCK_WAIT}`);
            return fn(async sql => {
                for (let tries = 1; ; tries++) {
                    try {
                        return await pool.query(sql);
                    }
                    catch (error) {
                        if (error.code !== 'ER_LOCK_WAIT_TIMEOUT' || tries === LOCK_TRIES) {
                            throw error;
                        }
                        await wait(500);
                    }
                }
            }, sql => pool.query(sql));
        });
    }

    /**
     * makes the triggers that note the key of each changed row of the large tables
     */
    async _follow(pair, specs) {
        const isMysql = pair.from === 'mysql';
        const array   = isMysql ? 'JSON_ARRAY' : 'json_array';
        const differs = (a, b) => isMysql ? `NOT (${a} <=> ${b})` : `${a} IS NOT ${b}`;
        await this._unfollow(pair);
        await this._onSource(pair, async exec => {
            await exec(isMysql ?
                       `CREATE TABLE ${CHANGE_TABLE} (change_id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, table_name VARCHAR(64) NOT NULL, row_key TEXT NOT NULL, KEY (table_name, change_id))` :
                       `CREATE TABLE ${CHANGE_TABLE} (change_id INTEGER PRIMARY KEY AUTOINCREMENT, table_name TEXT NOT NULL, row_key TEXT NOT NULL)`);
            for (const spec of specs) {
                const keyOf  = row => `${array}(${spec.key.map(column => `${row}.${quoted(column)}`).join(', ')})`;
                const note   = row => `INSERT INTO ${CHANGE_TABLE} (table_name, row_key) VALUES ('${spec.table}', ${keyOf(row)})`;
                const moved  = spec.key.map(column => differs(`OLD.${quoted(column)}`, `NEW.${quoted(column)}`)).join(' OR ');
                const events = {
                    insert: [note('NEW')],
                    delete: [note('OLD')],
                    update: [note('NEW'), `INSERT INTO ${CHANGE_TABLE} (table_name, row_key) SELECT '${spec.table}', ${keyOf('OLD')} ${isMysql ? 'FROM DUAL ' : ''}WHERE ${moved}`]
                };
                for (const [event, statements] of Object.entries(events)) {
                    await exec(`CREATE TRIGGER ${quoted(`database_move_${event}_${spec.table}`)} AFTER ${event.toUpperCase()} ON ${quoted(spec.table)} FOR EACH ROW BEGIN ${statements.join('; ')}; END`);
                }
            }
        });
    }

    /**
     * takes the triggers and their notes out of a source database
     */
    _unfollow(pair) {
        if (pair.from === 'sqlite' && !fs.existsSync(pair.file)) {
            return Promise.resolve();
        }
        return this._onSource(pair, async(exec, all) => {
            const triggers = await all(pair.from === 'sqlite' ?
                                       'SELECT name FROM sqlite_master WHERE type = \'trigger\'' :
                                       'SELECT trigger_name AS name FROM information_schema.triggers WHERE trigger_schema = DATABASE()');
            for (const {name} of triggers.filter(trigger => trigger.name.startsWith('database_move_'))) {
                await exec(`DROP TRIGGER IF EXISTS ${quoted(name)}`);
            }
            await exec(`DROP TABLE IF EXISTS ${CHANGE_TABLE}`);
        });
    }

    // ------------------------------------------------------------ the switch

    /**
     * begins a switch. mysql: how to reach the server (host, port, user,
     * password, database…) when the ledger goes to MySQL, or nothing for the
     * server already kept. isWhileStopped: copy with the node stopped, for a
     * MySQL user who may not make triggers
     */
    async start(to, mysql, nodeID, isWhileStopped = false) {
        const from = config.DATABASE_ENGINE;
        if (choice.isFixed) {
            throw new DatabaseMoveError('fixed', 'The database is set where the node is started (MILLIX_DATABASE_ENGINE).');
        }
        if (this.isMoving || this.running) {
            throw new DatabaseMoveError('moving', 'A switch is already under way.');
        }
        if (choice.kept.engine !== from) {
            throw new DatabaseMoveError('moving', 'The node starts on the other database at its next start.');
        }
        if (to === from) {
            // the first run's answer: the database the node is on already
            choice.update({asked: true});
            return;
        }
        if (choice.kept.old_copy?.is_untidy) {
            // until it is marked as old it looks like the ledger
            await this._leaveOldCopy().catch(error => {
                throw new DatabaseMoveError(...mysqlReason(error, choice.connection('mysql')));
            });
        }
        if (to === 'mysql') {
            if (!mysql && !choice.kept.mysql) {
                throw new DatabaseMoveError('no_server', 'Which MySQL server?');
            }
            const {holds_ledger: isBack} = await DatabaseMove.check(DatabaseMove.connectionTo(mysql || choice.kept.mysql), nodeID);
            mysql && choice.setMysql(mysql);
            if (isBack) {
                // the ledger the node was on when the server went away: newer
                // than any copy, so the node goes back to it as it is
                choice.update({engine: 'mysql', asked: true, move: undefined, old_copy: {engine: 'sqlite', date: Date.now(), is_untidy: true}});
                this.restart();
                return;
            }
        }
        else if (!isWhileStopped) {
            await this._checkTriggers();
        }
        await this._checkRoom(from, to);
        choice.update({
            asked: true,
            move : {
                from,
                to,
                node    : nodeID,
                stage   : 'preparing',
                started : Date.now(),
                followed: !isWhileStopped
            }
        });
        this.go();
    }

    /**
     * a DATABASE_CONNECTION for a server the user names, not kept yet. a
     * password left out is the one kept
     */
    static connectionTo({password, ...mysql}) {
        const connection         = choice.connection('mysql', mysql);
        connection.PASSWORD      = password || '';
        connection.PASSWORD_FILE = password === undefined && fs.existsSync(choice.passwordFile) ? choice.passwordFile : undefined;
        return connection;
    }

    // a ledger with large tables is copied beside the running node only where
    // the MySQL user may make triggers: tried on a table of its own
    async _checkTriggers() {
        const connection = choice.connection('mysql');
        const main       = mainDatabaseName(connection);
        const trial      = `${quoted(main)}.database_move_trial`;
        await withMysql(connection, undefined, async pool => {
            const names   = (await mysqlDatabases(pool)).filter(DatabaseMove._isOf(main));
            await readsNow(pool);
            const [large] = await pool.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema IN (?) AND table_rows > ? LIMIT 1', [names, this.smallTable / 2]);
            if (!large) {
                return;
            }
            try {
                await pool.query(`CREATE TABLE IF NOT EXISTS ${trial} (id INT PRIMARY KEY)`);
                await pool.query(`CREATE TRIGGER ${quoted(main)}.database_move_trial AFTER INSERT ON ${trial} FOR EACH ROW BEGIN END`);
            }
            catch (error) {
                if (['ER_BINLOG_CREATE_ROUTINE_NEED_SUPER', 'ER_TABLEACCESS_DENIED_ERROR', 'ER_SPECIFIC_ACCESS_DENIED_ERROR'].includes(error.code)) {
                    throw new DatabaseMoveError('triggers', TRIGGERS_REFUSED);
                }
                throw error;
            }
            finally {
                await pool.query(`DROP TABLE IF EXISTS ${trial}`);
            }
        }).catch(error => {
            throw error instanceof DatabaseMoveError ? error : new DatabaseMoveError(...mysqlReason(error, connection));
        });
    }

    // room for the copy, where it goes to a drive this computer can measure
    async _checkRoom(from, to) {
        const isLocalServer = to === 'mysql' && isThisComputer(choice.connection('mysql'));
        if (to === 'mysql' && !isLocalServer) {
            return;
        }
        const need = await this.ledgerSize(from) * (isLocalServer ? LOCAL_SERVER_ROOM : 1) + FREE_LEFT;
        const free = await freeSpace(choice.folder);
        if (free !== null && free < need) {
            throw new DatabaseMoveError('full', `The copy needs ${Math.ceil(need / 1e9)} GB free on this computer; ${Math.floor(free / 1e9)} GB is.`);
        }
    }

    /**
     * goes on with the switch the choice keeps, beside the running node: from
     * its beginning, or where the node's last stop left it
     */
    go() {
        if (!this.isMoving || this.running) {
            return this.running;
        }
        const isAgain    = this.record.stage !== 'preparing' && !this._isCopyGood();
        this.interrupted = null;
        choice.update({move: {...this.record, ...(isAgain ? {stage: 'preparing'} : {}), boot: startedAt(), clean: false}});
        const room = setInterval(() => freeSpace(choice.folder).then(free => {
            if (free !== null && free < FREE_LEFT && this.worker) {
                this.worker.ended = new DatabaseMoveError('full', 'This drive has no room left.');
                this.worker.stop();
            }
        }), FREE_CHECK);
        this.running     = this._besideNode()
                               .catch(error => this._stopped(error))
                               .catch(error => console.error('[database-move]', error))
                               .then(() => {
                                   clearInterval(room);
                                   this.running = null;
                               });
        return this.running;
    }

    // whether what was copied before this start still stands. SQLite may take
    // back its last writes when the computer loses its power, and the notes of
    // them too: what was copied from them cannot be told. a new schema changes
    // the source's tables under their copy
    _isCopyGood() {
        const {boot, clean, schema} = this.record;
        return schema === config.DATABASE_CONNECTION.SCHEMA_VERSION && (clean || isSameStart(boot, startedAt()));
    }

    // what a switch does when its copy ends before it is ready
    async _stopped(error) {
        if (this.interrupted === 'node') {
            return this._closePairs();
        }
        return this.interrupted === 'cancel' ? this._undo(null) : this._fail(error);
    }

    async _besideNode() {
        for (let tries = 0; ; tries++) {
            try {
                return await this._advance();
            }
            catch (error) {
                await this._closePairs();
                if (this.interrupted || error instanceof DatabaseMoveError || mysqlReason(error, choice.connection('mysql'))[0] !== 'unreachable' || tries === RETRIES) {
                    throw error;
                }
                console.log('[database-move]', error.message, '- asked again in', RETRY_WAIT / 1000, 's');
                for (let waited = 0; waited < RETRY_WAIT && !this.interrupted; waited += 500) {
                    await wait(500);
                }
            }
        }
    }

    async _advance() {
        const isAt = (...stages) => stages.includes(this.record.stage);
        this.pairs = await this._listPairs(this.record.from);
        if (isAt('preparing')) {
            await this._prepareTarget();
        }
        await this._openPairs();
        if (isAt('preparing')) {
            const large = {};
            for (const pair of this.pairs) {
                large[pair.id] = [];
                for (const table of this.record.followed ? pair.tables : []) {
                    if (await this.worker.ask('count', {pair: pair.id, table}) > this.smallTable) {
                        large[pair.id].push(table);
                    }
                }
                if (large[pair.id].length > 0) {
                    await this._follow(pair, pair.specs.filter(spec => large[pair.id].includes(spec.table)));
                }
            }
            this._stage('copying', {large, schema: config.DATABASE_CONNECTION.SCHEMA_VERSION, tries: 0});
        }
        const list = this._largeTables();
        if (list.length > 0) {
            if (isAt('copying')) {
                await this._copy(list, TABLES_RUNNING);
                this._stage('indexing');
            }
            if (isAt('indexing')) {
                for (const pair of this.pairs) {
                    await this._makeIndexes(pair);
                }
                this._stage('checking', {indexed: true});
            }
            if (isAt('checking')) {
                await this._apply(list);
                await this._check(list);
                this._stage('following');
            }
            await this._followed(list);
        }
        await this._closePairs();
        this._stage('ready', {pid: process.pid});
        this.restart();
    }

    _largeTables() {
        return this.pairs.flatMap(pair => (this.record.large?.[pair.id] || []).map(table => ({pair, table})));
    }

    // the tables given by their size, the largest first: the others fit beside it
    async _measure(list) {
        this.progress = {copied: {}, total: {}};
        for (const {pair, table} of list) {
            this.progress.total[`${pair.id}/${table}`] = await this.worker.ask('count', {pair: pair.id, table});
        }
        const size = ({pair, table}) => this.progress.total[`${pair.id}/${table}`];
        return [...list].sort((a, b) => size(b) - size(a));
    }

    async _copy(list, atOnce, again = false) {
        await several(await this._measure(list), atOnce, async({pair, table}) => {
            const counted = copied => {
                this.progress.copied[`${pair.id}/${table}`] = copied;
            };
            counted(await this.worker.ask('copy', {pair: pair.id, table, again}, counted));
        });
    }

    // every copied row against its source. one that differs is noted as
    // changed, brought over, and must then be the same
    async _check(list) {
        await several(await this._measure(list), TABLES_RUNNING, async({pair, table}) => {
            const name      = `${pair.id}/${table}`;
            const different = await this.worker.ask('check', {pair: pair.id, table}, checked => {
                this.progress.copied[name] = checked;
            });
            let keys        = different.map(({key}) => key);
            for (let round = 1; keys.length > 0; round++) {
                await this.worker.ask('apply', {pair: pair.id, table});
                const left = await this.worker.ask('differ', {pair: pair.id, table, keys});
                // a row written again in between is noted again
                if (left.length > 0 && round === 5) {
                    throw new DatabaseMoveError('differs', `A row of ${table} cannot be copied as it is (${left[0].column}).`);
                }
                keys = left.map(({key}) => key);
            }
        });
    }

    // brings the noted changes over until few are left, and tells that each
    // table has as many rows as its source
    async _followed(list) {
        await this._apply(list);
        for (const {pair, table} of list) {
            let differs;
            for (let round = 0; round < 5 && differs !== null; round++) {
                differs = await this.worker.ask('tally', {pair: pair.id, table});
            }
            if (differs) {
                throw new DatabaseMoveError('differs', `The copy of ${table} is not the same as the ledger: ${differs}.`);
            }
        }
        for (let round = 0; round < ROUNDS; round++) {
            let waiting = 0;
            for (const pair of this.pairs.filter(pair => this.record.large[pair.id].length > 0)) {
                waiting += await this.worker.ask('waiting', {pair: pair.id, tables: this.record.large[pair.id]});
            }
            if (waiting <= FOLLOWED) {
                return;
            }
            await this._apply(list);
        }
    }

    _apply(list) {
        return several(list, TABLES_RUNNING, ({pair, table}) => this.worker.ask('apply', {pair: pair.id, table}));
    }

    /**
     * finishes a switch before the node opens its database: nothing else
     * reads or writes either side now. on any failure the node goes on with
     * the engine it had.
     * @param replaced the process this start took the place of, if any
     */
    async finish(replaced) {
        if (!this.record || !['ready', 'finishing', 'placing'].includes(this.record.stage)) {
            return;
        }
        const isSame = isSameStart(this.record.boot, startedAt());
        if (this.record.stage === 'ready' && !this.record.clean && !isSame) {
            return; // the computer lost its power: go() copies again
        }
        const tries = (this.record.tries || 0) + 1;
        choice.update({move: {...this.record, tries}});
        try {
            if (tries > FINISH_TRIES) {
                throw new DatabaseMoveError('failed', 'The switch could not be finished.');
            }
            // a process that has not ended yet may still write
            const others = (isSame ? [replaced, this.record.pid] : []).filter(pid => pid && pid !== process.pid);
            for (let waited = 0; others.some(isRunning) && waited < PROCESS_WAIT; waited += 250) {
                await wait(250);
            }
            if (others.some(isRunning)) {
                console.log('[database-move] the node that ran before has not ended: the switch is finished at a later start');
                return;
            }
            this.pairs = await this._listPairs(this.record.from);
            if (this.record.stage !== 'placing') {
                const isResumed = this.record.stage === 'finishing';
                this._stage('finishing');
                await this._openPairs();
                const all      = this.pairs.flatMap(pair => pair.tables.map(table => ({pair, table})));
                const isLarge  = ({pair, table}) => !!this.record.large?.[pair.id]?.includes(table);
                await this._apply(all.filter(isLarge));
                // copied here before by a start that was stopped: the ledger is
                // the same since, so a large copy goes on where it was
                await this._copy(all.filter(entry => !isLarge(entry)), this.record.to === 'mysql' ? TABLES_STOPPED : 1, !isResumed);
                if (!this.record.indexed) {
                    for (const pair of this.pairs) {
                        await this._makeIndexes(pair);
                    }
                    choice.update({move: {...this.record, indexed: true}});
                }
                for (const {pair, table} of all) {
                    const differs = await this.worker.ask('compare', {pair: pair.id, table, isCounted: isLarge({pair, table})});
                    if (differs) {
                        throw new DatabaseMoveError('differs', `The copy of ${table} is not the same as the ledger: ${differs}.`);
                    }
                }
                await this._closePairs();
                this._stage('placing');
            }
            await this._place();
        }
        catch (error) {
            return this._fail(error);
        }
        const {from, to, node} = this.record;
        choice.update({engine: to, move: undefined, untidy: undefined, old_copy: {engine: from, date: Date.now(), node, is_untidy: true}});
        choice.apply(to);
        this.pairs    = [];
        this.progress = null;
        console.log('[database-move] the node now runs on', to);
    }

    // makes the target ready to be opened. each step can be done again after a stop
    async _place() {
        if (this.record.to === 'mysql') {
            const connection = choice.connection('mysql');
            for (const pair of this.pairs) {
                await withMysql(connection, pair.database, pool => pool.query(`DROP TABLE IF EXISTS ${PROGRESS_TABLE}`));
            }
            return withMysql(connection, undefined, pool => DatabaseMove.writeMark(pool, this.pairs[0].database, {node: this.record.node, state: 'in_use'}));
        }
        const shardFolder = path.join(choice.folder, 'shard/');
        fs.mkdirSync(shardFolder, {recursive: true});
        for (const pair of this.pairs.filter(pair => fs.existsSync(pair.file))) {
            await withSqlite(pair.file, sqlite3.OPEN_READWRITE, async database => {
                await database.exec(`DROP TABLE IF EXISTS ${PROGRESS_TABLE}; DROP TABLE IF EXISTS ${MARK_TABLE};`);
                if (pair.kind === 'main') {
                    // where the files are now: the path moved along is the one of the node's last time on SQLite
                    await database.run('UPDATE shard SET schema_path = ?', [shardFolder]);
                }
                await database.all('PRAGMA wal_checkpoint(TRUNCATE)');
            });
            const home = path.join(choice.folder, pair.home);
            removeSqlite(home);
            fs.renameSync(pair.file, home);
            syncFolder(path.dirname(home));
        }
    }

    async _fail(error) {
        const [reason, message] = error instanceof DatabaseMoveError ? [error.reason, error.message] :
                                  /SQLITE_FULL|ENOSPC/.test(`${error.code} ${error.message}`) ? ['full', 'This drive has no room left.'] :
                                  mysqlReason(error, choice.connection('mysql'));
        console.error('[database-move] the switch failed:', error.message);
        await this._undo({reason, error: message});
    }

    /**
     * stops a switch: the node stays on the engine it has
     */
    async cancel() {
        if (!this.record) {
            return;
        }
        if (this.interrupted === 'node' || (this.record.stage === 'ready' && this.running)) {
            throw new DatabaseMoveError('finishing', 'The switch is already finishing.');
        }
        if (this.running) {
            this.interrupted = 'cancel';
            this.worker && await this.worker.stop();
            return this.running;
        }
        await this._undo(null);
    }

    /**
     * the node is ending: the copy goes on at its next start
     */
    async stop() {
        this.interrupted = 'node';
        if (this.running) {
            this.worker && await this.worker.stop();
            await this.running;
        }
    }

    /**
     * the node's databases are closed: every write is on the drive
     */
    stopped() {
        if (this.isMoving) {
            const {stage, tries} = this.record;
            // a start that was stopped by the user is not a try that failed
            choice.update({move: {...this.record, clean: true, tries: stage === 'finishing' ? tries - 1 : tries}});
        }
    }

    // gives a switch up. the record goes first: without its triggers the copy
    // is never to be gone on with
    async _undo(failure) {
        const {from, to, node, stage} = this.record;
        const pairs                   = this.pairs;
        await this._closePairs();
        this.pairs    = [];
        this.progress = null;
        choice.update({move: failure ? {from, to, node, stage: 'failed', failed: Date.now(), ...failure} : undefined, untidy: from});
        await this._tidySource(pairs);
        if (to === 'sqlite') {
            if (stage === 'placing') {
                // files already at their place are a copy, not the ledger
                for (const file of await this._sqliteFiles(this._liveMain)) {
                    this._isInside(file) && removeSqlite(file);
                }
            }
            fs.rmSync(this._moveFolder, {recursive: true, force: true});
        }
        else {
            await DatabaseMove._dropMysql(choice.connection('mysql'), node)
                              .catch(error => console.error('[database-move] the unfinished copy is left on the server:', error.message));
        }
    }

    // takes the triggers off the ledger a switch was given up for. what cannot
    // be reached now is tidied at a later start
    async _tidySource(pairs = []) {
        try {
            for (const pair of pairs.length > 0 ? pairs : await this._listPairs(choice.kept.untidy)) {
                await this._unfollow(pair);
            }
            choice.update({untidy: undefined});
        }
        catch (error) {
            console.error('[database-move] the triggers are left on the ledger until the next start:', error.message);
        }
    }

    /**
     * once the node runs: goes on with a switch, and tidies what an earlier one left
     */
    async opened() {
        try {
            if (choice.kept.old_copy?.is_untidy) {
                await this._leaveOldCopy();
            }
            if (choice.kept.untidy && !this.isMoving) {
                await this._tidySource();
            }
        }
        catch (error) {
            console.error('[database-move]', error.message);
        }
        return this.go();
    }

    // -------------------------------------------------------- the copy left behind

    // the files of a SQLite ledger whose main file is given, the main one last
    async _sqliteFiles(main) {
        if (!fs.existsSync(main)) {
            return [];
        }
        const shards = await withSqlite(main, sqlite3.OPEN_READWRITE, database => database.all('SELECT schema_path, schema_name FROM shard'));
        return [
            ...shards.map(shard => shard.schema_path + shard.schema_name),
            path.join(choice.folder, config.DATABASE_CONNECTION.FILENAME_JOB_ENGINE),
            path.join(choice.folder, config.DATABASE_CONNECTION.FILENAME_MILLIX)
        ];
    }

    _isInside(file) {
        const inside = path.relative(choice.folder, file);
        return !inside.startsWith('..') && !path.isAbsolute(inside);
    }

    // where a ledger's file is once it is an old copy. a shard the user keeps
    // outside the data folder stays where it is
    _oldPlace(file) {
        return this._isInside(file) ? path.join(this._oldFolder, path.relative(choice.folder, file)) : file;
    }

    get _liveMain() {
        return path.join(choice.folder, config.DATABASE_CONNECTION.FILENAME_MILLIX);
    }

    // the main file of the old SQLite copy: aside, or not yet
    get _oldMain() {
        return fs.existsSync(this._oldPlace(this._liveMain)) ? this._oldPlace(this._liveMain) : this._liveMain;
    }

    /**
     * the triggers out of the ledger the node has left, and its files out of
     * their names: nothing may open them as the ledger again
     */
    async _leaveOldCopy() {
        const {engine, date, node} = choice.kept.old_copy;
        if (engine === 'mysql') {
            const connection = choice.connection('mysql');
            for (const pair of await this._listPairs('mysql')) {
                await this._unfollow(pair);
            }
            await withMysql(connection, undefined, pool => DatabaseMove.writeMark(pool, mainDatabaseName(connection), {node, state: 'old_copy'}));
            fs.rmSync(this._oldFolder, {recursive: true, force: true});
            fs.rmSync(this._moveFolder, {recursive: true, force: true});
        }
        else if (fs.existsSync(this._liveMain)) {
            // an older copy that is complete: its main file was moved last
            fs.existsSync(this._oldPlace(this._liveMain)) && fs.rmSync(this._oldFolder, {recursive: true, force: true});
            for (const pair of await this._listPairs('sqlite')) {
                await this._unfollow(pair);
            }
            for (const file of await this._sqliteFiles(this._liveMain)) {
                moveSqlite(file, this._oldPlace(file));
            }
        }
        choice.update({old_copy: {engine, date}});
    }

    /**
     * deletes the copy an earlier switch left, never the ledger in use
     */
    async deleteOldCopy(nodeID) {
        const copy = choice.kept.old_copy;
        if (!copy || copy.engine === config.DATABASE_ENGINE || copy.is_untidy || this.isMoving) {
            throw new DatabaseMoveError('no_copy', 'There is no old copy to delete.');
        }
        if (copy.engine === 'mysql') {
            await DatabaseMove._dropMysql(choice.connection('mysql'), nodeID);
        }
        else {
            for (const file of await this._sqliteFiles(this._oldMain)) {
                removeSqlite(this._oldPlace(file));
            }
            fs.rmSync(this._oldFolder, {recursive: true, force: true});
        }
        choice.update({old_copy: undefined});
    }

    /**
     * the MySQL server does not answer and the user goes on without it: on
     * the SQLite copy the switch left, as a node that was off since then, or
     * on a new ledger from the network. the ledger on the server stays as it
     * is, for the node to go back to
     */
    async useSqlite() {
        if (config.DATABASE_ENGINE !== 'mysql' || choice.isFixed) {
            throw new DatabaseMoveError('fixed', 'The node is not on a MySQL server of the user\'s choice.');
        }
        if (choice.kept.old_copy?.engine === 'sqlite') {
            for (const file of await this._sqliteFiles(this._oldMain)) {
                const old = this._oldPlace(file);
                old !== file && fs.existsSync(old) && moveSqlite(old, file);
            }
        }
        choice.update({engine: 'sqlite', move: undefined, untidy: undefined, old_copy: undefined});
        choice.apply('sqlite');
    }

    // ------------------------------------------------------- what the user sees

    async ledgerSize(engine) {
        if (engine === 'sqlite') {
            const files = config.DATABASE_ENGINE === 'sqlite' ?
                          await this._sqliteFiles(this._liveMain) :
                          (await this._sqliteFiles(this._oldMain)).map(file => fs.existsSync(this._oldPlace(file)) ? this._oldPlace(file) : file);
            return files.flatMap(file => [file, `${file}-wal`]).filter(file => fs.existsSync(file)).reduce((size, file) => size + fs.statSync(file).size, 0);
        }
        const connection = choice.connection('mysql');
        return withMysql(connection, undefined, async pool => {
            const names    = (await mysqlDatabases(pool)).filter(DatabaseMove._isOf(mainDatabaseName(connection)));
            await readsNow(pool);
            const [{size}] = names.length > 0 ? await pool.query('SELECT COALESCE(SUM(data_length + index_length), 0) AS size FROM information_schema.tables WHERE table_schema IN (?)', [names]) : [{size: 0}];
            return Number(size);
        });
    }

    async status() {
        const {asked, engine, mysql, old_copy: oldCopy} = choice.kept;
        const record                                    = this.record;
        const size                                      = name => this.ledgerSize(name).catch(() => null);
        const sum                                       = counts => Object.values(counts).reduce((total, count) => total + count, 0);
        const isLeft                                    = !!oldCopy && oldCopy.engine !== config.DATABASE_ENGINE;
        return {
            engine        : config.DATABASE_ENGINE,
            is_fixed      : choice.isFixed,
            asked         : !!asked,
            needs_restart : !choice.isFixed && (engine !== config.DATABASE_ENGINE || (!!record && record.stage === 'ready')),
            ledger_size   : await size(config.DATABASE_ENGINE),
            mysql         : mysql ? {host: config.DATABASE_CONNECTION.HOST, port: config.DATABASE_CONNECTION.PORT, ...mysql, database: mainDatabaseName(choice.connection('mysql'))} : null,
            old_copy      : isLeft ? {engine: oldCopy.engine, date: oldCopy.date, size: await size(oldCopy.engine)} : null,
            move          : record ? {
                from   : record.from,
                to     : record.to,
                stage  : record.stage,
                started: record.started,
                failed : record.failed,
                reason : record.reason,
                error  : record.error,
                rows   : this.progress ? sum(this.progress.total) : null,
                done   : this.progress ? sum(this.progress.copied) : null
            } : null
        };
    }
}

// a SQLite file with what SQLite keeps beside it
function removeSqlite(file) {
    // the file itself last: a write-ahead file left alone would be read into
    // the next file of that name
    for (const name of [`${file}-wal`, `${file}-shm`, file]) {
        fs.rmSync(name, {force: true});
    }
}

function moveSqlite(from, to) {
    if (from === to || !fs.existsSync(from)) {
        return;
    }
    fs.mkdirSync(path.dirname(to), {recursive: true});
    removeSqlite(to);
    for (const end of ['-wal', '-shm', '']) {
        fs.existsSync(from + end) && fs.renameSync(from + end, to + end);
    }
    syncFolder(path.dirname(to));
}

function syncFolder(folder) {
    try {
        const descriptor = fs.openSync(folder, 'r');
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
    }
    catch (ignore) {
        // Windows opens no folder as a file
    }
}

export default new DatabaseMove();
