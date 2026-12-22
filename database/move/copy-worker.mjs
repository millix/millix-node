// The thread that moves rows between the two engines (database/move/move.js
// tells it what to do). It has its own connections, one side SQLite and the
// other MySQL, so the node goes on reading and writing on its own while a
// table is copied. It needs only sqlite3 and mysql2: a worker thread is not
// compiled by babel when the node runs from source.
//
// A row is moved as it is. Four tables have a row_cursor column in MySQL that
// stands for SQLite's rowid (the API hands it out as a cursor): it is filled
// from the rowid on the way to MySQL and becomes the rowid on the way back.
import {parentPort} from 'worker_threads';
import mysql from 'mysql2/promise';
import sqlite3 from 'sqlite3';

const ROW_CURSOR     = 'row_cursor';
const CHANGE_TABLE   = 'database_move_change';
const PROGRESS_TABLE = 'database_move_progress';
const BATCH_ROWS     = 1000;
const BATCH_BYTES    = 4 * 1024 * 1024;
// rows of one SQLite INSERT: more parameters than SQLite takes would be refused
const SQLITE_PARAMETERS = 30000;
const KEY_CHUNK      = 200;
const SAMPLE_TABLE   = 100000;
const SAMPLE_PARTS   = 20;
const BUSY_TIMEOUT   = 60000;

const quoted   = name => `\`${name}\``;
const listOf   = names => names.map(quoted).join(', ');
const sameValue = (a, b) => a === b || (a === null || a === undefined ? b === null || b === undefined : b !== null && b !== undefined && String(a) === String(b));

class SqliteSide {
    constructor({file}) {
        this.file = file;
        this.turn = Promise.resolve();
    }

    open() {
        return new Promise((resolve, reject) => {
            this.database = new sqlite3.Database(this.file, sqlite3.OPEN_READWRITE, err => {
                if (err) {
                    return reject(new Error(`${this.file}: ${err.message}`));
                }
                this.database.configure('busyTimeout', BUSY_TIMEOUT);
                resolve();
            });
        });
    }

    all(sql, parameters = []) {
        return new Promise((resolve, reject) => this.database.all(sql, parameters, (err, rows) => err ? reject(err) : resolve(rows)));
    }

    run(sql, parameters = []) {
        return new Promise((resolve, reject) => this.database.run(sql, parameters, err => err ? reject(err) : resolve()));
    }

    // one transaction at a time on the connection
    transaction(fn) {
        const done = this.turn.then(async() => {
            await this.run('BEGIN IMMEDIATE');
            try {
                await fn();
                await this.run('COMMIT');
            }
            catch (error) {
                await this.run('ROLLBACK').catch(() => undefined);
                throw error;
            }
        });
        this.turn = done.catch(() => undefined);
        return done;
    }

    async count(table) {
        return Number((await this.all(`SELECT COUNT(*) AS count FROM ${quoted(table)}`))[0].count);
    }

    /**
     * the rows after `last` in the table's own order (its rowid)
     */
    async read(spec, last, limit) {
        const rows = await this.all(`SELECT rowid AS _cursor, ${listOf(spec.columns)} FROM ${quoted(spec.table)} ${last === null ? '' : 'WHERE rowid > ?'} ORDER BY rowid LIMIT ${limit}`, last === null ? [] : [last]);
        return {rows, last: rows.length ? rows[rows.length - 1]._cursor : last};
    }

    async readKeys(spec, keyList) {
        const where = keyList.map(() => `(${spec.key.map(column => `${quoted(column)} = ?`).join(' AND ')})`).join(' OR ');
        return this.all(`SELECT rowid AS _cursor, ${listOf(spec.columns)} FROM ${quoted(spec.table)} WHERE ${where}`, keyList.flat());
    }

    async cursorRange(table) {
        const [range] = await this.all(`SELECT MIN(rowid) AS first, MAX(rowid) AS last FROM ${quoted(table)}`);
        return range;
    }

    async insert(spec, rows, verb) {
        const columns = [...(spec.hasCursor ? ['rowid'] : []), ...spec.columns];
        const size    = Math.max(1, Math.floor(SQLITE_PARAMETERS / columns.length));
        for (let at = 0; at < rows.length; at += size) {
            const part = rows.slice(at, at + size);
            await this.run(`${verb} INTO ${quoted(spec.table)} (${columns.join(', ').replace(/(\w+)/g, '`$1`')}) VALUES ${part.map(() => `(${columns.map(() => '?').join(', ')})`).join(', ')}`,
                part.flatMap(row => [...(spec.hasCursor ? [row._cursor] : []), ...spec.columns.map(column => row[column])]));
        }
    }

