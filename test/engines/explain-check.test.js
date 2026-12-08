// scripts/mysql/explain-check.js against the explain ledger
// (millix_explain*, ticket node-017): a statement on transaction_output by a
// column with no index fails, the same by its key passes. Run on the
// Starlink mini through ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const crypto                = require('crypto');
const fs                    = require('fs');
const os                    = require('os');
const path                  = require('path');
const {spawnSync}           = require('child_process');

const SCRIPT   = path.join(__dirname, '..', '..', 'scripts', 'mysql', 'explain-check.js');
// the genesis shard of the main network, as a test's copy names it
const GENESIS  = 'qGuUgMMVmaCvqrvoWG6zARjkrujGMpzJmpNhBgz1y3RjBG7ZR';
const DATABASE = `millix_fx_check_shard_${crypto.createHash('sha256').update(GENESIS).digest('hex').substring(0, 24)}`;

let folder;

before(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'explain-check-'));
});

after(() => fs.rmSync(folder, {recursive: true, force: true}));

function runCheck(name, entries) {
    const log = path.join(folder, `${name}.log`);
    fs.writeFileSync(log, entries.map(entry => JSON.stringify({database: DATABASE, ...entry})).join('\n') + '\n');
    return spawnSync(process.execPath, [SCRIPT, name, '--log', log], {encoding: 'utf8'});
}

test('a statement on transaction_output by a column with no index fails, naming the table and the column', (t) => {
    const run = runCheck('planted-scan', [{sql: 'SELECT transaction_id, amount FROM transaction_output WHERE amount = ?', values: [1000]}]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 1, run.stderr);
    assert.match(run.stdout, /FAIL planted-scan: reads transaction_output whole \(access type ALL/);
    assert.match(run.stdout, /transaction_output by: amount/);
});

test('the same read by its key passes', (t) => {
    const run = runCheck('keyed-read', [{sql: 'SELECT transaction_id, amount FROM transaction_output WHERE transaction_id = ? AND output_position = ?', values: ['someTransaction', 0]}]);
    t.diagnostic(run.stdout.trim());
    assert.strictEqual(run.status, 0, run.stdout + run.stderr);
    assert.match(run.stdout, /1 statements, 0 failing/);
});

test('a join reads by its alias: the scanned table is named by its own name', (t) => {
    const run = runCheck('join', [{sql: 'SELECT o.amount, t.transaction_date FROM transaction_output o JOIN `transaction` t ON t.transaction_id = o.transaction_id WHERE o.address_key_identifier = ?', values: ['someKey']}]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 1, run.stderr);
    assert.match(run.stdout, /reads transaction_output whole/);
    assert.match(run.stdout, /transaction_output by: address_key_identifier/);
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
        {sql: 'SELECT COUNT(*) AS output_count FROM transaction_output WHERE amount > ?', values: [1000]},
        {sql: 'SELECT transaction_id, amount FROM transaction_output', values: []}
    ]);
    t.diagnostic(run.stdout.trim().replace(/\n/g, ' | '));
    assert.strictEqual(run.status, 1, run.stderr);
    assert.doesNotMatch(run.stdout, /counted by design/);
    assert.match(run.stdout, /3 statements, 3 failing/);
});
