// The enterprise version's database: one MySQL database behind the same
// surface the SQLite pool (database/pool/pool.js) gives the repositories:
// all, get, run, exec, runTransaction, serialize, close and shardID. The
// statements the repositories send are SQLite's; database/mysql/dialect.js
// turns them into MySQL here. What MySQL does better than a statement at a
// time is in stored procedures (scripts/mysql), reached with call().
//
// One MySQL database stands where SQLite has one file: the main database
// (shard zero), one for each shard and one for the job engine, all on the
// same server, so a statement can read across them where SQLite needs its
// ATTACH. Writers are many: each statement takes a connection of its own
// from the pool and InnoDB locks rows, not the database.
import crypto from 'crypto';
import fs from 'fs';
import os from 'os';
import mysql from 'mysql2';
import {compileCached, render} from './dialect';

// text is compared byte for byte, as SQLite compares it: the connection's own
// collation too, so that a parameter is never matched without regard to case
const SESSION_SQL = 'SET NAMES utf8mb4 COLLATE utf8mb4_0900_bin; SET SESSION sql_mode = \'PIPES_AS_CONCAT,STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION\', ' +
                    'SESSION transaction_isolation = \'READ-COMMITTED\', ' +
                    'SESSION cte_max_recursion_depth = 1000000, ' +
                    'SESSION group_concat_max_len = 1048576';

// MILLIX_DATABASE_TRACE=1 writes every statement the server refused, as the
// repository wrote it and without its parameters, to the error output
const TRACE = process.env.MILLIX_DATABASE_TRACE === '1';

// a statement that lost a deadlock or waited too long for a lock is run again
const RETRY_CODES = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);
const RETRY_MAX   = 5;

/**
 * a MySQL error in the words the node's code looks for in SQLite's
 */
export function toSqliteError(error) {
    if (!error || error.sqlite) {
        return error;
    }
    let code = 'SQLITE_ERROR', text = error.sqlMessage || error.message;
    switch (error.code) {
        case 'ER_DUP_ENTRY':
            code = 'SQLITE_CONSTRAINT';
            text = `UNIQUE constraint failed: ${text}`;
            break;
        case 'ER_BAD_NULL_ERROR':
        case 'ER_NO_DEFAULT_FOR_FIELD':
            code = 'SQLITE_CONSTRAINT';
            text = `NOT NULL constraint failed: ${text}`;
            break;
        case 'ER_CHECK_CONSTRAINT_VIOLATED':
        case 'ER_DATA_TOO_LONG':
        case 'ER_WARN_DATA_OUT_OF_RANGE':
        case 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD':
            code = 'SQLITE_CONSTRAINT';
            text = `CHECK constraint failed: ${text}`;
            break;
        case 'ER_NO_SUCH_TABLE': {
            const m = /Table '(?:[^.']*\.)?([^']*)' doesn't exist/.exec(text);
            text    = `no such table: ${m ? m[1] : text}`;
            break;
        }
        case 'ER_LOCK_DEADLOCK':
        case 'ER_LOCK_WAIT_TIMEOUT':
            code = 'SQLITE_BUSY';
            text = `database is locked (${text})`;
            break;
    }
    const mapped   = new Error(`${code}: ${text}`);
    mapped.code    = code;
    mapped.errno   = error.errno;
    mapped.mysql   = error.code;
    mapped.sqlite  = true;
    return mapped;
}

/**
 * how to reach the server: config.DATABASE_CONNECTION of the mysql engine
 */