    // replace: rows that may be there already. a fresh copy inserts, and only a
    // batch that meets a row already there (a copy gone on with after a stop,
    // a row that moved) is written again as a replacement
    write(spec, rows, {replace = false, after} = {}) {
        return this.transaction(async() => {
            if (replace) {
                await this.insert(spec, rows, 'INSERT OR REPLACE');
                return after && after(this);
            }
            try {
                await this.run('SAVEPOINT rows');
                await this.insert(spec, rows, 'INSERT');
                await this.run('RELEASE rows');
            }
            catch (error) {
                if (!/UNIQUE constraint/.test(error.message)) {
                    throw error;
                }
                await this.run('ROLLBACK TO rows');
                await this.run('RELEASE rows');
                await this.insert(spec, rows, 'INSERT OR REPLACE');
            }
            after && await after(this);
        });
    }

    remove(spec, keyList) {
        return this.transaction(async() => {
            for (const key of keyList) {
                await this.run(`DELETE FROM ${quoted(spec.table)} WHERE ${spec.key.map(column => `${quoted(column)} = ?`).join(' AND ')}`, key);
            }
        });
    }

    empty(table) {
        return this.run(`DELETE FROM ${quoted(table)}`);
    }

    async changes(table, after, upTo, limit) {
        const rows = await this.all(`SELECT change_id, row_key FROM ${CHANGE_TABLE} WHERE change_id > ? AND change_id <= ? AND table_name = ? ORDER BY change_id LIMIT ${limit}`, [after, upTo, table]);
        return rows.map(row => ({id: row.change_id, key: row.row_key}));
    }

    newestChange() {
        return this.all(`SELECT COALESCE(MAX(change_id), 0) AS newest FROM ${CHANGE_TABLE}`).then(([row]) => Number(row.newest));
    }

    /**
     * a table's row count and the newest note, as they are at one moment: one
     * statement reads one state of the database
     */
    moment(table) {
        return this.all(`SELECT (SELECT COALESCE(MAX(change_id), 0) FROM ${CHANGE_TABLE}) AS newest, (SELECT COUNT(*) FROM ${quoted(table)}) AS count`).then(([row]) => ({newest: Number(row.newest), count: Number(row.count)}));
    }

    note(table, keyList) {
        return this.run(`INSERT INTO ${CHANGE_TABLE} (table_name, row_key) VALUES ${keyList.map(() => '(?, ?)').join(', ')}`, keyList.flatMap(key => [table, JSON.stringify(key)]));
    }

    changeCount(after) {
        return this.all(`SELECT COUNT(*) AS count FROM ${CHANGE_TABLE} WHERE change_id > ?`, [after]).then(([row]) => Number(row.count));
    }

    saveProgress(table, {last, copied, done, applied, checked}) {
        return this.run(`INSERT OR REPLACE INTO ${PROGRESS_TABLE} (table_name, last_key, copied, is_done, applied, checked) VALUES (?, ?, ?, ?, ?, ?)`, [table, JSON.stringify(last), copied, done ? 1 : 0, applied, JSON.stringify(checked)]);
    }

    readProgress() {
        return this.all(`SELECT * FROM ${PROGRESS_TABLE}`);
    }

    close() {
        return this.turn.then(() => new Promise((resolve, reject) => this.database.close(err => err ? reject(err) : resolve())));
    }
}

class MysqlSide {
    constructor({options}) {
        this.options = options;
    }

    open() {
        this.pool = mysql.createPool({
            ...this.options,
            waitForConnections: true,
            supportBigNumbers : true,
            dateStrings       : true
        });
        // a value MySQL would cut or change is an error, whatever the server's own setting
        this.pool.on('connection', connection => connection.query('SET SESSION sql_mode = \'STRICT_ALL_TABLES,NO_AUTO_VALUE_ON_ZERO,NO_ENGINE_SUBSTITUTION\''));
        return this.all('SELECT 1');
    }

    all(sql, parameters = []) {
        return this.pool.query(sql, parameters).then(([rows]) => rows);
    }

