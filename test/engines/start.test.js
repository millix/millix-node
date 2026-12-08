// On MySQL the node makes its databases from scripts/mysql/: a node folder
// the test makes starts on an empty MySQL (main, job engine and the genesis
// shard), database.addShard makes a second shard database, and a second start
// on the same databases changes nothing. Run on the Starlink mini through
// ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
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

const DATABASE      = 'millix_start_test';
const SECOND_SHARD  = 'StartTestSecondShardxxxxxxxxxxxxxxxxxxxxxxxxxxxx2';
const SQLITE_THROWS = /SQLite statement sent to MySQL/;

// the repository reads a start makes that their lanes have not yet written
// for MySQL answer as a new node's would; once a lane writes one, its own
// statement runs
function untilWritten(prototype, method, answer) {
    const written       = prototype[method];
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
const errors  = [];

function shardRow(shardID) {
    return {
        shard_id   : shardID,
        schema_name: shardID + '.sqlite',
        schema_path: path.join(folder, 'shard/'),
        is_required: 1
    };
}

async function databases() {
    const rows   = await admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ? ORDER BY schema_name', [DATABASE + '%']);
    const result = {};
    for (const {name} of rows) {
        const tables = await admin.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [name]);
        result[name] = {};
        for (const table of tables) {
            const [checksum]          = await admin.query(`CHECKSUM TABLE \`${name}\`.\`${table.name}\``);
            result[name][table.name] = checksum.Checksum;
        }
    }
    return result;
}

async function start() {
    const database = new Database();
    started.push(database);
    await database.initialize();
    return database;
}

before(async() => {
    configModule.setDatabaseEngine(config, 'mysql');
    folder                              = fs.mkdtempSync(path.join(os.tmpdir(), 'start-test-'));
    config.DATABASE_CONNECTION.FOLDER   = folder + '/';
    config.DATABASE_CONNECTION.DATABASE = DATABASE;
    admin                               = new MysqlPool(config.DATABASE_CONNECTION, undefined, undefined, {size: 1});
    for (const {name} of await admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?', [DATABASE + '%'])) {
        await admin.query(`DROP DATABASE \`${name}\``);
    }
    untilWritten(repositories.Shard.prototype, 'addShard', () => undefined);
    untilWritten(repositories.Shard.prototype, 'listShard', () => [shardRow(genesisConfig.genesis_shard_id)]);
    untilWritten(repositories.Address.prototype, 'loadAddressVersion', () => undefined);
    untilWritten(repositories.Normalization.prototype, 'load', () => undefined);
    const consoleError = console.error;
    console.error      = (...args) => {
        errors.push(args.join(' '));
        consoleError(...args);
    };
});

after(async() => {
    for (const database of started) {
        await new Promise(resolve => database.databaseMillix.close(resolve));
        await new Promise(resolve => database.databaseJobEngine.close(resolve));
        for (const [shardID, shard] of Object.entries(database.shards)) {
            if (shardID !== 'shard_zero') {
                await shard.close();
            }
        }
    }
    for (const {name} of await admin.query('SELECT schema_name AS name FROM information_schema.schemata WHERE schema_name LIKE ?', [DATABASE + '%'])) {
        await admin.query(`DROP DATABASE \`${name}\``);
    }
    await admin.close();
    fs.rmSync(folder, {recursive: true, force: true});
});

let firstStart;

test('a start on an empty MySQL makes the main, job engine and genesis shard databases', async(t) => {
    await start();
    firstStart = await databases();
    const names = Object.keys(firstStart);
    assert.strictEqual(names.length, 3, names.join(', '));
    assert.strictEqual(Object.keys(firstStart[DATABASE]).length, 35);
    assert.strictEqual(Object.keys(firstStart[DATABASE + '_job_engine']).length, 6);
    const shard = names.find(name => name.startsWith(DATABASE + '_shard_'));
    assert.deepStrictEqual(Object.keys(firstStart[shard]), ['transaction', 'transaction_input', 'transaction_output', 'transaction_output_attribute', 'transaction_parent', 'transaction_signature', 'schema_information'].sort());
    t.diagnostic('databases after the first start: ' + names.map(name => `${name} (${Object.keys(firstStart[name]).length} tables)`).join(', '));
});

test('addShard makes a second shard database', async(t) => {
    await started[0].addShard(shardRow(SECOND_SHARD), true);
    const names  = Object.keys(await databases());
    const shards = names.filter(name => name.startsWith(DATABASE + '_shard_'));
    assert.strictEqual(shards.length, 2, names.join(', '));
    assert.ok(started[0].getShard(SECOND_SHARD).getRepository('transaction'));
    const tables = await databases();
    t.diagnostic('databases after addShard: ' + names.map(name => `${name} (${Object.keys(tables[name]).join(' ')})`).join('; '));
});

test('a shard reads a row stored in shard zero through shardZero, the shard-zero database\'s name', async() => {
    const repository = started[0].getShard(SECOND_SHARD).getRepository('transaction');
    assert.strictEqual(repository.shardZero, `\`${DATABASE}\``);
    assert.strictEqual(started[0].getShard('shard_zero').getRepository('transaction').shardZero, `\`${DATABASE}\``);
    const id = 'startTestShardZeroRow';
    await admin.query(`INSERT INTO \`${DATABASE}\`.\`transaction\` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash) VALUES (?, ?, ?, ?, ?)`, [id, 'shard_zero', 1, 'node', 'hash']);
    try {
        const rows = await repository.database.query(`SELECT transaction_id, shard_id FROM ${repository.shardZero}.\`transaction\` WHERE transaction_id = ?`, [id]);
        assert.deepStrictEqual(rows.map(row => ({...row})), [{transaction_id: id, shard_id: 'shard_zero'}]);
        assert.deepStrictEqual(await repository.database.query('SELECT transaction_id FROM `transaction` WHERE transaction_id = ?', [id]), []);
    }
    finally {
        await admin.query(`DELETE FROM \`${DATABASE}\`.\`transaction\` WHERE transaction_id = ?`, [id]);
    }
});

test('a second start on the same databases changes nothing and logs no error', async() => {
    const before = await databases();
    await start();
    assert.deepStrictEqual(await databases(), before);
    assert.deepStrictEqual(errors, []);
});