export function connectionOptions(connection, database) {
    const options = {
        user              : connection.USER,
        password          : connection.PASSWORD,
        database,
        charset           : 'UTF8MB4_0900_AI_CI',   // the handshake takes one byte; SESSION_SQL then sets utf8mb4_0900_bin
        multipleStatements: true,   // exec takes scripts; every value is written in escaped by the dialect layer
        decimalNumbers    : true,   // SUM() is a DECIMAL: a number, as SQLite gives, not text
        supportBigNumbers : false,
        dateStrings       : true,
        flags             : ['+FOUND_ROWS']   // rows matched, as SQLite's changes counts them
    };
    if (connection.SOCKET_PATH) {
        options.socketPath = connection.SOCKET_PATH;
    }
    else {
        options.host = connection.HOST;
        options.port = connection.PORT;
        // SSL_CA: an encrypted connection to a server whose certificate that
        // authority signed. SSL true: encrypted, the certificate not checked.
        // a server on this same computer is reached encrypted without a
        // check unless SSL is false: mysql's password exchange asks for an
        // encrypted connection, and nothing leaves the computer.
        const isLoopback = ['127.0.0.1', 'localhost', '::1'].includes(connection.HOST);
        if (connection.SSL_CA) {
            options.ssl = {ca: fs.readFileSync(connection.SSL_CA)};
        }
        else if (connection.SSL === true || (connection.SSL === undefined && isLoopback)) {
            options.ssl = {rejectUnauthorized: false};
        }
    }
    return options;
}

// a statement that only reads: it starts with SELECT, or with WITH and
// writes nothing
function isRead(sql) {
    const head = /^\s*(\w+)/.exec(sql);
    const word = head ? head[1].toUpperCase() : '';
    return word === 'SELECT' || (word === 'WITH' && !/\b(INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql));
}

function query(target, sql) {
    return new Promise((resolve, reject) => target.query(sql, (error, result) => error ? reject(error) : resolve(result)));
}

/**
 * makes the database if the server has none of that name. resolves true when
 * its tables are still to be made: the init script's last statement writes
 * the schema version, so a database without it was never finished (MySQL
 * does not undo a CREATE TABLE), and every statement of the script can be
 * run again.
 */
function createDatabase(connection, databaseName, versionTable) {
    const admin = mysql.createConnection(connectionOptions(connection, undefined));
    const name  = mysql.escapeId(databaseName);
    return query(admin, `CREATE DATABASE IF NOT EXISTS ${name} CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`)
        .then(() => query(admin, `SELECT COUNT(*) AS table_count FROM information_schema.tables WHERE table_schema = ${mysql.escape(databaseName)} AND table_name = ${mysql.escape(versionTable)}`))
        .then(rows => rows[0].table_count === 0 ? [] : query(admin, `SELECT 1 FROM ${name}.${mysql.escapeId(versionTable)} LIMIT 1`))
        .then(rows => {
            admin.end(() => undefined);
            return rows.length === 0;
        })
        .catch(error => {
            admin.destroy();
            throw error;
        });
}

/**
 * a script of CREATE PROCEDURE statements, one from the other by a line
 * "-- @@", each sent whole: a procedure's body holds ";" of its own. In the
 * script {{shard_zero}} stands for the main database's name.
 */
export function readProcedureScript(file, shardZero) {
    return fs.readFileSync(file, 'utf8')
             .replace(/\{\{shard_zero\}\}/g, mysql.escapeId(shardZero))
             .split(/^-- @@.*$/m)
             .map(statement => statement.trim())
             .filter(statement => statement.replace(/^--.*$/gm, '').trim().length > 0);
}

export class Pool {
    static CONNECTION_MAX = 64;

    /**
     * @param connection config.DATABASE_CONNECTION
     * @param databaseName the MySQL database this pool reads and writes
     * @param initScriptFile run when the database holds no table yet
     * @param options {size, shardZero: the main database's name,
     *     procedureScriptFile, procedureVersion}
     */
    constructor(connection, databaseName, initScriptFile, options = {}) {
        this.dialect             = 'mysql';
        this.initialized         = false;
        this.closed              = false;
        this.connection          = connection;
        this.databaseName        = databaseName;
        this.initScriptFile      = initScriptFile;
        this.shardZero           = options.shardZero || databaseName;
        this.procedureScriptFile = options.procedureScriptFile;
        this.procedureVersion    = options.procedureVersion;
        // the table the init script fills last
        this.versionTable        = options.versionTable || 'schema_information';
        this.size                = options.size || Math.min(connection.CONNECTION_LIMIT || os.cpus().length * 2, Pool.CONNECTION_MAX);
        this.pool                = null;
        this.reader              = null;
        // writers, and readers that ask for the database at rest, take turns
        this.turn                = {
            kind   : null,
            count  : 0,
            waiting: []
        };
    }