    async transaction(fn, begin = 'START TRANSACTION') {
        const connection = await this.pool.getConnection();
        try {
            // a snapshot is kept only at this level, whatever the server's own setting
            await connection.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
            await connection.query(begin);
            await fn(connection);
            await connection.query('COMMIT');
        }
        catch (error) {
            await connection.query('ROLLBACK').catch(() => undefined);
            throw error;
        }
        finally {
            connection.release();
        }
    }

    async count(table) {
        return Number((await this.all(`SELECT COUNT(*) AS count FROM ${quoted(table)}`))[0].count);
    }

    /**
     * the rows after `last` in the table's own order: its row_cursor, or its key
     */
    async read(spec, last, limit) {
        const cursor = spec.hasCursor ? `${ROW_CURSOR} AS _cursor, ` : '';
        const order  = spec.hasCursor ? [ROW_CURSOR] : spec.key;
        let where    = '';
        let values   = [];
        if (last !== null) {
            const from = [].concat(last);
            // the first column alone bounds the range the key is read in; the
            // rest leaves out what was read already
            const later = order.map((column, i) => `(${order.slice(0, i).map(before => `${quoted(before)} = ? AND `).join('')}${quoted(column)} > ?)`).join(' OR ');
            where       = `WHERE ${quoted(order[0])} >= ? AND (${later})`;
            values      = [from[0], ...order.flatMap((column, i) => from.slice(0, i + 1))];
        }
        const rows = await this.all(`SELECT ${cursor}${listOf(spec.columns)} FROM ${quoted(spec.table)} ${where} ORDER BY ${listOf(order)} LIMIT ${limit}`, values);
        const end  = rows[rows.length - 1];
        return {rows, last: !end ? last : spec.hasCursor ? end._cursor : spec.key.map(column => end[column])};
    }

    readKeys(spec, keyList) {
        const cursor = spec.hasCursor ? `${ROW_CURSOR} AS _cursor, ` : '';
        return this.all(`SELECT ${cursor}${listOf(spec.columns)} FROM ${quoted(spec.table)} WHERE ${keyList.map(() => `(${spec.key.map(column => `${quoted(column)} = ?`).join(' AND ')})`).join(' OR ')}`, keyList.flat());
    }

    insert(connection, spec, rows, verb) {
        const columns = [...spec.columns, ...(spec.hasCursor ? [ROW_CURSOR] : [])];
        return connection.query(`${verb} INTO ${quoted(spec.table)} (${listOf(columns)}) VALUES ?`, [rows.map(row => [...spec.columns.map(column => row[column]), ...(spec.hasCursor ? [row._cursor] : [])])]);
    }

    write(spec, rows, {replace = false, after} = {}) {
        return this.transaction(async connection => {
            if (replace) {
                await this.insert(connection, spec, rows, 'REPLACE');
                return after && after(this, connection);
            }
            try {
                await this.insert(connection, spec, rows, 'INSERT');
            }
            catch (error) {
                if (error.code !== 'ER_DUP_ENTRY') {
                    throw error;
                }
                // only the statement was undone: the transaction goes on
                await this.insert(connection, spec, rows, 'REPLACE');
            }
            after && await after(this, connection);
        });
    }

    remove(spec, keyList) {
        return this.transaction(connection => connection.query(`DELETE FROM ${quoted(spec.table)} WHERE ${keyList.map(() => `(${spec.key.map(column => `${quoted(column)} = ?`).join(' AND ')})`).join(' OR ')}`, keyList.flat()));
    }

    empty(table) {
        return this.all(`DELETE FROM ${quoted(table)}`);
    }

    async changes(table, after, upTo, limit) {
        const rows = await this.all(`SELECT change_id, row_key FROM ${CHANGE_TABLE} WHERE table_name = ? AND change_id <= ? ORDER BY change_id LIMIT ${limit}`, [table, upTo]);
        return rows.map(row => ({id: row.change_id, key: typeof row.row_key === 'string' ? row.row_key : JSON.stringify(row.row_key)}));
    }

    newestChange() {
        return this.all(`SELECT COALESCE(MAX(change_id), 0) AS newest FROM ${CHANGE_TABLE}`).then(([row]) => Number(row.newest));
    }

    async moment(table) {
        let moment;
        await this.transaction(async connection => {
            const [[{newest}]] = await connection.query(`SELECT COALESCE(MAX(change_id), 0) AS newest FROM ${CHANGE_TABLE}`);
            const [[{count}]]  = await connection.query(`SELECT COUNT(*) AS count FROM ${quoted(table)}`);
            moment             = {newest: Number(newest), count: Number(count)};
        }, 'START TRANSACTION WITH CONSISTENT SNAPSHOT');
        return moment;
    }

