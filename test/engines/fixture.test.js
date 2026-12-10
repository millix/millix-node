// test/engines/fixture.js makes the same ledger on both engines twice in a
// row: same seed, same rows, in every table of the main, job engine and shard
// databases. Run on the Starlink mini through ~/keel/rig/node-mysql.sh, which
// sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, after}     = require('node:test');
const assert            = require('node:assert');
const fs                = require('fs');
const sqlite3           = require('sqlite3');
const configModule      = require('../../core/config/config');
const {Pool: MysqlPool} = require('../../database/mysql/pool');
const {fixture, makeFixture, dropDatabases, LEDGER, ROW_CURSOR_TABLES} = require('./fixture');

const config = configModule.default;

// the tables the benchmark's generator writes, every column its own; the
// others are written by the node's start, whose rows carry the time of the
// start (create_date, update_date) and the run's own folder (schema_path)
const LEDGER_TABLES = new Set(['transaction', 'transaction_parent', 'transaction_input', 'transaction_output', 'transaction_signature', 'address', 'address_attribute']);
const RUN_COLUMNS   = new Set(['create_date', 'update_date', 'schema_path']);

function sqliteRows(file) {
    return new Promise((resolve, reject) => {
        const database = new sqlite3.Database(file, sqlite3.OPEN_READONLY, async err => {
            if (err) {
                return reject(err);
            }
            const all    = sql => new Promise((ok, fail) => database.all(sql, (e, rows) => e ? fail(e) : ok(rows)));
            const result = {};
            for (const {name} of await all('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\'')) {
                // a table whose rowid is the API's cursor: rowid as MySQL's row_cursor
                result[name] = await all(`SELECT ${ROW_CURSOR_TABLES.includes(name) ? 'rowid AS row_cursor, *' : '*'} FROM "${name}"`);
            }
            database.close(() => resolve(result));
        });
    });
}

async function mysqlRows(database) {
    configModule.setDatabaseEngine(config, 'mysql');
    const pool   = new MysqlPool(config.DATABASE_CONNECTION, database, undefined, {size: 1});
    const result = {};
    try {
        for (const {name} of await pool.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ?', [database])) {
            result[name] = (await pool.query(`SELECT * FROM \`${name}\``)).map(row => ({...row}));
        }
    }
    finally {
        await pool.close();
        configModule.setDatabaseEngine(config, 'sqlite');
    }
    return result;
}

// a table's rows in one order, numbers as numbers; the run's own columns of
// the start's tables left out when two runs are compared
function normalize(tables, withoutRun) {
    const result = {};
    for (const [table, rows] of Object.entries(tables)) {
        result[table] = rows.map(row => {
            const out = {};
            for (const column of Object.keys(row).sort()) {
                if (withoutRun && !LEDGER_TABLES.has(table) && RUN_COLUMNS.has(column)) {
                    continue;
                }
                const value = row[column];
                out[column] = typeof value === 'bigint' ? Number(value) : value;
            }
            return JSON.stringify(out);
        }).sort();
    }
    return result;
}

async function ledgerOf(made) {
    const shardID = made.ledger.shardID;
    return {
        sqlite: {
            main     : await sqliteRows(made.sqlite.main),
            jobEngine: await sqliteRows(made.sqlite.jobEngine),
            shard    : await sqliteRows(made.sqlite.shards[shardID])
        },
        mysql : {
            main     : await mysqlRows(made.mysql.main),
            jobEngine: await mysqlRows(made.mysql.jobEngine),
            shard    : await mysqlRows(made.mysql.shards[shardID])
        }
    };
}

let first, second;

after(async() => {
    for (const made of [first, second].filter(Boolean)) {
        fs.rmSync(made.folder, {recursive: true, force: true});
    }
    if (second) {
        await dropDatabases([second.mysql.main]);
    }
});

test('the fixture holds the same rows on SQLite and on MySQL', async(t) => {
    first      = await fixture();
    const rows = await ledgerOf(first);
    t.diagnostic(`ledger: ${LEDGER.transactions} transactions, ${LEDGER.wallets} wallets, seed ${LEDGER.seed}; ${rows.sqlite.shard.transaction.length} in the genesis shard, ${rows.sqlite.main.transaction.length} in shard zero, ${rows.sqlite.main.address.length} addresses; MySQL ${first.mysql.main}`);
    assert.strictEqual(rows.sqlite.main.transaction.length + rows.sqlite.shard.transaction.length, LEDGER.transactions);
    for (const part of ['main', 'jobEngine', 'shard']) {
        assert.deepStrictEqual(normalize(rows.mysql[part], false), normalize(rows.sqlite[part], false), part);
    }
    first.rows = rows;
});

test('a second fixture made in a row holds the same rows', async() => {
    second     = await makeFixture();
    const rows = await ledgerOf(second);
    assert.notStrictEqual(second.mysql.main, first.mysql.main);
    for (const engine of ['sqlite', 'mysql']) {
        for (const part of ['main', 'jobEngine', 'shard']) {
            assert.deepStrictEqual(normalize(rows[engine][part], true), normalize(first.rows[engine][part], true), `${engine} ${part}`);
        }
    }
});
