// The tests' one small seeded ledger, on both engines. On first use in a run
// it is made on SQLite by the node's own code (database.initialize, then the
// benchmark's generator: 2,000 transactions, 50 wallets, seed 1) in the
// test's own folder, never a node's, and copied into fresh MySQL databases
// with scripts/mysql/import-sqlite.js. Each run's MySQL databases are its own
// (millix_fx_<time>_<random>) and are dropped when the test file is over; a
// run that was killed leaves them to the next run, which drops those older
// than half an hour.
// babel and the test configuration, also when a test runs with plain node --test
require('../setup');
const {after}            = require('node:test');
const crypto             = require('crypto');
const fs                 = require('fs');
const os                 = require('os');
const path               = require('path');
const configModule       = require('../../core/config/config');
const {Pool: MysqlPool}  = require('../../database/mysql/pool');

const config = configModule.default;

const LEDGER = {
    transactions: 2000,
    wallets     : 50,
    seed        : 1,
    // the ledger's first day (2025-01-01): the same rows on every run
    date        : 1735689600
};

// the tables develop reads rowid from (database/repositories/transaction.js,
// core/wallet/ledger-read.js), which the API hands out as a cursor: on MySQL
// their row_cursor column, filled from rowid by import-sqlite.js and compared
// with SQLite's rowid; and transaction, whose row order getTransactionByOffset
// reads
const ROW_CURSOR_TABLES = ['transaction', 'transaction_input', 'transaction_output', 'transaction_output_attribute'];

const PREFIX        = 'millix_fx_';
const STALE_SECONDS = 1800;

// every MySQL database this process made, dropped when the test file is over
const made = new Set();
after(() => dropDatabases([...made]));

function connection() {
    return config.DATABASE_CONNECTION;
}

async function withAdmin(fn) {
    const engine = config.DATABASE_ENGINE;
    configModule.setDatabaseEngine(config, 'mysql');
    const admin = new MysqlPool(connection(), undefined, undefined, {size: 1});
    try {
        return await fn(admin);
    }
    finally {
        await admin.close();
        configModule.setDatabaseEngine(config, engine);
    }
}

function dropDatabases(prefixList) {
    if (prefixList.length === 0) {
        return Promise.resolve();
    }
    return withAdmin(async admin => {
        for (const prefix of prefixList) {
            for (const {name} of await admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name = ? OR schema_name LIKE ?', [prefix, prefix.replace(/_/g, '\\_') + '\\_%'])) {
                await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
            }
            made.delete(prefix);
        }
    });
}

// the fixture databases a killed run left behind
function sweepStale() {
    return withAdmin(async admin => {
        const now = Math.floor(Date.now() / 1000);
        for (const {name} of await admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?', [PREFIX.replace(/_/g, '\\_') + '%'])) {
            const madeAt = parseInt(name.substring(PREFIX.length).split('_')[0]);
            if (!(now - madeAt < STALE_SECONDS)) {
                await admin.query(`DROP DATABASE IF EXISTS \`${name}\``);
            }
        }
    });
}

function closeSqlite(pool) {
    return new Promise(resolve => pool.close(() => resolve()));
}

/**
 * makes the ledger: on SQLite in a new folder, then copied into new MySQL
 * databases. answers where each engine holds it.
 */
async function makeFixture() {
    const saved = {
        engine  : config.DATABASE_ENGINE,
        folder  : connection().FOLDER,
        database: connection().DATABASE
    };
    const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'millix-fixture-'));
    const name   = `${PREFIX}${Math.floor(Date.now() / 1000)}_${crypto.randomBytes(3).toString('hex')}`;
    try {
        await sweepStale();
        // SQLite, by the node's own code
        configModule.setDatabaseEngine(config, 'sqlite');
        connection().FOLDER = folder + '/';
        const {Ledger, loadLedger} = require('../../benchmark/ledger-benchmark');
        const database             = require('../../database/database').default;
        if (database.databaseMillix) {
            throw new Error('the fixture is made with the node\'s database before anything else opens it');
        }
        await database.initialize();
        const shardID = Object.keys(database.shards).find(id => id !== 'shard_zero');
        const pools   = {
            shard_zero: database.shards.shard_zero.database,
            [shardID] : database.shards[shardID].database
        };
        const ledger  = new Ledger(LEDGER.seed, LEDGER.wallets, shardID, database.getRepository('address').getDefaultAddressVersion().version);
        ledger.date   = LEDGER.date;
        await loadLedger(ledger, pools, LEDGER.transactions);
        const sqlite = {
            main     : path.join(folder, connection().FILENAME_MILLIX),
            jobEngine: path.join(folder, connection().FILENAME_JOB_ENGINE),
            shards   : {[shardID]: database.shards[shardID].databaseFile}
        };
        await closeSqlite(database.databaseMillix);
        await closeSqlite(database.databaseJobEngine);
        await database.shards[shardID].close();
        // the node's database is closed: a test opens its own on the fixture
        database.databaseMillix    = null;
        database.databaseJobEngine = null;
        database.shards            = {};
        database.repositories      = {};
        database.knownShards       = new Set();

        // MySQL, copied from it
        made.add(name);
        connection().DATABASE = name;
        const {importSqlite}  = require('../../scripts/mysql/import-sqlite');
        const report          = await importSqlite({folder});
        const engine          = require('../../database/engine');
        return {
            folder,
            ledger: {...LEDGER, shardID, busyWallet: ledger.wallets[0].base},
            sqlite,
            mysql : {
                main     : name,
                jobEngine: engine.jobEngineDatabaseName(),
                shards   : {[shardID]: engine.shardDatabaseName(shardID)}
            },
            report
        };
    }
    finally {
        configModule.setDatabaseEngine(config, saved.engine);
        connection().FOLDER   = saved.folder;
        connection().DATABASE = saved.database;
    }
}

let fixturePromise = null;

/**
 * the run's fixture, made on first use
 */
function fixture() {
    if (!fixturePromise) {
        fixturePromise = makeFixture();
    }
    return fixturePromise;
}

module.exports = {
    LEDGER,
    ROW_CURSOR_TABLES,
    fixture,
    makeFixture,
    dropDatabases
};