    note(table, keyList) {
        return this.all(`INSERT INTO ${CHANGE_TABLE} (table_name, row_key) VALUES ?`, [keyList.map(key => [table, JSON.stringify(key)])]);
    }

    changeCount() {
        return this.count(CHANGE_TABLE);
    }

    forget(idList) {
        return this.all(`DELETE FROM ${CHANGE_TABLE} WHERE change_id IN (?)`, [idList]);
    }

    saveProgress(table, {last, copied, done, applied, checked}, connection = this.pool) {
        return connection.query(`REPLACE INTO ${PROGRESS_TABLE} (table_name, last_key, copied, is_done, applied, checked) VALUES (?, ?, ?, ?, ?, ?)`, [table, JSON.stringify(last), copied, done ? 1 : 0, applied, JSON.stringify(checked)]);
    }

    readProgress() {
        return this.all(`SELECT * FROM ${PROGRESS_TABLE}`);
    }

    close() {
        return this.pool.end();
    }
}

const sideOf = side => side.engine === 'sqlite' ? new SqliteSide(side) : new MysqlSide(side);
const pairs  = new Map();

/**
 * the tables both sides have, as SQLite describes them: columns, key (the
 * primary key, or the unique columns of a table without one) and whether
 * MySQL keeps SQLite's rowid beside each row
 */
async function describe(pair, except) {
    const {source, target} = pair;
    const sqlite           = source instanceof SqliteSide ? source : target;
    const mysqlSide        = source instanceof SqliteSide ? target : source;
    const own              = [CHANGE_TABLE, PROGRESS_TABLE, 'database_move'];
    const mysqlColumns     = new Map();
    for (const {tableName, columnName} of await mysqlSide.all('SELECT table_name AS tableName, column_name AS columnName FROM information_schema.columns WHERE table_schema = DATABASE()')) {
        mysqlColumns.has(tableName) || mysqlColumns.set(tableName, new Set());
        mysqlColumns.get(tableName).add(columnName);
    }
    const tableList = (await sqlite.all('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name')).map(row => row.name).filter(name => !own.includes(name) && !except.includes(name));
    const extra     = [...mysqlColumns.keys()].filter(name => !own.includes(name) && !except.includes(name) && !tableList.includes(name));
    if (extra.length > 0) {
        throw new Error(`table ${extra.join(', ')} is in MySQL only`);
    }
    pair.specs = new Map();
    for (const table of tableList) {
        const info    = await sqlite.all(`PRAGMA table_info(${quoted(table)})`);
        const columns = info.map(column => column.name);
        const twin    = mysqlColumns.get(table);
        const missing = twin ? [...columns.filter(column => !twin.has(column)), ...[...twin].filter(column => column !== ROW_CURSOR && !columns.includes(column))] : [];
        if (!twin || missing.length > 0) {
            throw new Error(twin ? `table ${table} differs between the two databases (${missing.join(', ')})` : `table ${table} is in SQLite only`);
        }
        let key = info.filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => column.name);
        if (key.length === 0) {
            const unique = (await sqlite.all(`PRAGMA index_list(${quoted(table)})`)).find(index => index.unique);
            key          = unique ? (await sqlite.all(`PRAGMA index_info(${quoted(unique.name)})`)).map(column => column.name) : [];
        }
        if (key.length === 0) {
            throw new Error(`table ${table} has no key`);
        }
        pair.specs.set(table, {
            table,
            columns,
            key,
            hasCursor: twin.has(ROW_CURSOR)
        });
    }
    return [...pair.specs.values()];
}

const bytesOf = row => {
    let bytes = 0;
    for (const value of Object.values(row)) {
        bytes += typeof value === 'string' ? value.length : 8;
    }
    return bytes;
};

// a batch as writes of at most BATCH_BYTES: MySQL refuses a longer statement
function parts(rows) {
    const list = [[]];
    let bytes  = 0;
    for (const row of rows) {
        const size = bytesOf(row);
        if (bytes + size > BATCH_BYTES && list[list.length - 1].length > 0) {
            list.push([]);
            bytes = 0;
        }
        list[list.length - 1].push(row);
        bytes += size;
    }
    return list;
}

// the row's columns that are not the same on both sides, or 'missing'
function difference(spec, row, twin) {
    return !twin ? 'missing' : [...spec.columns, ...(spec.hasCursor ? ['_cursor'] : [])].find(column => !sameValue(row[column], twin[column]));
}

