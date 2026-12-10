// An index the scripts now give other columns is made again on an existing
// MySQL node's next start: a shard database made with the old
// transaction_output_wallet_balance (address_key_identifier, is_stable,
// is_spent, is_double_spend, status, shard_id), holding outputs, gets the
// branch's (… shard_id, amount, address) from Database.loadMysqlScripts, in
// one ALTER, its rows kept; a second start leaves it as it is. Run on the
// Starlink mini through ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const configModule          = require('../../core/config/config');
const config                = configModule.default;
const {Database}            = require('../../database/database');
const {Pool: MysqlPool}     = require('../../database/mysql/pool');

const DATABASE  = 'millix_index_rebuild_test';
const INDEX     = 'transaction_output_wallet_balance';
const OLD       = ['address_key_identifier', 'is_stable', 'is_spent', 'is_double_spend', 'status', 'shard_id'];
const NOW       = [...OLD, 'amount', 'address'];
const ROWS      = 500;

let admin, pool;

async function dropDatabase() {
    await admin.query(`DROP DATABASE IF EXISTS \`${DATABASE}\``);
}

async function columns() {
    return (await admin.query('SELECT column_name AS `column` FROM information_schema.statistics WHERE table_schema = ? AND table_name = \'transaction_output\' AND index_name = ? ORDER BY seq_in_index', [DATABASE, INDEX])).map(row => row.column);
}

// the ALTERs a load of the scripts sends
async function rebuildsOf(load) {
    const query = pool.query;
    const sent  = [];
    pool.query  = function(sql, ...rest) {
        if (/^ALTER\s+TABLE\b[\s\S]*\bDROP\s+INDEX\b/i.test(sql)) {
            sent.push(sql);
        }
        return query.call(this, sql, ...rest);
    };
    try {
        await load();
    }
    finally {
        pool.query = query;
    }
    return sent;
}

async function outputs() {
    const [row] = await admin.query(`SELECT COUNT(*) AS count, SUM(amount) AS amount FROM \`${DATABASE}\`.transaction_output`);
    return {
        count : Number(row.count),
        amount: Number(row.amount)
    };
}

before(async() => {
    configModule.setDatabaseEngine(config, 'mysql');
    admin = new MysqlPool(config.DATABASE_CONNECTION, undefined, undefined, {size: 1});
    await dropDatabase();
    pool = new MysqlPool(config.DATABASE_CONNECTION, DATABASE, undefined, {size: 1});
    await Database.initializeMysqlDatabase(pool, 'shard');
    // a node made by the scripts before the index got amount and address
    await admin.query(`ALTER TABLE \`${DATABASE}\`.transaction_output DROP INDEX ${INDEX}, ADD INDEX ${INDEX} (${OLD.join(', ')})`);
    const values = Array.from({length: ROWS}, (_, i) => [`tx${i}`, 'shard', 0, `1addr${i % 7}0a0key${i % 7}`, `key${i % 7}`, 1000 + i, i % 2, 0, 0, 1]);
    await admin.query(`INSERT INTO \`${DATABASE}\`.transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount, is_stable, is_spent, is_double_spend, status) VALUES ?`, [values]);
});

after(async() => {
    await pool.close();
    await dropDatabase();
    await admin.close();
});

test('a node made with the old index holds it', async() => {
    assert.deepStrictEqual(await columns(), OLD);
});

test('the next start makes it again with amount and address, every output kept', async(t) => {
    const kept = await outputs();
    const sent = await rebuildsOf(() => Database.loadMysqlScripts(pool, Database.mysqlScripts('shard')));
    t.diagnostic(sent.join('\n') + '\nindex now (' + (await columns()).join(', ') + ')');
    assert.strictEqual(sent.length, 1);
    assert.match(sent[0], new RegExp(`DROP INDEX \`${INDEX}\`, ADD INDEX \`${INDEX}\``));
    assert.deepStrictEqual(await columns(), NOW);
    assert.deepStrictEqual(await outputs(), kept);
    assert.strictEqual(kept.count, ROWS);
});

test('a second start leaves it as it is', async() => {
    const sent = await rebuildsOf(() => Database.loadMysqlScripts(pool, Database.mysqlScripts('shard')));
    assert.deepStrictEqual(sent, []);
    assert.deepStrictEqual(await columns(), NOW);
});

test('every index statement of the scripts is read as an index, with its columns', () => {
    assert.deepStrictEqual(Database.mysqlIndexOf(`CREATE INDEX ${INDEX} ON transaction_output (${NOW.join(', ')})`).columnNames, NOW);
    assert.deepStrictEqual(Database.mysqlIndexOf('ALTER TABLE `t` ADD UNIQUE KEY `k` (`a`, b(10))'), {
        name       : 'k',
        table      : 't',
        unique     : true,
        columns    : '`a`, b(10)',
        columnNames: ['a', 'b']
    });
    assert.strictEqual(Database.mysqlIndexOf('CREATE TABLE x (a INT)'), undefined);
});
