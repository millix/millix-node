// scripts/mysql/import-sqlite.js --folder <a node's data folder>
//
// Copies a node's SQLite databases into MySQL: how a node moves to the MySQL
// version, and how the tests get their ledger. It opens the folder's main,
// job engine and shard SQLite files read only and copies every table into the
// MySQL databases the node makes on start (made here from scripts/mysql/ when
// absent), 1,000 rows to a transaction: into the tables alone first, then the
// procedures and indexes are made once over the copied rows (a fresh install
// makes the same, on empty tables). It refuses to copy into a MySQL
// database that already holds ledger rows, and ends by comparing each table's
// row count on both sides. The server and database name come from
// MILLIX_DATABASE_* as for the node; run it with babel-node.
// While it copies a table it prints a line every 10,000 rows:
//   [import-sqlite] millix.transaction: 10,000 of 12,000,000 inserted
import fs from 'fs';
import path from 'path';
import sqlite3 from 'sqlite3';
import config, {setDatabaseEngine} from '../../core/config/config';

const BATCH_SIZE  = 1000;
const PROGRESS_ROWS = 10000;
const thousands = number => String(number).replace(/\B(?=(\d{3})+(?!\d))/g, ',');
const SCHEMA_DIR  = './scripts/mysql/schema';
const KIND_SCHEMA = {
    'main'      : 'main.sql',
    'job-engine': 'job-engine.sql',
    'shard'     : 'shard.sql'
};

function openSqlite(file) {
    return new Promise((resolve, reject) => {
        const database = new sqlite3.Database(file, sqlite3.OPEN_READONLY, err => err ? reject(new Error(`${file}: ${err.message}`)) : resolve(database));
    });
}

function sqliteAll(database, sql, parameters = []) {
    return new Promise((resolve, reject) => database.all(sql, parameters, (err, rows) => err ? reject(err) : resolve(rows)));
}

function sqliteClose(database) {
    return new Promise(resolve => database.close(() => resolve()));
}

// the tables a schema file fills itself (type and version lists): they hold
// rows in a database no node has used yet
function seededTables(kind) {
    const text = fs.readFileSync(path.join(SCHEMA_DIR, KIND_SCHEMA[kind]), 'utf8');
    const seeded = new Set();
    for (const match of text.matchAll(/INSERT\s+IGNORE\s+INTO\s+`?(\w+)`?/gi)) {
        seeded.add(match[1]);
    }
    return seeded;
}