    // SQLite gives a row its rowid when the row is committed: a reader that
    // remembers the last rowid it saw (a cursor) never misses a row. Here
    // many connections write at once and a row is given its number when it
    // is inserted, not when it is committed, so a lower number can appear
    // after a higher one was read. A reader that is about to remember a
    // cursor therefore reads with atRest: while no write of this node to
    // this database is on its way, every number given out is there to read.
    _enter(kind) {
        const turn = this.turn;
        if (turn.waiting.length === 0 && (turn.kind === null || turn.kind === kind)) {
            turn.kind = kind;
            turn.count++;
            return null;
        }
        return new Promise(resolve => turn.waiting.push({
            kind,
            resolve
        }));
    }

    _leave() {
        const turn = this.turn;
        if (--turn.count > 0) {
            return;
        }
        turn.kind = null;
        if (turn.waiting.length > 0) {
            // the first in line, and all that came after it for the same thing
            turn.kind = turn.waiting[0].kind;
            while (turn.waiting.length > 0 && turn.waiting[0].kind === turn.kind) {
                turn.count++;
                turn.waiting.shift().resolve();
            }
        }
    }

    // runs a write in its turn; work answers a promise
    _write(work) {
        const wait = this._enter('write');
        const run  = () => {
            let result;
            try {
                result = work();
            }
            catch (error) {
                this._leave();
                throw error;
            }
            return result.then(value => {
                this._leave();
                return value;
            }, error => {
                this._leave();
                throw error;
            });
        };
        return wait === null ? run() : wait.then(run);
    }

    /**
     * runs a read (a function that answers a promise and writes nothing)
     * while no write of this node to this database is on its way
     */
    atRest(read) {
        const wait = this._enter('rest');
        const run  = () => Promise.resolve().then(read).then(value => {
            this._leave();
            return value;
        }, error => {
            this._leave();
            throw error;
        });
        return wait === null ? run() : wait.then(run);
    }

    _createPool(connection) {
        const pool = mysql.createPool({
            ...connectionOptions(connection, this.databaseName),
            connectionLimit   : this.size,
            waitForConnections: true,
            queueLimit        : 0
        });
        pool.on('connection', newConnection => newConnection.query(SESSION_SQL));
        return pool;
    }

    initialize() {
        if (this.initialized) {
            return Promise.resolve();
        }
        this.initialized = true;
        return createDatabase(this.connection, this.databaseName, this.versionTable)
            .then(isEmpty => {
                this.pool = this._createPool(this.connection);
                // reads a caller marks as able to lag (this.reader.all) go
                // to a replica when one is set; everything else, and
                // everything when none is set, goes to the server written to
                if (this.connection.READ_HOST) {
                    const readPool = this._createPool({
                        ...this.connection,
                        PASSWORD   : this.connection.PASSWORD,
                        HOST       : this.connection.READ_HOST,
                        PORT       : this.connection.READ_PORT || this.connection.PORT,
                        SOCKET_PATH: undefined
                    });
                    this.readPool  = readPool;
                    this.reader    = {
                        all: (sql, ...data) => this._query(readPool, 'all', sql, ...data),
                        get: (sql, ...data) => this._query(readPool, 'get', sql, ...data)
                    };
                }
                if (!isEmpty) {
                    return;
                }
                return query(this.pool, fs.readFileSync(this.initScriptFile, 'utf8'));
            })
            .then(() => this._createProcedures())
            .catch(error => {
                this.initialized = false;
                throw toSqliteError(error);
            });
    }

