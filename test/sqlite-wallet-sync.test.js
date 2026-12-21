import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {Pool} from '../database/pool/pool';
import {describeOperation} from '../database/pool/sqlite-operation';
import Transaction from '../database/repositories/transaction';
import {isMysql, openTestDatabase} from './database';

async function setup(t, pooled = false) {
    const directory = await mkdtemp(path.join(os.tmpdir(), 'millix-wallet-sync-'));
    const root = await openTestDatabase(t, 'main');
    const db = pooled ?
        new Pool(directory, 'shard.sqlite', path.join(__dirname, '../scripts/initialize-millix-shard-sqlite3.sql'), 3) :
        await openTestDatabase(t, 'shard');
    if (pooled) {
        await db.initialize();
        t.after(() => promisify(db.close).call(db));
    }
    t.after(() => rm(directory, {force: true, recursive: true}));
    const file = path.join(directory, 'root.sqlite');
    await promisify(root.run).call(root, 'VACUUM INTO ?', [file]);
    await promisify(db.run).call(db, 'ATTACH DATABASE ? AS shard_zero', [file]);
    return {repository: new Transaction(db), exec: promisify(db.exec).bind(db), all: promisify(db.all).bind(db)};
}

test('real SQLite pools dispatch wallet and spend pages as background work but give competing reads priority',
    {skip: isMysql, timeout: 15000}, async t => {
        const {repository, exec} = await setup(t, true);
        await exec(`
            WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 130)
            INSERT INTO transaction_output
                (transaction_id, shard_id, output_position, address, address_key_identifier, amount)
            SELECT 'tx-' || n, 's', 0, 'address', 'wallet', 1 FROM seq;
            INSERT INTO transaction_input
                (transaction_id, shard_id, input_position, output_transaction_id, output_position, address_key_identifier)
            SELECT transaction_id, 's', 0, 'parent', 0, 'wallet' FROM transaction_output;`);
        const pool = repository.database;
        const dispatched = t.mock.method(pool, '_dispatch');
        const end = await repository.getSpendQueueEnd('wallet', 'wallet');
        await Promise.all([
            repository.getTransactionToSyncWallet('wallet'),
            repository.getWalletSpendQueuePage('wallet', null, end, 32),
            repository.listCompetingTransactionInputs('target', [{output_transaction_id: 'parent', output_position: 0}], true)
        ]);
        const counts = {};
        for (const {arguments: [worker, job]} of dispatched.mock.calls) {
            const label = describeOperation(job.message).maintenance;
            if (label === 'competingInputs') {
                assert.ok(!job.background);
            }
            else {
                assert.ok(job.background);
                assert.notEqual(worker, pool.workerList[0]);
            }
            if (label) counts[label] = (counts[label] || 0) + 1;
        }
        assert.deepEqual(counts, {walletSyncOutputs: 3, walletSyncInputs: 3, spendQueuePage: 1, competingInputs: 1});
    });

test('stat summary counts both SQLite databases on background readers', {skip: isMysql, timeout: 15000}, async t => {
    const {repository, exec} = await setup(t, true);
    await exec(`
        INSERT INTO main.\`transaction\` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, is_stable)
        VALUES ('a', 's', 1, 'node', 'hash', 1), ('b', 's', 2, 'node', 'hash', 0);
        INSERT INTO shard_zero.\`transaction\` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, is_stable)
        VALUES ('c', 's', 3, 'node', 'hash', 0);`);
    const pool = repository.database;
    const dispatched = t.mock.method(pool, '_dispatch');
    assert.deepEqual(await Promise.all([repository.countAllTransactions(), repository.countAllUnstableTransactions()]), [3, 2]);
    assert.equal(dispatched.mock.callCount(), 2);
    for (const {arguments: [worker, job]} of dispatched.mock.calls) {
        assert.ok(job.background);
        assert.notEqual(worker, pool.workerList[0]);
    }
});