const keyOf = (spec, row) => spec.key.map(column => row[column]);

/**
 * the rows given that are not the same on the other side: [{key, column}]
 */
async function differing(spec, rows, other) {
    const list = [];
    for (let at = 0; at < rows.length; at += KEY_CHUNK) {
        const part  = rows.slice(at, at + KEY_CHUNK);
        const twins = new Map((await other.readKeys(spec, part.map(row => keyOf(spec, row)))).map(row => [JSON.stringify(keyOf(spec, row)), row]));
        for (const row of part) {
            const column = difference(spec, row, twins.get(JSON.stringify(keyOf(spec, row))));
            column && list.push({key: keyOf(spec, row), column});
        }
    }
    return list;
}

/**
 * brings the noted changes of a table to the target, up to a note
 */
async function applyNotes(pair, spec, upTo) {
    const {source, target} = pair;
    const state            = pair.progress.get(spec.table);
    let applied            = 0;
    for (; ;) {
        const changes = await source.changes(spec.table, state.applied, upTo, BATCH_ROWS);
        if (changes.length === 0) {
            break;
        }
        const keys = [...new Set(changes.map(change => JSON.stringify(JSON.parse(change.key))))];
        for (let at = 0; at < keys.length; at += KEY_CHUNK) {
            const part  = keys.slice(at, at + KEY_CHUNK);
            const rows  = await source.readKeys(spec, part.map(key => JSON.parse(key)));
            const there = new Set(rows.map(row => JSON.stringify(keyOf(spec, row))));
            const gone  = part.filter(key => !there.has(key));
            if (gone.length > 0) {
                await target.remove(spec, gone.map(key => JSON.parse(key)));
            }
            for (const piece of rows.length > 0 ? parts(rows) : []) {
                await target.write(spec, piece, {replace: true});
            }
        }
        applied += changes.length;
        if (source.forget) {
            // MySQL's writers commit out of the order of their numbers:
            // what was read is taken out by its own number
            await source.forget(changes.map(change => change.id));
        }
        else {
            state.applied = changes[changes.length - 1].id;
            await target.saveProgress(spec.table, state);
        }
    }
    if (!source.forget && upTo > state.applied) {
        // a table that had no change is as new as the newest note there was
        state.applied = upTo;
        await target.saveProgress(spec.table, state);
    }
    return applied;
}