    // the procedures are part of the node's code, not of its data: they are
    // made again whenever the node's procedure version or the script itself
    // is not the one the database's were made from
    _createProcedures() {
        if (!this.procedureScriptFile) {
            return Promise.resolve();
        }
        const statements = readProcedureScript(this.procedureScriptFile, this.shardZero);
        const version    = `${this.procedureVersion}:${crypto.createHash('sha256').update(statements.join('\n')).digest('hex').substring(0, 16)}`;
        return query(this.pool, 'SELECT `value` FROM schema_information WHERE `key` = \'procedure_version\'')
            .then(rows => {
                if (rows.length > 0 && rows[0].value === version) {
                    return;
                }
                return statements
                    .reduce((pipeline, statement) => pipeline.then(() => query(this.pool, statement)), Promise.resolve())
                    .then(() => query(this.pool, `REPLACE INTO schema_information (\`key\`, \`value\`) VALUES ('procedure_version', ${mysql.escape(version)})`));
            });
    }

    _getParameterAndCallback(...parameters) {
        if (parameters.length === 1) {
            return {
                callback  : parameters[0],
                parameters: undefined
            };
        }
        return {
            callback  : parameters[1],
            parameters: parameters[0]
        };
    }

    _send(target, text, attempt = 1) {
        return query(target, text).catch(error => {
            if (RETRY_CODES.has(error.code) && attempt < RETRY_MAX) {
                return new Promise(resolve => setTimeout(resolve, 5 * attempt * attempt))
                    .then(() => this._send(target, text, attempt + 1));
            }
            throw error;
        });
    }

    _query(target, type, sql, ...data) {
        const {
                  callback,
                  parameters
              } = this._getParameterAndCallback(...data);
        if (this.initialized === false || this.closed === true || !this.pool) {
            return callback({
                error  : 'database_closed',
                message: 'database closed'
            });
        }
        let compiled, text, textOnDuplicate;
        try {
            compiled        = compileCached(sql, {shardZero: this.shardZero});
            text            = render(compiled, parameters, mysql.escape);
            textOnDuplicate = compiled.onDuplicate && render(compiled.onDuplicate, parameters, mysql.escape);
        }
        catch (error) {
            return callback(error);
        }
        if (compiled.count === 0) {
            // a statement only SQLite has (PRAGMA, VACUUM, ATTACH)
            return type === 'run' ? callback.call({changes: 0, lastID: 0}, null) : callback(null, type === 'all' ? [] : undefined);
        }
        if (compiled.read === undefined) {
            compiled.read = isRead(text);
        }
        const send = () => this._send(target, text)
            // an upsert with a condition (dialect.js): the row's key is taken, so the stored row is updated where the condition holds
                                 .catch(error => error.code === 'ER_DUP_ENTRY' && textOnDuplicate ? this._send(target, textOnDuplicate) : Promise.reject(error));
        (compiled.read ? send() : this._write(send))
            .then(result => {
                if (type === 'run') {
                    const last = Array.isArray(result) ? result[result.length - 1] : result;
                    return callback.call({
                        changes: last ? last.affectedRows : 0,
                        lastID : last ? last.insertId : 0
                    }, null);
                }
                if (type === 'exec') {
                    return callback(null);
                }
                // a CALL answers its rows and then its own result
                const rows = Array.isArray(result) && Array.isArray(result[0]) ? result[0] : Array.isArray(result) ? result : [];
                callback(null, type === 'get' ? rows[0] : rows);
            })
            .catch(error => {
                TRACE && process.stderr.write(`[mysql] ${error.code}: ${error.sqlMessage || error.message}\n  statement: ${String(sql).replace(/\s+/g, ' ').substring(0, 2000)}\n`);
                callback(toSqliteError(error));
            });
    }

    all(sql, ...parameters) {
        this._query(this.pool, 'all', sql, ...parameters);
    }