test('wallet sync seeks inside timestamp ties and returns distinct local leaves and outgoing payments from both databases',
    {skip: isMysql}, async t => {
        const {repository, exec, all} = await setup(t);
        for (const schema of ['main', 'shard_zero']) {
            // The first two pages have no leaves or outgoing payments. The
            // first timestamp spans both pages and was inserted out of order.
            await exec(`
                WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1350)
                INSERT INTO ${schema}.transaction_output
                    (transaction_id, shard_id, output_position, address, address_key_identifier, amount, create_date)
                SELECT '${schema}-' || n, 's', 0, 'address', 'wallet', 1, n NOT BETWEEN 100 AND 1200 FROM seq;
                WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1349)
                INSERT INTO ${schema}.transaction_input
                    (transaction_id, shard_id, input_position, output_transaction_id, output_position, address_key_identifier, status)
                SELECT '${schema}-' || (n + 1), 's', 0, '${schema}-' || n, 0, 'wallet', 3 FROM seq;
                INSERT INTO ${schema}.transaction_output
                    (transaction_id, shard_id, output_position, address, address_key_identifier, amount)
                VALUES ('shared','s',0,'address','wallet',1), ('shared','s',1,'address','wallet',1),
                       ('withdrawal','s',0,'address','other',1);
                INSERT INTO ${schema}.transaction_input
                    (transaction_id, shard_id, input_position, output_transaction_id, output_position, address_key_identifier)
                VALUES ('withdrawal','s',0,'shared',0,'wallet'), ('withdrawal','s',1,'elsewhere',0,'wallet');`);
        }
        // A spender in the other database must not hide a local leaf.
        await exec(`INSERT INTO transaction_input (transaction_id, shard_id, input_position, output_transaction_id, output_position)
                    VALUES ('foreign', 's', 0, 'shard_zero-1350', 0)`);
        const read = t.mock.method(repository, '_allRows');
        const rows = await repository.getTransactionToSyncWallet('wallet');
        assert.deepEqual(rows.map(row => row.transaction_id), ['main-1350', 'shard_zero-1350', 'shared', 'withdrawal']);
        const labels = new Set();
        for (const {arguments: [sql, parameters]} of read.mock.calls) {
            if (!sql.includes('wallet_sync')) continue;
            const label = describeOperation({type: 'all', data: {sql}}).maintenance;
            labels.add(label);
            const plan = (await all('EXPLAIN QUERY PLAN ' + sql, parameters)).map(row => row.detail);
            assert.ok(plan.every(line => !/^SCAN (?:main|shard_zero|[io]\b)/.test(line)));
            if (label === 'walletSyncOutputs') {
                assert.ok(plan.some(line => /SEARCH i USING COVERING INDEX .*output_transaction_id=\? AND output_position=\?/.test(line)));
                if (sql.includes('UNION ALL')) {
                    assert.ok(plan.some(line => /create_date=\? AND rowid>\?/.test(line)));
                }
            }
            else {
                assert.ok(plan.some(line => /SEARCH o USING COVERING INDEX .*transaction_id=\? AND address_key_identifier=\?/.test(line)));
            }
        }
        assert.deepEqual(labels, new Set(['walletSyncInputs', 'walletSyncOutputs']));
        assert.deepEqual(await repository.getTransactionToSyncWallet('unknown'), []);
    });

test('slow wallet reads have distinct labels without exposing address or transaction parameters', {skip: isMysql}, async t => {
    const {repository} = await setup(t);
    const all = t.mock.method(repository.database, 'all');
    const read = async (label, query) => {
        await query;
        const [sql, parameters] = all.mock.calls.at(-1).arguments;
        const info = describeOperation({type: 'all', data: {sql, parameters}});
        assert.equal(info.maintenance, label);
        assert.ok(!JSON.stringify(info).includes('secret'));
    };
    await read('walletUnstable', repository.getWalletUnstableTransactions('secret', []));
    await read('walletLeaves', repository.listWalletLeafTransactions('secret'));
    await read('getTransactionOutputs', repository.getTransactionOutputs('secret'));
    await read('listTransactionOutput', repository.listTransactionOutput({address_key_identifier: 'secret'}));
    await read('freeOutputs', repository.getFreeOutput('secret'));
    await read('allBalances', repository.getAllWalletBalance(true));
    const sql = repository._singleValidationQuery('shard_zero.address_attribute', true);
    assert.equal(describeOperation({type: 'all', data: {sql}}).maintenance, 'validationTransaction');
});

test('wallet sync bounds a pass and propagates a failed page instead of returning partial IDs', {skip: isMysql}, async t => {
    const {repository, exec} = await setup(t);
    await exec(`WITH RECURSIVE seq(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM seq WHERE n < 1200)
        INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount)
        SELECT 'tx-' || n, 's', 0, 'address', 'wallet', 1 FROM seq`);
    const read = repository._allRows.bind(repository);
    let pages = 0;
    t.mock.method(repository, '_allRows', async (sql, parameters) => {
        const rows = await read(sql, parameters);
        if (sql.includes('wallet_sync') && ++pages === 1) {
            await exec(`INSERT INTO transaction_output
                (transaction_id, shard_id, output_position, address, address_key_identifier, amount)
                VALUES ('later','s',0,'address','wallet',1)`);
        }
        return rows;
    });
    assert.equal((await repository.getTransactionToSyncWallet('wallet')).length, 1200);
    assert.ok(pages > 1);
    assert.equal((await repository.getTransactionToSyncWallet('wallet')).length, 1201);
    repository._allRows.mock.mockImplementation((sql, parameters) =>
        sql.includes('UNION ALL') ? Promise.reject(new Error('page failed')) : read(sql, parameters));
    await assert.rejects(repository.getTransactionToSyncWallet('wallet'), /page failed/);
});
