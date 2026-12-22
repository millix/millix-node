// A ledger for the tests of the database switch: every table of the main
// database and of two shards with rows of every kind its columns take, and
// writes that go on while it is copied. It is made from the schema, so a
// column or a table added later is covered too.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import sqlite3 from 'sqlite3';
import choice from '../../../core/config/database-choice';
import {connectionOptions, Pool as MysqlPool} from '../../../database/mysql/pool';
import {mainDatabaseName, shardDatabaseName} from '../../../database/engine';
import {Pool as SqlitePool} from '../../../database/pool/pool';
import Schema from '../../../database/repositories/schema';

export const NODE   = 'mzPPDwP9BJvHXyvdoBSJJsCQViRTtPbcqA';
export const SHARDS = process.env.MOVE_TEST_SHARDS ? process.env.MOVE_TEST_SHARDS.split(',') : ['AyAC3kjLtjM4vktAJ5Xq6mbXKjzEqXoSsmGhhgjnkXUvjtF2M', 'qMoveTestShard5Xq6mbXKjzEqXoSsmGhhgjnkXUvjtF2Mz']; // MOVE_TEST_SHARDS: a real ledger's own
const OWN           = /^(sqlite_|database_move|schema_information$)/;
// amounts up to all the millix there is, dates, flags, text beyond ASCII, trailing spaces, nulls
const TEXTS         = ['', 'a', 'A', 'a ', 'é', 'e\u0301', '漢字', '😀', '\'"\\%_', '{"a": [1, null]}', 'x'.repeat(5000)];

export class Random {
    constructor(seed) {
        this.state = seed;
    }

    next(limit) {
        this.state = (this.state * 1103515245 + 12345) % 2147483648;
        return Math.floor(this.state / 2147483648 * limit);
    }
}

export class Sqlite {
    constructor(file) {
        this.file = file;
    }

    open() {
        return new Promise((resolve, reject) => {
            this.database = new sqlite3.Database(this.file, err => err ? reject(err) : resolve(this));
            this.database.configure('busyTimeout', 60000);
        });
    }

    all(sql, values = []) {
        return new Promise((resolve, reject) => this.database.all(sql, values, (err, rows) => err ? reject(err) : resolve(rows)));
    }

    close() {
        return new Promise(resolve => this.database.close(() => resolve()));
    }
}

export class Mysql {
    constructor(connection, name) {
        this.pool = new MysqlPool(connection, name, undefined, {size: 1});
    }

    open() {
        return Promise.resolve(this);
    }

    all(sql, values = []) {
        return this.pool.query(sql, values);
    }

    close() {
        return this.pool.close();
    }
}

/**
 * the node's databases on the engine it is on: [{id, open}]
 */
export async function databases(engine, folder) {
    if (engine === 'sqlite') {
        const main   = await new Sqlite(path.join(folder, 'millix.sqlite')).open();
        const shards = await main.all('SELECT shard_id, schema_path, schema_name FROM shard ORDER BY shard_id');
        await main.close();
        return [{id: 'main', open: () => new Sqlite(path.join(folder, 'millix.sqlite')).open()},
                ...shards.map(shard => ({id: shard.shard_id, open: () => new Sqlite(shard.schema_path + shard.schema_name).open()}))];
    }
    const connection = choice.connection('mysql');
    return [{id: 'main', open: () => new Mysql(connection, mainDatabaseName(connection)).open()},
            ...[...SHARDS].sort().map(id => ({id, open: () => new Mysql(connection, shardDatabaseName(id, connection)).open()}))];
}

const described = new Map();

/**
 * the tables of a SQLite file: {name: {columns: [{name, type, notnull}], key}}
 */