async function mysqlTables(pool) {
    return (await pool.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ?', [pool.databaseName])).map(row => row.name);
}

/**
 * the SQLite files of a node's data folder and the MySQL database each goes
 * to: the main database, the job engine and every shard the main database
 * lists whose file is there
 */
async function sources(folder, engine) {
    const connection = config.DATABASE_CONNECTION;
    const mainFile   = path.join(folder, connection.FILENAME_MILLIX);
    if (!fs.existsSync(mainFile)) {
        throw new Error(`no ${connection.FILENAME_MILLIX} in ${folder}`);
    }
    const list = [
        {
            kind: 'main',
            file: mainFile,
            pool: engine.createMillixPool(folder)
        }
    ];
    const jobFile = path.join(folder, connection.FILENAME_JOB_ENGINE);
    if (fs.existsSync(jobFile)) {
        list.push({
            kind: 'job-engine',
            file: jobFile,
            pool: engine.createJobEnginePool(folder)
        });
    }
    const main = await openSqlite(mainFile);
    try {
        const hasShardTable = (await sqliteAll(main, 'SELECT name FROM sqlite_master WHERE type = \'table\' AND name = \'shard\'')).length > 0;
        const shardList     = hasShardTable ? await sqliteAll(main, 'SELECT shard_id, schema_path, schema_name FROM shard') : [];
        for (const shard of shardList) {
            // the folder's own shard file first: the path in the row is where the node kept it
            const file = [path.join(folder, 'shard', shard.schema_name), path.join(shard.schema_path, shard.schema_name)].find(candidate => fs.existsSync(candidate));
            if (file) {
                list.push({
                    kind   : 'shard',
                    file,
                    shardID: shard.shard_id,
                    pool   : engine.createShardPool(file, shard.shard_id)
                });
            }
        }
    }
    finally {
        await sqliteClose(main);
    }
    return list;
}

async function refuseLedgerRows(source) {
    const seeded = seededTables(source.kind);
    for (const table of await mysqlTables(source.pool)) {
        if (table === 'schema_information' || seeded.has(table)) {
            continue;
        }
        if ((await source.pool.query(`SELECT 1 AS found FROM \`${table}\` LIMIT 1`)).length > 0) {
            throw new Error(`${source.pool.databaseName} already holds ledger rows (${table}): import-sqlite copies only into a database no node has used`);
        }
    }
}

// the column that stands for SQLite's rowid where the API hands it out as a cursor
const ROW_CURSOR = 'row_cursor';

async function copyTable(sqlite, pool, table, log) {
    const columns    = (await sqliteAll(sqlite, `PRAGMA table_info("${table}")`)).map(column => column.name);
    // a table with row_cursor takes each row's rowid in it
    const rowCursor  = (await pool.query('SELECT 1 AS found FROM information_schema.columns WHERE table_schema = ? AND table_name = ? AND column_name = ?', [pool.databaseName, table, ROW_CURSOR])).length > 0;
    const columnList = [...columns, ...(rowCursor ? [ROW_CURSOR] : [])].map(column => `\`${column}\``).join(', ');
    const selectList = columns.map(column => `"${column}"`).join(', ');
    // a schema file's own rows (types, versions) are replaced by the node's
    await pool.query(`DELETE FROM \`${table}\``);
    let copied = 0;
    let lastRowID = null;
    const [{count: total}] = await sqliteAll(sqlite, `SELECT COUNT(*) AS count FROM "${table}"`);
    for (; ;) {
        const rows = lastRowID === null
                     ? await sqliteAll(sqlite, `SELECT rowid AS _import_rowid, ${selectList} FROM "${table}" ORDER BY rowid LIMIT ?`, [BATCH_SIZE])
                     : await sqliteAll(sqlite, `SELECT rowid AS _import_rowid, ${selectList} FROM "${table}" WHERE rowid > ? ORDER BY rowid LIMIT ?`, [lastRowID, BATCH_SIZE]);
        if (rows.length === 0) {
            break;
        }
        lastRowID = rows[rows.length - 1]._import_rowid;
        const values = rows.map(row => [...columns.map(column => row[column]), ...(rowCursor ? [row._import_rowid] : [])]);
        await pool.transaction(session => session.query(`INSERT INTO \`${table}\` (${columnList}) VALUES ?`, [values]));
        copied += rows.length;
        if (copied % PROGRESS_ROWS === 0) {
            log(`[import-sqlite] ${pool.databaseName}.${table}: ${thousands(copied)} of ${thousands(Number(total))} inserted`);
        }
    }
    return copied;
}

/**
 * copies the SQLite databases of folder into MySQL; resolves each
 * database's tables with the row count both sides hold
 */
export async function importSqlite({folder, log = () => undefined}) {
    setDatabaseEngine(config, 'mysql');
    const engine     = require('../../database/engine');
    const {Database} = require('../../database/database');
    const sourceList = await sources(folder, engine);
    const report     = {};
    try {
        // the tables first, holding only their keys: the rows go in without
        // updating every index row by row; the procedures and indexes are
        // made once the rows are in
        for (const source of sourceList) {
            const [schema, ...rest] = Database.mysqlScripts(source.kind);
            source.afterCopy        = rest;
            await Database.createMysqlDatabase(source.pool.databaseName);
            await Database.loadMysqlScripts(source.pool, [schema]);
        }
        for (const source of sourceList) {
            await refuseLedgerRows(source);
        }
        for (const source of sourceList) {
            const sqlite = await openSqlite(source.file);
            try {
                const mysqlTableSet = new Set(await mysqlTables(source.pool));
                const tableList     = (await sqliteAll(sqlite, 'SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name')).map(row => row.name);
                const counts        = {};
                for (const table of tableList) {
                    if (!mysqlTableSet.has(table)) {
                        throw new Error(`${source.file}: table ${table} has no MySQL twin in ${source.pool.databaseName}`);
                    }
                    const copied                         = await copyTable(sqlite, source.pool, table, log);
                    const [{count: sqliteCount}]         = await sqliteAll(sqlite, `SELECT COUNT(*) AS count FROM "${table}"`);
                    const [{count: mysqlCount}]          = await source.pool.query(`SELECT COUNT(*) AS count FROM \`${table}\``);
                    counts[table]                        = {
                        sqlite: Number(sqliteCount),
                        mysql : Number(mysqlCount)
                    };
                    log(`[import-sqlite] ${source.pool.databaseName}.${table}: ${copied} rows copied, sqlite ${sqliteCount}, mysql ${mysqlCount}`);
                }
                report[source.pool.databaseName] = counts;
            }
            finally {
                await sqliteClose(sqlite);
            }
        }
        for (const source of sourceList) {
            const start = Date.now();
            await Database.loadMysqlScripts(source.pool, source.afterCopy);
            log(`[import-sqlite] ${source.pool.databaseName}: procedures and indexes made in ${Math.round((Date.now() - start) / 1000)} s`);
        }
    }
    finally {
        for (const source of sourceList) {
            await source.pool.close();
        }
    }
    const differences = [];
    for (const [database, counts] of Object.entries(report)) {
        for (const [table, {sqlite, mysql}] of Object.entries(counts)) {
            if (sqlite !== mysql) {
                differences.push(`${database}.${table}: sqlite ${sqlite}, mysql ${mysql}`);
            }
        }
    }
    if (differences.length > 0) {
        throw new Error(`row counts differ after the copy: ${differences.join('; ')}`);
    }
    return report;
}

if (require.main === module) {
    const at     = process.argv.indexOf('--folder');
    const folder = at > -1 ? process.argv[at + 1] : undefined;
    if (!folder) {
        console.error('usage: babel-node scripts/mysql/import-sqlite.js --folder <a node data folder>');
        process.exit(2);
    }
    importSqlite({
        folder,
        log: line => console.info(line)
    }).then(report => {
        const tables = Object.values(report).reduce((total, counts) => total + Object.keys(counts).length, 0);
        console.info(`[import-sqlite] done: ${Object.keys(report).length} databases, ${tables} tables, every row count equal`);
        process.exit(0);
    }).catch(err => {
        console.error(`[import-sqlite] ${err.message}`);
        process.exit(1);
    });
}
