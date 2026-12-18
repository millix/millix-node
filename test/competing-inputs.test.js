import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import config from '../core/config/config';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import ValidationWork from '../core/wallet/validation-work';
import {Database} from '../database/database';
import {Pool} from '../database/pool/pool';
import {describeOperation} from '../database/pool/sqlite-operation';
import TransactionMysql from '../database/repositories/mysql/transaction';
import {isMysql, openTestDatabase} from './database';
import {buildTransaction, escrowInput, newKey, walletAddress} from './helper';
import {openLedger} from './transaction-ledger';

const source = (id, position) => ({output_transaction_id: id, output_position: position});

// The SQLite test ledger uses private in-memory databases. Attach a
// snapshot of the root with its real tables and indexes.
async function attachRoot(t, main, shard) {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'millix-spenders-'));
    const file = path.join(dir, 'root.sqlite');
    t.after(() => rm(dir, {recursive: true, force: true}));
    await promisify(main.database.run).call(main.database, 'VACUUM INTO ?', [file]);
    await promisify(shard.database.run).call(shard.database, 'ATTACH DATABASE ? AS shard_zero', [file]);
    shard.database.shardZero = 'shard_zero';
}

test('one shard lookup returns every matching spender, including flagged rows, for the exact output pairs', async t => {
    const db = await openTestDatabase(t, 'shard');
    const repository = new (Database.repositoryClass('Transaction'))(db);
    const write = isMysql ? db.query.bind(db) : promisify(db.run).bind(db);
    await write('INSERT INTO `transaction` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, status) VALUES ' +
        "('target', 's', 1, 'n', 'h', 1), ('other', 's', 2, 'n', 'h', 1), ('invalid', 's', 3, 'n', 'h', 3)");
    await write('INSERT INTO transaction_input (transaction_id, shard_id, input_position, output_transaction_id, output_position, status, is_double_spend) VALUES ' +
        "('target', 's', 0, 'a', 0, 1, 0), ('other', 's', 0, 'a', 0, 1, 1), ('other', 's', 1, 'b', 1, 1, 0), " +
        "('invalid', 's', 0, 'a', 0, 3, 0), ('invalid', 's', 1, 'a', 1, 3, 0), ('invalid', 's', 2, 'b', 0, 3, 0)");

    const query = t.mock.method(db, isMysql ? 'query' : 'all');
    assert.deepEqual(await repository.listCompetingTransactionInputs('target', []), []);
    assert.equal(query.mock.callCount(), 0);
    const rows = await repository.listCompetingTransactionInputs('target', [source('a', 0), source('b', 1), source('a', 0)]);
    assert.equal(query.mock.callCount(), 1);
    const order = (a, b) => a.transaction_id.localeCompare(b.transaction_id) || a.output_position - b.output_position;
    rows.sort(order);
    assert.deepEqual(rows, [
        {transaction_id: 'invalid', ...source('a', 0)},
        {transaction_id: 'other', ...source('a', 0)},
        {transaction_id: 'other', ...source('b', 1)}
    ]);
    assert.deepEqual(await repository.listCompetingTransactionInputs('target', [source('b', 1)]), [rows[2]]);
    const target = {transaction_id: 'target', ...source('a', 0)};
    const all = inputs => repository.listCompetingTransactionInputs(null, inputs).then(matches => matches.sort(order));
    assert.deepEqual(await all([source('a', 0)]), [rows[0], rows[1], target]);
    assert.deepEqual(await all([source('a', 0), source('b', 1)]), [...rows, target]);
});

test('SQLite probes the composite spend index once per output in a full batch', {skip: isMysql}, async t => {
    const db = await openTestDatabase(t, 'shard');
    const repository = new (Database.repositoryClass('Transaction'))(db);
    const inputs = Array.from({length: config.TRANSACTION_INPUT_MAX}, (_, i) => source('funding-' + i, i));
    const query = t.mock.method(db, 'all');
    assert.deepEqual(await repository.listCompetingTransactionInputs('target', inputs), []);
    assert.equal(query.mock.callCount(), 1);
    const [sql, parameters] = query.mock.calls[0].arguments;
    const plan = await promisify(db.all).call(db, 'EXPLAIN QUERY PLAN ' + sql, parameters);
    assert.ok(plan.some(row => /SEARCH i USING INDEX .*\(output_transaction_id=\? AND output_position=\?\)/.test(row.detail)));
});

