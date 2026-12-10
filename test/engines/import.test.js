// scripts/mysql/import-sqlite.js on a node folder the test makes with the
// node's own code (init scripts, migrations, the genesis shard) and fills:
// every table's row count is equal on both sides after the copy, and a second
// run into the same databases is refused. Run on the Starlink mini through
// ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const fs                    = require('fs');
const os                    = require('os');
const path                  = require('path');
const sqlite3               = require('sqlite3');
const configModule          = require('../../core/config/config');
const config                = configModule.default;
const genesisConfig         = require('../../core/genesis/genesis-config').default;
const {Pool: SqlitePool}    = require('../../database/pool/pool');
const {Pool: MysqlPool}     = require('../../database/mysql/pool');
const Schema                = require('../../database/repositories/schema').default;
const Shard                 = require('../../database/shard').default;
const ShardRepository       = require('../../database/repositories/shard').default;
const {importSqlite}        = require('../../scripts/mysql/import-sqlite');

const DATABASE = 'millix_import_test';
// more rows than one batch of 1,000 in the main and the shard database
const FILL     = {
    main : {transactions: 1200, outputsPerTransaction: 2},
    shard: {transactions: 1100, outputsPerTransaction: 3}
};

let folder, admin, shardFile;

function promise(fn) {
    return new Promise((resolve, reject) => fn((err, result) => err ? reject(err instanceof Error ? err : new Error(err.message || JSON.stringify(err))) : resolve(result)));
}

async function migrate(pool, migrationDir) {
    const schema = new Schema(pool);
    for (; ;) {
        let version;
        try {
            version = parseInt(await schema.getVersion());
        }
        catch (err) {
            if ((err.message || '').indexOf('no such table: schema_information') === -1) {
                throw err;
            }
            version = 0;
        }
        if (version >= parseInt(config.DATABASE_CONNECTION.SCHEMA_VERSION)) {
            return;
        }
        await schema.migrate(version + 1, migrationDir);
    }
}

async function fill(file, shardID, {transactions, outputsPerTransaction}, tag) {
    const database = new sqlite3.Database(file);
    const run      = (sql, parameters = []) => promise(cb => database.run(sql, parameters, cb));
    await run('BEGIN');
    for (let i = 0; i < transactions; i++) {
        const transactionID = `${tag}tx${String(i).padStart(8, '0')}`;
        await run('INSERT INTO `transaction` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, is_stable, stable_date) VALUES (?, ?, ?, ?, ?, ?, ?)',
            [transactionID, shardID, 1700000000 + i, 'nodeImportTest', `${tag}hash${i}`, i % 2, i % 2 ? 1700000100 + i : null]);
        for (let position = 0; position < outputsPerTransaction; position++) {
            await run('INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount) VALUES (?, ?, ?, ?, ?, ?)',
                [transactionID, shardID, position, `addr${i % 50}0a0key${i % 50}`, `key${i % 50}`, 1000 + i * 7 + position]);
        }
    }
    if (tag === 'main') {
        await run('INSERT INTO wallet (wallet_id, wallet_name) VALUES (?, ?)', ['importTestWallet', 'import']);
    }
    await run('COMMIT');
    await promise(cb => database.close(cb));
}

async function dropDatabases() {
    for (const {name} of await admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?', [DATABASE + '%'])) {
        await admin.query(`DROP DATABASE \`${name}\``);
    }
}

before(async() => {
    folder                            = fs.mkdtempSync(path.join(os.tmpdir(), 'import-test-'));
    config.DATABASE_CONNECTION.FOLDER = folder + '/';
    // a node folder made by the node's own code on SQLite, as a node's first
    // start makes it: the main database with the genesis shard's row,
    // migrated to its version, the job engine, and the genesis shard opened
    // and migrated as the node opens it
    const main = new SqlitePool(folder, config.DATABASE_CONNECTION.FILENAME_MILLIX, config.DATABASE_CONNECTION.SCRIPT_INIT_MILLIX, 1);
    await main.initialize();
    // the genesis shard's row, as database.js _registerDefaultShards writes it
    await new ShardRepository(main).addShard(genesisConfig.genesis_shard_id, 'genesis', 'protocol', genesisConfig.genesis_shard_id + '.sqlite', path.join(folder, 'shard/'), true, 'mzPPDwP9BJvHXyvdoBSJJsCQViRTtPbcqA', 1579648257, '66n8CxBweCDRZWdvrg9caX7ckCh3Bgz5eDsJQtKYDbgVSAnRZMHCp41dnD4P1gvc6fjocFRhxDDWwtNh8JtpDpbE').catch(() => undefined);
    await migrate(main, config.DATABASE_CONNECTION.SCRIPT_MIGRATION_DIR);
    const job = new SqlitePool(folder, config.DATABASE_CONNECTION.FILENAME_JOB_ENGINE, config.DATABASE_CONNECTION.SCRIPT_INIT_MILLIX_JOB_ENGINE, 1);
    await job.initialize();
    shardFile   = path.join(folder, 'shard', genesisConfig.genesis_shard_id + '.sqlite');
    const shard = new Shard(shardFile, genesisConfig.genesis_shard_id);
    await shard.initialize();
    await shard.close();
    await promise(cb => job.close(cb));
    await promise(cb => main.close(cb));
    await fill(path.join(folder, config.DATABASE_CONNECTION.FILENAME_MILLIX), 'shard_zero', FILL.main, 'main');
    await fill(shardFile, genesisConfig.genesis_shard_id, FILL.shard, 'shard');

    configModule.setDatabaseEngine(config, 'mysql');
    config.DATABASE_CONNECTION.DATABASE = DATABASE;
    admin                               = new MysqlPool(config.DATABASE_CONNECTION, undefined, undefined, {size: 1});
    await dropDatabases();
});

after(async() => {
    await dropDatabases();
    await admin.close();
    fs.rmSync(folder, {recursive: true, force: true});
});

test('every table\'s row count is equal on both sides after the copy', async(t) => {
    const report    = await importSqlite({folder});
    const databases = Object.keys(report).sort();
    t.diagnostic('copied: ' + databases.map(name => `${name} (${Object.entries(report[name]).filter(([, c]) => c.sqlite > 0).map(([table, c]) => `${table} ${c.sqlite}`).join(', ')})`).join('; '));
    assert.strictEqual(databases.length, 3, databases.join(', '));
    for (const name of databases) {
        for (const [table, counts] of Object.entries(report[name])) {
            assert.strictEqual(counts.mysql, counts.sqlite, `${name}.${table}`);
            const [{count}] = await admin.query(`SELECT COUNT(*) AS count FROM \`${name}\`.\`${table}\``);
            assert.strictEqual(Number(count), counts.sqlite, `${name}.${table} counted again`);
        }
    }
    assert.strictEqual(report[DATABASE].transaction_output.mysql, FILL.main.transactions * FILL.main.outputsPerTransaction);
    const shardDatabase = databases.find(name => name.startsWith(DATABASE + '_shard_'));
    assert.strictEqual(report[shardDatabase].transaction_output.mysql, FILL.shard.transactions * FILL.shard.outputsPerTransaction);
    assert.strictEqual(report[shardDatabase].transaction.mysql, FILL.shard.transactions);
});

test('a second run into the same databases is refused', async() => {
    await assert.rejects(importSqlite({folder}), /already holds ledger rows/);
});