    get(sql, ...parameters) {
        this._query(this.pool, 'get', sql, ...parameters);
    }

    run(sql, ...parameters) {
        this._query(this.pool, 'run', sql, ...parameters);
    }

    exec(sql, ...parameters) {
        this._query(this.pool, 'exec', sql, ...parameters);
    }

    /**
     * a script that is mysql's own sql (a migration of scripts/migration/mysql),
     * sent as it is
     */
    execNative(sql, callback) {
        if (this.initialized === false || this.closed === true || !this.pool) {
            return callback({
                error  : 'database_closed',
                message: 'database closed'
            });
        }
        this._write(() => query(this.pool, sql)).then(() => callback(null)).catch(error => callback(toSqliteError(error)));
    }

    /**
     * the statements in one transaction, on one connection: every one of
     * them, or none. resolves the rows each changed.
     */
    runTransaction(statements) {
        if (this.initialized === false || this.closed === true || !this.pool) {
            return Promise.reject({
                error  : 'database_closed',
                message: 'database closed'
            });
        }
        return this._write(() => this._runTransaction(statements));
    }

    _runTransaction(statements, attempt = 1) {
        let texts;
        try {
            texts = statements.map(({sql, parameters}) => {
                const compiled = compileCached(sql, {shardZero: this.shardZero});
                return compiled.count === 0 ? null : {
                    text       : render(compiled, parameters, mysql.escape),
                    onDuplicate: compiled.onDuplicate && render(compiled.onDuplicate, parameters, mysql.escape)
                };
            });
        }
        catch (error) {
            return Promise.reject(error);
        }
        return new Promise((resolve, reject) => {
            this.pool.getConnection((error, connection) => {
                if (error) {
                    return reject(toSqliteError(error));
                }
                const changes = [];
                query(connection, 'START TRANSACTION')
                    .then(() => texts.reduce((pipeline, statement) => pipeline.then(() => statement === null ? changes.push(0) : query(connection, statement.text)
                        .catch(error => error.code === 'ER_DUP_ENTRY' && statement.onDuplicate ? query(connection, statement.onDuplicate) : Promise.reject(error))
                        .then(result => changes.push(result.affectedRows))), Promise.resolve()))
                    .then(() => query(connection, 'COMMIT'))
                    .then(() => {
                        connection.release();
                        resolve(changes);
                    })
                    .catch(transactionError => {
                        query(connection, 'ROLLBACK')
                            .catch(() => connection.destroy())
                            .then(() => {
                                connection.release();
                                if (RETRY_CODES.has(transactionError.code) && attempt < RETRY_MAX) {
                                    return setTimeout(() => this._runTransaction(statements, attempt + 1).then(resolve, reject), 5 * attempt * attempt);
                                }
                                reject(toSqliteError(transactionError));
                            });
                    });
            });
        });
    }

    /**
     * calls a stored procedure of this database. resolves the rows of its
     * first result, or an empty list when it answers none.
     */
    call(name, parameters = []) {
        if (this.initialized === false || this.closed === true || !this.pool) {
            return Promise.reject({
                error  : 'database_closed',
                message: 'database closed'
            });
        }
        const text = `CALL ${mysql.escapeId(name)}(${parameters.map(parameter => mysql.escape(parameter === undefined ? null : parameter)).join(', ')})`;
        return this._write(() => this._send(this.pool, text))
                   .then(result => Array.isArray(result) && Array.isArray(result[0]) ? result[0] : [])
                   .catch(error => {
                       throw toSqliteError(error);
                   });
    }

    serialize(callback) {
        callback();
    }

    close(callback) {
        this.closed = true;
        if (!this.pool) {
            return callback();
        }
        const pools = [this.pool, this.readPool].filter(Boolean);
        this.pool   = null;
        let left    = pools.length, firstError = null;
        pools.forEach(pool => pool.end(error => {
            firstError = firstError || error;
            if (--left === 0) {
                callback(firstError);
            }
        }));
    }
}