test('one fresh indexed probe covers shard zero and the first attached shard without skipping later shards', async t => {
    const {main, openShard} = await openLedger(t);
    async function add(repository, id, funding, position) {
        const db = repository.database;
        const write = isMysql ? db.query.bind(db) : promisify(db.run).bind(db);
        await write('INSERT INTO `transaction` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, status) ' +
            "VALUES (?, 's', 1, 'n', 'h', 3)", [id]);
        await write('INSERT INTO transaction_input (transaction_id, shard_id, input_position, output_transaction_id, output_position, status, is_double_spend) ' +
            "VALUES (?, 's', 0, ?, ?, 3, 1)", [id, funding, position]);
    }
    await add(main, 'first', 'a', 0);
    await add(main, 'target', 'a', 0);
    const shard = await openShard('attached');
    if (!isMysql) {
        await attachRoot(t, main, shard);
    }
    await add(shard, 'target', 'a', 0);
    await add(shard, 'second', 'a', 0);
    await add(shard, 'wrong-position', 'a', 1);
    const consensus = new WalletTransactionConsensus();
    const work = new ValidationWork();
    const lookup = (inputs, skip) => consensus._loadCompetingInputs({transaction_id: 'target', transaction_input_list: inputs}, skip, work);
    const method = isMysql ? 'query' : 'all';
    const rootQueries = t.mock.method(main.database, method);
    const probes = t.mock.method(shard.database, method);
    const a = source('a', 0);
    const b = source('b', 1);
    const first = {transaction_id: 'first', ...a};
    const second = {transaction_id: 'second', ...a};
    assert.deepEqual(await lookup([a]), {'a:0': [first, second]});

    // The next request must discover new spenders and newly opened shards.
    await add(shard, 'late', 'b', 1);
    const other = await openShard('other');
    await add(other, 'third', 'a', 0);
    const inputs = [a, b, ...Array.from({length: config.TRANSACTION_INPUT_MAX - 2}, (_, i) => source('unspent-' + i, 0))];
    const late = {transaction_id: 'late', ...b};
    assert.deepEqual(await lookup(inputs), {'a:0': [first, second, {transaction_id: 'third', ...a}], 'b:1': [late]});
    assert.deepEqual(await lookup([a, b], a), {'b:1': [late]});
    // Both stored copies of the target are visible to a recheck.
    const all = async pairs => (await shard.listCompetingTransactionInputs(null, pairs, true)).map(row => row.transaction_id).sort();
    assert.deepEqual(await all([a]), ['first', 'second', 'target', 'target']);
    assert.deepEqual(await all([a, b]), ['first', 'late', 'second', 'target', 'target']);
    assert.equal(rootQueries.mock.callCount(), 0);
    const queries = probes.mock.calls.filter(call => call.arguments[0].includes('UNION ALL'));
    assert.equal(queries.length, 5);
    assert.equal(work.snapshot().pairedLookups, 3);
    if (!isMysql) {
        for (const {arguments: [sql, parameters]} of queries) {
            assert.equal(describeOperation({type: 'all', data: {sql}}).maintenance, 'competingInputs');
            assert.ok(parameters.length <= 3);
            const plan = await promisify(shard.database.all).call(shard.database, 'EXPLAIN QUERY PLAN ' + sql, parameters);
            assert.equal(plan.filter(row => /SEARCH i USING INDEX .*\(output_transaction_id=\? AND output_position=\?\)/.test(row.detail)).length, 2);
            assert.equal(plan.filter(row => /SEARCH t USING COVERING INDEX .*\(transaction_id=\?\)/.test(row.detail)).length, 2);
        }
    }
    t.mock.method(other, 'listCompetingTransactionInputs', async () => { throw Error('unreadable index'); });
    await assert.rejects(lookup(inputs), {cause: 'peer_error', transaction_id_fail: 'target'});
});

test('a SQLite worker reuses probes without retaining bindings, snapshots or failed reads', {skip: isMysql}, async t => {
    const {main} = await openLedger(t);
    const dir = await mkdtemp(path.join(os.tmpdir(), 'millix-probes-'));
    const pool = new Pool(dir, 'shard.sqlite', path.join(__dirname, '../scripts/initialize-millix-shard-sqlite3.sql'), 1);
    t.after(async () => {
        await promisify(pool.close).call(pool);
        await rm(dir, {recursive: true, force: true});
    });
    await pool.initialize();
    const exec = promisify(pool.exec).bind(pool);
    const shard = new (Database.repositoryClass('Transaction'))(pool);
    const lookup = (inputs, id = 'target') => shard.listCompetingTransactionInputs(id, inputs, true);
    const a = source('funding', 0);
    const b = source('funding', 1);
    const late = {transaction_id: 'late', ...b};
    await assert.rejects(lookup([b]), /no such table/);
    await attachRoot(t, main, shard);
    assert.deepEqual(await lookup([b]), []);
    assert.deepEqual(await lookup([a, b]), []);
    await exec(`
        INSERT INTO shard_zero.\`transaction\` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, status)
        VALUES ('late', 's', 1, 'n', 'h', 3);
        INSERT INTO shard_zero.transaction_input (transaction_id, shard_id, input_position, output_transaction_id, output_position, status, is_double_spend)
        VALUES ('late', 's', 0, 'funding', 1, 3, 1);`);
    assert.deepEqual(await lookup([b]), [late]);
    assert.deepEqual(await lookup([a, b]), [late]);
    assert.deepEqual(await lookup([a]), []);
    assert.deepEqual(await lookup([b, a]), [late]);
    assert.deepEqual(await lookup([b, a], 'late'), []);
    assert.deepEqual(await lookup([b, a], null), [late]);
    assert.deepEqual(await lookup([b], 'late'), []);
    assert.deepEqual(await lookup([b], null), [late]);
    await exec('ALTER TABLE shard_zero.transaction_input RENAME TO hidden');
    await assert.rejects(lookup([b]), /no such table/);
    await exec('ALTER TABLE shard_zero.hidden RENAME TO transaction_input');
    assert.deepEqual(await lookup([b]), [late]);
    await exec('DETACH DATABASE shard_zero');
    await assert.rejects(lookup([b]), /no such table/);
    await attachRoot(t, main, shard);
    assert.deepEqual(await lookup([b]), []);
    assert.deepEqual(await lookup([a, b]), []);
});