const actions = {
    async open({pair: id, source, target, except}) {
        const pair = {source: sideOf(source), target: sideOf(target), progress: new Map()};
        await pair.source.open();
        await pair.target.open();
        pairs.set(id, pair);
        const specs = await describe(pair, except);
        for (const row of await pair.target.readProgress()) {
            pair.progress.set(row.table_name, {
                last   : JSON.parse(row.last_key),
                copied : Number(row.copied),
                done   : !!row.is_done,
                applied: Number(row.applied),
                checked: JSON.parse(row.checked)
            });
        }
        return specs;
    },

    count({pair: id, table}) {
        return pairs.get(id).source.count(table);
    },

    /**
     * copies a table from where an earlier copy stopped, or from its
     * beginning when again is true
     */
    async copy({pair: id, table, again}, progressed) {
        const pair             = pairs.get(id);
        const {source, target} = pair;
        const spec             = pair.specs.get(table);
        let state              = again ? undefined : pair.progress.get(table);
        if (!state) {
            await target.empty(table);
            state = {last: null, copied: 0, done: false, applied: 0, checked: null};
        }
        // the next rows are read while the ones before are written
        let ahead = state.done ? null : source.read(spec, state.last, BATCH_ROWS);
        while (ahead) {
            const {rows, last} = await ahead;
            if (rows.length === 0) {
                break;
            }
            ahead = rows.length < BATCH_ROWS ? null : source.read(spec, last, BATCH_ROWS);
            ahead && ahead.catch(() => undefined);
            for (const part of parts(rows)) {
                const end    = part[part.length - 1];
                state.copied += part.length;
                state.last   = spec.hasCursor || source instanceof SqliteSide ? end._cursor : keyOf(spec, end);
                await target.write(spec, part, {after: (side, connection) => side.saveProgress(table, state, connection)});
            }
            progressed(state.copied);
        }
        state.done = true;
        await target.saveProgress(table, state);
        pair.progress.set(table, state);
        return state.copied;
    },

    /**
     * compares every row of the source's table with its copy, beside the
     * running node, and notes each that differs as changed: it is brought
     * over like any other. resolves the keys that differed
     */
    async check({pair: id, table}, progressed) {
        const pair             = pairs.get(id);
        const {source, target} = pair;
        const spec             = pair.specs.get(table);
        const state            = pair.progress.get(table);
        const found            = [];
        let checked            = 0;
        while (state.checked !== 'all') {
            const {rows, last} = await source.read(spec, state.checked, BATCH_ROWS);
            const different    = await differing(spec, rows, target);
            if (different.length > 0) {
                await source.note(table, different.map(({key}) => key));
                found.push(...different);
            }
            checked       += rows.length;
            state.checked = rows.length < BATCH_ROWS ? 'all' : last;
            await target.saveProgress(table, state);
            progressed(checked);
        }
        return found;
    },

    /**
     * of the keys given, those whose rows are still not the same
     */
    async differ({pair: id, table, keys}) {
        const {source, target, specs} = pairs.get(id);
        const list                    = [];
        for (let at = 0; at < keys.length; at += KEY_CHUNK) {
            list.push(...await differing(specs.get(table), await source.readKeys(specs.get(table), keys.slice(at, at + KEY_CHUNK)), target));
        }
        return list;
    },

    /**
     * brings to the target every row of the table noted as changed so far
     */
    async apply({pair: id, table}) {
        const pair = pairs.get(id);
        return applyNotes(pair, pair.specs.get(table), await pair.source.newestChange());
    },

    /**
     * whether the target has as many rows as the source had at one moment,
     * with the changes noted up to it brought over. every copied row was
     * compared, so the same number means the same rows. resolves what
     * differs, or null
     */
    async tally({pair: id, table}) {
        const pair   = pairs.get(id);
        const moment = await pair.source.moment(table);
        await applyNotes(pair, pair.specs.get(table), moment.newest);
        const there = await pair.target.count(table);
        return there === moment.count ? null : `${moment.count} rows, ${there} copied`;
    },

    /**
     * how many noted changes wait to be brought over
     */
    async waiting({pair: id, tables}) {
        const pair = pairs.get(id);
        if (pair.source.forget) {
            return pair.source.changeCount();
        }
        return pair.source.changeCount(Math.min(...tables.map(table => pair.progress.get(table)?.applied || 0)));
    },

    /**
     * whether the table is the same on both sides, while nothing writes
     * either: its row count (unless counted before), then every row of a
     * table up to SAMPLE_TABLE rows, or rows from SAMPLE_PARTS places of a
     * larger one. resolves what differs, or null
     */
    async compare({pair: id, table, isCounted}) {
        const {source, target, specs} = pairs.get(id);
        const spec                    = specs.get(table);
        const sqlite                  = source instanceof SqliteSide ? source : target;
        const other                   = source instanceof SqliteSide ? target : source;
        let whole                     = false;
        if (!isCounted) {
            const [here, there] = await Promise.all([source.count(table), target.count(table)]);
            if (here !== there) {
                return `${here} rows, ${there} copied`;
            }
            whole = here <= SAMPLE_TABLE;
        }
        const range  = await sqlite.cursorRange(table);
        const starts = whole || range.first === null ? [null] : Array.from({length: SAMPLE_PARTS}, (_, i) => Math.floor(range.first + (range.last - range.first) * i / SAMPLE_PARTS) - 1);
        for (const start of starts) {
            let last = start;
            for (; ;) {
                const read = await sqlite.read(spec, last, KEY_CHUNK * 2);
                last       = read.last;
                const [different] = await differing(spec, read.rows, other);
                if (different) {
                    return `a row differs (${different.column})`;
                }
                if (!whole || read.rows.length === 0) {
                    break;
                }
            }
        }
        return null;
    },

    run({pair: id, side, sql, parameters}) {
        return pairs.get(id)[side].all(sql, parameters);
    },

    async close({pair: id}) {
        const pair = pairs.get(id);
        pairs.delete(id);
        if (pair) {
            await pair.source.close();
            await pair.target.close();
        }
    }
};

parentPort.on('message', async({id, action, data}) => {
    try {
        const result = await actions[action](data, copied => parentPort.postMessage({id, progress: copied}));
        parentPort.postMessage({id, result});
    }
    catch (error) {
        parentPort.postMessage({id, error: {message: error.sqlMessage || error.message, code: error.code}});
    }
});