export async function describe(file) {
    if (!described.has(file)) {
        const database = await new Sqlite(file).open();
        const tables   = {};
        for (const {name, sql} of await database.all('SELECT name, sql FROM sqlite_master WHERE type = \'table\' ORDER BY name')) {
            if (OWN.test(name)) {
                continue;
            }
            const columns = await database.all(`PRAGMA table_info(\`${name}\`)`);
            const indexes = [];
            for (const index of (await database.all(`PRAGMA index_list(\`${name}\`)`)).filter(index => index.unique)) {
                indexes.push((await database.all(`PRAGMA index_info(\`${index.name}\`)`)).map(column => column.name));
            }
            for (const column of columns) {
                // how long its text may be: the type's length or a CHECK (length(column) <= n)
                const check   = new RegExp(`length\\(\\W?${column.name}\\W?\\)\\s*<=\\s*(\\d+)`, 'i').exec(sql) || /\((\d+)\)/.exec(column.type);
                column.length = check ? Number(check[1]) : 5000;
            }
            tables[name] = {
                columns,
                unique: new Set(indexes.flat()),
                key   : columns.filter(column => column.pk).sort((a, b) => a.pk - b.pk).map(column => column.name)
            };
        }
        await database.close();
        described.set(file, tables);
    }
    return described.get(file);
}

const id = (random, length = 30) => Array.from({length}, () => 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz123456789'[random.next(58)]).join('');

export function row(table, random, number) {
    return table.columns.map(column => {
        const type = column.type.toUpperCase();
        if (table.unique.has(column.name) || column.pk) {
            // unique in the row's number, in each column on its own
            return /INT/.test(type) ? number : `${id(random, 4)}${number.toString(36)}`.slice(0, column.length);
        }
        if (!column.notnull && random.next(5) === 0) {
            return null;
        }
        if (/TINYINT|SMALLINT|BOOL/.test(type)) {
            return random.next(3);
        }
        if (/INT/.test(type)) {
            return /amount|value/.test(column.name) ? [0, 1, 4294967296, 8999999999999999][random.next(4)] : 1579648257 + random.next(2e8);
        }
        return [...TEXTS[random.next(TEXTS.length)]].slice(0, column.length).join('');
    });
}

/**
 * makes a ledger on SQLite in the folder: rows in each large table, 20 in the others
 */
export async function make(folder, rows, seed = 1) {
    const connection = choice.connection('sqlite');
    const random     = new Random(seed);
    const files      = [['millix.sqlite', folder, connection.SCRIPT_INIT_MILLIX, connection.SCRIPT_MIGRATION_DIR], ...SHARDS.map(shard => [`${shard}.sqlite`, path.join(folder, 'shard/'), connection.SCRIPT_INIT_MILLIX_SHARD, connection.SCRIPT_MIGRATION_SHARD_DIR])];
    fs.mkdirSync(path.join(folder, 'shard'), {recursive: true});
    for (const [name, place, script, migrations] of files) {
        const pool = new SqlitePool(place, name, script, 1);
        await pool.initialize();
        const schema = new Schema(pool);
        for (let version = parseInt(await schema.getVersion()); version < parseInt(connection.SCHEMA_VERSION); version = parseInt(await schema.getVersion())) {
            await schema.migrate(version + 1, migrations);
        }
        await new Promise(resolve => pool.close(resolve));
        const file     = path.join(place, name);
        const tables   = await describe(file);
        const database = await new Sqlite(file).open();
        await database.all('BEGIN');
        for (const [table, description] of Object.entries(tables)) {
            if (table === 'shard') {
                await database.all('DELETE FROM shard');
                for (const shard of SHARDS) {
                    await database.all('INSERT INTO shard (shard_id, shard_name, shard_type, schema_name, schema_path, is_required, node_id_origin, shard_date, node_signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [shard, 'genesis', 'protocol', `${shard}.sqlite`, path.join(folder, 'shard/'), 1, NODE, 1579648257, 'signature']);
                }
                continue;
            }
            const count = /^transaction/.test(table) ? rows : 20;
            for (let number = 1; number <= count; number++) {
                await insert(database, table, description, row(description, random, number));
            }
        }
        // gaps in the rowids, as a ledger that lived has
        await database.all('DELETE FROM transaction_output WHERE rowid % 7 = 3');
        await database.all('COMMIT');
        await database.close();
    }
}

function insert(database, table, description, values, verb = 'INSERT OR IGNORE') {
    return database.all(`${verb} INTO \`${table}\` (${description.columns.map(column => `\`${column.name}\``).join(', ')}) VALUES (${values.map(() => '?').join(', ')})`, values);
}

/**
 * writes on the ledger until told to stop, as the node does: rows added,
 * changed, replaced, taken out and with their key changed
 */
export async function write(engine, folder, schemaFolder, seed, isOver) {
    const random = new Random(seed);
    const verbs  = engine === 'sqlite' ? {add: 'INSERT OR IGNORE', replace: 'INSERT OR REPLACE'} : {add: 'INSERT IGNORE', replace: 'REPLACE'};
    let writes   = 0;
    const open   = [];
    for (const {id: name, open: opened} of await databases(engine, folder)) {
        const tables = await describe(path.join(schemaFolder, name === 'main' ? 'millix.sqlite' : `shard/${name}.sqlite`));
        open.push({database: await opened(), tables: Object.entries(tables).filter(([table]) => /^transaction/.test(table))});
    }
    while (!isOver()) {
        const {database, tables} = open[random.next(open.length)];
        const [table, description] = tables[random.next(tables.length)];
        const where  = description.key.map(column => `\`${column}\` = ?`).join(' AND ');
        const [some] = await database.all(engine === 'sqlite' ?
                                          `SELECT * FROM \`${table}\` WHERE rowid >= ? LIMIT 1` :
                                          `SELECT * FROM \`${table}\` WHERE \`${description.key[0]}\` >= ? LIMIT 1`, [engine === 'sqlite' ? 1 + random.next(3000) : id(random, 6)]);
        const plain  = description.columns.find(column => !column.pk && !description.unique.has(column.name));
        const key    = some && description.key.map(column => some[column]);
        const first  = description.columns.find(column => column.name === description.key[0]);
        const add    = verb => insert(database, table, description, some && verb === verbs.replace ? description.columns.map(column => some[column.name]) : row(description, random, (Date.now() - 1.7e12) * 100 + writes % 100), verb);
        const kinds  = [
            () => add(verbs.add),
            () => add(verbs.replace),
            () => database.all(`DELETE FROM \`${table}\` WHERE ${where}`, key),
            () => database.all(`UPDATE \`${table}\` SET \`${plain.name}\` = ? WHERE ${where}`, [row(description, random, 1)[description.columns.indexOf(plain)], ...key]),
            () => database.all(`UPDATE \`${table}\` SET \`${first.name}\` = ? WHERE ${where}`, [/INT/.test(first.type) ? (Date.now() - 1.7e12) * 100 + writes % 100 : id(random, Math.min(first.length, 30)), ...key])
        ];
        try {
            await kinds[some && plain ? random.next(kinds.length) : 0]();
            writes++;
        }
        catch (error) {
            // a key that is there already: the node's own writes meet that too
            if (!/UNIQUE|Duplicate entry/.test(error.message)) {
                throw error;
            }
        }
    }
    await Promise.all(open.map(({database}) => database.close()));
    return writes;
}