test('a spend moving between SQLite snapshots is probed again in source-first order', {skip: isMysql}, async t => {
    const {main, openShard} = await openLedger(t);
    const owner = newKey();
    const transaction = buildTransaction({
        inputList: [escrowInput(walletAddress(owner), 5000)],
        outputList: [{...walletAddress(newKey()), amount: 1000}],
        signerList: [owner]
    });
    const {transaction_id: id, shard_id: shardID, transaction_input_list: [input]} = transaction;
    const shard = await openShard(shardID);
    t.after(() => [main, shard].forEach(repository => repository.clearTransactionObjectCache(id)));
    await main.addTransactionFromObject({
        ...structuredClone(transaction),
        transaction_date: new Date(transaction.transaction_date * 1000).toISOString()
    }, true);

    // Simulate SQLite observing the old destination, then the new root.
    // The real pruning path moves the spend between these snapshots.
    const reads = t.mock.method(shard, '_allRows');
    reads.mock.mockImplementationOnce(async sql => {
        assert.match(sql, /UNION ALL/);
        await main._pruneShardZeroTransaction(id, shardID, new Set());
        assert.equal(await main.getTransaction(id), undefined);
        await attachRoot(t, main, shard);
        return [];
    });
    assert.deepEqual(await shard.listCompetingTransactionInputs('target', [input], true),
        [{transaction_id: id, ...source(input.output_transaction_id, input.output_position)}]);
    assert.match(reads.mock.calls.at(-2).arguments[0], /FROM shard_zero\.transaction_input/);
    assert.match(reads.mock.calls.at(-1).arguments[0], /FROM main\.transaction_input/);
});

test('MySQL binds the optional exclusion once per shard on single and batched spend probes', async t => {
    const a = source('a', 0);
    const b = source('b', 1);
    const rows = [{transaction_id: 'target', ...a}];
    const query = t.mock.fn(async () => rows);
    const repository = new TransactionMysql({query, shardZero: '`root`'});
    for (const paired of [false, true]) {
        for (const inputs of [[a], [a, b]]) {
            assert.deepEqual(await repository.listCompetingTransactionInputs(null, inputs, paired), rows);
            const [sql, params] = query.mock.calls.at(-1).arguments;
            assert.equal(sql.match(/NOT \(i\.transaction_id <=> \?\)/g).length, paired ? 2 : 1);
            assert.equal(sql.includes('`root`.transaction_input'), paired);
            const expected = inputs.length === 1 ? ['a', 0, null] : ['a', 0, 'b', 1, null];
            assert.deepEqual(params, paired ? expected.concat(inputs.length === 1 ? expected : [null]) : expected);
        }
    }
});

test('MySQL binds bounded batches and a failed batch rejects the whole competing-spend lookup', async t => {
    const failure = new Error('incomplete index read');
    const query = t.mock.fn(async () => { throw failure; });
    query.mock.mockImplementationOnce(async () => [{transaction_id: 'other', ...source('id-0', 0)}]);
    const repository = new TransactionMysql({query});
    const inputs = Array.from({length: config.TRANSACTION_INPUT_MAX + 1}, (_, i) => source('id-' + i, 0));
    await assert.rejects(repository.listCompetingTransactionInputs('target', inputs), failure);
    assert.equal(query.mock.callCount(), 2);
    const [sql, parameters] = query.mock.calls[0].arguments;
    assert.match(sql, /VALUES ROW\(\?, \?\)/);
    assert.equal(parameters.length, 2 * config.TRANSACTION_INPUT_MAX + 1);
    assert.deepEqual(query.mock.calls[1].arguments[1], [inputs.at(-1).output_transaction_id, 0, 'target']);
});
