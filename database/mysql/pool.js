// The MySQL version's connection pool. The repositories' MySQL files
// (database/repositories/mysql/) send it MySQL statements written by hand for
// MySQL; nothing here rewrites a statement. A method of several statements is
// one stored procedure, reached with call(). A method not yet written for
// MySQL still calls the SQLite surface (run, get, all, exec, serialize), and
// that throws, naming the statement, so the tests show what is left to write.
import fs from 'fs';
import mysql from 'mysql2/promise';
import WriteRevision from '../write-revision';

/**
 * how to reach the server: config.DATABASE_CONNECTION of the mysql engine
 * (host, port or socket, user, password or password file) and the database
 */
export function connectionOptions(connection, database) {
    const options = {
        user    : connection.USER,
        password: readPassword(connection),
        database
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

function readPassword(connection) {
    if (connection.PASSWORD) {
        return connection.PASSWORD;
    }
    if (connection.PASSWORD_FILE) {
        return fs.readFileSync(connection.PASSWORD_FILE, 'utf8').replace(/\r?\n$/, '');
    }
    return '';
}

// MILLIX_SQL_LOG names a file: every statement and its values are appended to
// it, one JSON line each, with the database it ran in (the explain check
// reads it)
function logStatement(database, sql, values) {
    const file = process.env.MILLIX_SQL_LOG;
    if (file) {
        fs.appendFileSync(file, JSON.stringify({
            database,
            sql,
            values
        }) + '\n');
    }
}

function sqliteStatement(sql) {
    const text = typeof sql === 'string' ? sql : String(sql);
    return new Error(`SQLite statement sent to MySQL: ${text.trim().substring(0, 60)}`);
}

// the result sets of a CALL: mysql2 gives one array per SELECT the procedure
// ran, then the status of the CALL itself
function callResultSets(result) {
    return Array.isArray(result) ? result.filter(set => Array.isArray(set)) : [];
}

// a parameter as SQLite's driver binds it: a Date is its milliseconds (the
// node passes ntp.now() for dates kept as numbers, e.g. the job engine's
// last_date_begin); mysql2 would send a DATETIME text a BIGINT column refuses
function bound(params) {
    return params.map(value => value instanceof Date ? value.getTime() : value);
}

/**
 * one connection's statements: what transaction(fn) hands fn
 */
class Session {
    constructor(target, databaseName) {
        this.target       = target;
        this.databaseName = databaseName;
    }

    query(sql, params = []) {
        params = bound(params);
        logStatement(this.databaseName, sql, params);
        return this.target.query(sql, params).then(([rows]) => rows);
    }

    call(procedure, args = []) {
        args      = bound(args);
        const sql = `CALL ${mysql.escapeId(procedure)}(${args.map(() => '?').join(', ')})`;
        logStatement(this.databaseName, sql, args);
        return this.target.query(sql, args).then(([result]) => callResultSets(result));
    }
}

export class Pool {
    /**
     * connection: config.DATABASE_CONNECTION of the mysql engine;
     * databaseName: the MySQL database this pool's statements run in
     */
    constructor(connection, databaseName, initScriptFile, options = {}) {
        this.connection     = connection;
        this.databaseName   = databaseName;
        this.initScriptFile = initScriptFile;
        this.options        = options;
        this.shardZero      = options.shardZero ? mysql.escapeId(options.shardZero) : undefined;
        this.pool           = mysql.createPool({
            ...connectionOptions(connection, databaseName),
            connectionLimit   : options.size || connection.CONNECTION_LIMIT || 10,
            waitForConnections: true
        });
        this.session        = new Session(this.pool, databaseName);
        this._writes        = new WriteRevision();
    }

    get writeRevision() {
        return this._writes.current;
    }

    /**
     * runs a MySQL statement; resolves its rows (or, for a write, its result:
     * affectedRows, insertId)
     */
    query(sql, params = []) {
        return /^\s*SELECT\b/i.test(sql) ? this.session.query(sql, params) :
               this._writes.track(() => this.session.query(sql, params));
    }

    /**
     * runs CALL procedure(args...); resolves its result sets
     */
    call(procedure, args = []) {
        return this._writes.track(() => this.session.call(procedure, args));
    }

    /**
     * runs fn(session) on one connection between START TRANSACTION and
     * COMMIT; ROLLBACK when fn fails, and the failure is passed on
     */
    transaction(fn) {
        return this._writes.track(() => this._transaction(fn));
    }

    async _transaction(fn) {
        const connection = await this.pool.getConnection();
        try {
            await connection.query('START TRANSACTION');
            let result;
            try {
                result = await fn(new Session(connection, this.databaseName));
            }
            catch (error) {
                await connection.query('ROLLBACK').catch(() => undefined);
                throw error;
            }
            await connection.query('COMMIT');
            return result;
        }
        finally {
            connection.release();
        }
    }

    close(callback) {
        const done = this._writes.track(() => this.pool.end());
        return callback ? done.then(() => callback(), callback) : done;
    }

    // the SQLite surface: a method not yet written for MySQL lands here
    run(sql) {
        throw sqliteStatement(sql);
    }

    get(sql) {
        throw sqliteStatement(sql);
    }

    all(sql) {
        throw sqliteStatement(sql);
    }

    exec(sql) {
        throw sqliteStatement(sql);
    }

    serialize() {
        throw sqliteStatement('serialize');
    }
}

export default Pool;