/**
 * every row of a ledger, as a number of rows and a digest for each table
 */
export async function digest(engine, folder, schemaFolder = folder, main) {
    const result = {};
    const list   = main ? [{id: 'main', open: () => new Sqlite(main).open()}, ...SHARDS.map(shard => ({id: shard, open: () => new Sqlite(path.join(path.dirname(main), 'shard', `${shard}.sqlite`)).open()}))] : await databases(engine, folder);
    for (const {id: name, open} of list) {
        const database = await open();
        const tables   = await describe(path.join(schemaFolder, name === 'main' ? 'millix.sqlite' : `shard/${name}.sqlite`));
        const cursors  = engine === 'mysql' ? (await database.all('SELECT table_name AS name FROM information_schema.columns WHERE table_schema = DATABASE() AND column_name = \'row_cursor\'')).map(found => found.name) :
                         ['transaction', 'transaction_input', 'transaction_output', 'transaction_output_attribute'];
        for (const [table, {columns}] of Object.entries(tables)) {
            if (table === 'shard') {
                continue; // where the files are is not the same
            }
            const cursor = cursors.includes(table) ? `, ${engine === 'mysql' ? 'row_cursor' : 'rowid'} AS row_cursor` : '';
            const rows   = await database.all(`SELECT ${columns.map(column => `\`${column.name}\``).join(', ')}${cursor} FROM \`${table}\``);
            const lines  = rows.map(found => JSON.stringify([...columns.map(column => found[column.name] === null ? null : String(found[column.name])), cursor ? Number(found.row_cursor) : 0])).sort();
            result[`${name}/${table}`] = `${rows.length} ${crypto.createHash('sha256').update(lines.join('\n')).digest('hex')}`;
        }
        await database.close();
    }
    return result;
}

export {connectionOptions};
