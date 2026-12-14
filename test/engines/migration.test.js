// On MySQL the node runs its own migrations (scripts/migration/mysql/ and
// scripts/migration/mysql/shard/) from version 29 and never SQLite's: a
// planted migration one above the node's own runs once on the main and on the shard
// database, a second start skips it and schema_information says its version. Run on
// the Starlink mini through ~/keel/rig/node-mysql.sh, which sets
// MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const fs                    = require('fs');
const os                    = require('os');
const path                  = require('path');
const configModule          = require('../../core/config/config');
const config                = configModule.default;
const genesisConfig         = require('../../core/genesis/genesis-config').default;
const repositories          = require('../../database/repositories/repositories');
const {Database}            = require('../../database/database');
const {Pool: MysqlPool}     = require('../../database/mysql/pool');
const {MYSQL_MIGRATION_DIR, MYSQL_MIGRATION_SHARD_DIR} = require('../../scripts/migration/migration');

const DATABASE      = 'millix_migration_test';
const SQLITE_THROWS = /SQLite statement sent to MySQL/;
// one above the node's own migrations, so the test never writes over one
const PLANTED_VERSION = String(parseInt(config.DATABASE_CONNECTION.SCHEMA_VERSION) + 1);
const PLANTED       = [
    path.join(MYSQL_MIGRATION_DIR, `schema-update-${PLANTED_VERSION}.sql`),
    path.join(MYSQL_MIGRATION_SHARD_DIR, `schema-update-${PLANTED_VERSION}.sql`)
];
// no IF NOT EXISTS: a second run would fail on the CREATE and add a row
const PLANTED_SQL   = '-- planted by test/engines/migration.test.js\nCREATE TABLE planted_migration (run_id INT NOT NULL AUTO_INCREMENT PRIMARY KEY);\nINSERT INTO planted_migration () VALUES ();\n';

// the repository reads a start makes that their lanes have not yet written
// for MySQL answer as a new node's would; once a lane writes one, its own
// statement runs
function untilWritten(prototype, method, answer) {
    const written     = prototype[method];
    prototype[method] = function(...args) {
        try {
            return Promise.resolve(written.apply(this, args)).catch(err => {
                if (SQLITE_THROWS.test(err && err.message)) {
                    return answer(...args);
                }
                throw err;
            });
        }
        catch (err) {
            if (SQLITE_THROWS.test(err && err.message)) {
                return Promise.resolve(answer(...args));
            }
            throw err;
        }
    };
}

let admin, folder;
const started = [];

async function dropDatabases() {
    for (const {name} of await admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?', [DATABASE + '%'])) {
        await admin.query(`DROP DATABASE \`${name}\``);
    }
}

async function start() {
    const database = new Database();
    started.push(database);
    await database.initialize();
    return database;
}

async function state() {
    const result = {};
    for (const {name} of await admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ? AND schema_name NOT LIKE ? ORDER BY schema_name', [DATABASE + '%', '%job_engine'])) {
        const [version] = await admin.query(`SELECT \`value\` FROM \`${name}\`.schema_information WHERE \`key\` = 'version'`);
        const [runs]    = await admin.query(`SELECT COUNT(*) AS runs FROM \`${name}\`.planted_migration`);
        result[name]    = {
            version: version.value,
            runs   : runs.runs
        };
    }
    return result;
}

before(async() => {
    configModule.setDatabaseEngine(config, 'mysql');
    folder                              = fs.mkdtempSync(path.join(os.tmpdir(), 'migration-test-'));
    config.DATABASE_CONNECTION.FOLDER   = folder + '/';
    config.DATABASE_CONNECTION.DATABASE = DATABASE;
    admin                               = new MysqlPool(config.DATABASE_CONNECTION, undefined, undefined, {size: 1});
    await dropDatabases();
    PLANTED.forEach(file => fs.writeFileSync(file, PLANTED_SQL));
    untilWritten(repositories.Shard.prototype, 'addShard', () => undefined);
    untilWritten(repositories.Shard.prototype, 'listShard', () => [
        {
            shard_id   : genesisConfig.genesis_shard_id,
            schema_name: genesisConfig.genesis_shard_id + '.sqlite',
            schema_path: path.join(folder, 'shard/'),
            is_required: 1
        }
    ]);
    untilWritten(repositories.Address.prototype, 'loadAddressVersion', () => undefined);
    untilWritten(repositories.Normalization.prototype, 'load', () => undefined);
});

after(async() => {
    PLANTED.forEach(file => fs.rmSync(file, {force: true}));
    for (const database of started) {
        await new Promise(resolve => database.databaseMillix.close(resolve));
        await new Promise(resolve => database.databaseJobEngine.close(resolve));
        for (const [shardID, shard] of Object.entries(database.shards)) {
            if (shardID !== 'shard_zero') {
                await shard.close();
            }
        }
    }
    await dropDatabases();
    await admin.close();
    fs.rmSync(folder, {recursive: true, force: true});
});

test('a planted migration above the node\'s own runs once on the main and the shard database', async(t) => {
    await start();
    const after = await state();
    t.diagnostic('after the first start: ' + JSON.stringify(after));
    assert.strictEqual(Object.keys(after).length, 2);
    for (const name of Object.keys(after)) {
        assert.deepStrictEqual(after[name], {version: PLANTED_VERSION, runs: 1}, name);
    }
});

test('a second start skips it and schema_information still says its version', async(t) => {
    const before = await state();
    await start();
    const after = await state();
    t.diagnostic('after the second start: ' + JSON.stringify(after));
    assert.deepStrictEqual(after, before);
});
