// scripts/mysql/explain-check.js against the explain ledger
// (millix_explain*, ticket node-017): a statement on transaction_output by a
// column with no index fails, the same by its key passes. The lanes load their
// indexes into the same ledger, so a planted scan reads by an expression
// (amount + 0) no index of theirs can serve. Run on the
// Starlink mini through ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const crypto                = require('crypto');
const fs                    = require('fs');
const os                    = require('os');
const path                  = require('path');
const {spawnSync}           = require('child_process');
const mysql                 = require('mysql2/promise');

const SCRIPT   = path.join(__dirname, '..', '..', 'scripts', 'mysql', 'explain-check.js');
// the genesis shard of the main network, as a test's copy names it
const GENESIS  = 'qGuUgMMVmaCvqrvoWG6zARjkrujGMpzJmpNhBgz1y3RjBG7ZR';
const DATABASE = `millix_fx_check_shard_${crypto.createHash('sha256').update(GENESIS).digest('hex').substring(0, 24)}`;

let folder;

before(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'explain-check-'));
});

after(() => fs.rmSync(folder, {recursive: true, force: true}));

function runCheck(name, entries, extra = []) {
    const log = path.join(folder, `${name}.log`);
    fs.writeFileSync(log, entries.map(entry => JSON.stringify({database: DATABASE, ...entry})).join('\n') + '\n');
    return spawnSync(process.execPath, [SCRIPT, name, '--log', log, ...extra], {encoding: 'utf8'});
}

test('a statement on transaction_output by a column with no index fails, naming the table and the column', (t) => {
    const run = runCheck('planted-scan', [{sql: 'SELECT transaction_id, amount FROM transaction_output WHERE amount + 0 = ?', values: [1000]}]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 1, run.stdout + run.stderr);
    assert.match(run.stdout, /FAIL planted-scan: reads transaction_output whole \(access type (ALL|index)/);
    assert.match(run.stdout, /transaction_output by: amount/);
});

test('the same read by its key passes', (t) => {
    const run = runCheck('keyed-read', [{sql: 'SELECT transaction_id, amount FROM transaction_output WHERE transaction_id = ? AND output_position = ?', values: ['someTransaction', 0]}]);
    t.diagnostic(run.stdout.trim());
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /1 statements, 0 failing/);
});

test('a join reads by its aliases: the scanned table is named by its own name, never its alias', (t) => {
    const run = runCheck('join', [{sql: 'SELECT o.amount, t.transaction_date FROM transaction_output o JOIN `transaction` t ON t.transaction_id = o.transaction_id WHERE o.amount + 0 = ?', values: [1000]}]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 1, run.stderr);
    // the planner scans one side and reads the other by its key
    assert.match(run.stdout, /reads (transaction_output|transaction) whole/);
    assert.doesNotMatch(run.stdout, /reads [ot] whole/);
    assert.match(run.stdout, /(transaction_output by: amount|transaction by: transaction_id)/);
});

test('a whole-table aggregate read passes, counted by design', (t) => {
    const run = runCheck('whole-count', [{sql: 'SELECT COUNT(DISTINCT address_key_identifier) AS key_count, SUM(amount) AS amount FROM transaction_output', values: []}]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /PASS whole-count: transaction_output whole table: counted by design/);
    assert.match(run.stdout, /1 statements, 0 failing/);
});

test('an aggregate with a condition or a GROUP BY on the table still fails', (t) => {
    const run = runCheck('grouped-count', [
        {sql: 'SELECT address_key_identifier, COUNT(*) AS output_count FROM transaction_output GROUP BY address_key_identifier', values: []},
        {sql: 'SELECT COUNT(*) AS output_count FROM transaction_output WHERE amount + 0 > ?', values: [1000]},
        {sql: 'SELECT transaction_id, amount FROM transaction_output', values: []}
    ]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 1, run.stderr);
    assert.doesNotMatch(run.stdout, /counted by design/);
    assert.match(run.stdout, /3 statements, 3 failing/);
});

test('the branch\'s index files are loaded first: the scan its index covers passes, the files\' other statements never run', async(t) => {
    // the main explain database (millix_explain): this test's own index, dropped after
    const name    = 'explain_check_test_amount';
    const indexes = path.join(folder, 'indexes');
    fs.mkdirSync(indexes);
    fs.writeFileSync(path.join(indexes, 'explain-check-test.sql'), `-- planted\nCREATE INDEX ${name} ON transaction_output ((amount + 0));\nDROP TABLE transaction_output;\n`);
    const entry = {database: 'millix_fx_check', sql: 'SELECT transaction_id, amount FROM transaction_output WHERE amount + 0 = ?', values: [1000]};
    const env   = process.env;
    const connection = await mysql.createConnection({
        user      : env.MILLIX_DATABASE_USER,
        password  : fs.readFileSync(env.MILLIX_DATABASE_PASSWORD_FILE, 'utf8').replace(/\r?\n$/, ''),
        socketPath: env.MILLIX_DATABASE_SOCKET,
        database  : 'millix_explain'
    });
    const drop = () => connection.query(`DROP INDEX ${name} ON transaction_output`).catch(() => undefined);
    try {
        await drop();
        const without = runCheck('no-index-file', [entry]);
        assert.strictEqual(without.status, 1, without.stdout + without.stderr);
        const run = runCheck('with-index-file', [entry], ['--indexes', indexes]);
        t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
        assert.strictEqual(run.status, 0, run.stdout + run.stderr);
        assert.match(run.stdout, /indexes: millix_explain: 1 added from explain-check-test.sql/);
        const again = runCheck('with-index-file-again', [entry], ['--indexes', indexes]);
        assert.strictEqual(again.status, 0, again.stdout + again.stderr);
        assert.match(again.stdout, /indexes: millix_explain: 0 added/);
        const [[{count}]] = await connection.query('SELECT COUNT(*) AS count FROM transaction_output');
        assert.ok(count > 1000, 'the DROP TABLE in the file never ran');
    }
    finally {
        await drop();
        await connection.end();
    }
});

test('a page under a LIMIT passes when its scan examines no more rows than the LIMIT', (t) => {
    const run = runCheck('limited-page', [{sql: 'SELECT transaction_id, output_position, amount FROM transaction_output ORDER BY transaction_id DESC, output_position DESC LIMIT ?', values: [50]}]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /PASS limited-page: transaction_output read under LIMIT 50: 50 of \d+ rows examined/);
});

test('a LIMIT whose scan examines more rows than the LIMIT still fails', (t) => {
    const run = runCheck('limited-scan', [
        // no row matches: the scan reads every row looking for 50
        {sql: 'SELECT transaction_id FROM transaction_output WHERE amount + 0 = ? LIMIT ?', values: [-1, 50]},
        // sorted by an expression: every row is read before the first 50
        {sql: 'SELECT transaction_id FROM transaction_output ORDER BY amount + 0 DESC LIMIT ?', values: [50]}
    ]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 1, run.stdout + run.stderr);
    assert.doesNotMatch(run.stdout, /read under LIMIT/);
    assert.match(run.stdout, /2 statements, 2 failing/);
});
