import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import config from '../core/config/config';
import {Database} from '../database/database';
import TransactionMysql from '../database/repositories/mysql/transaction';
import {isMysql, openTestDatabase} from './database';

const source = (id, position) => ({output_transaction_id: id, output_position: position});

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
    rows.sort((a, b) => a.transaction_id.localeCompare(b.transaction_id) || a.output_position - b.output_position);
    assert.deepEqual(rows, [
        {transaction_id: 'invalid', ...source('a', 0)},
        {transaction_id: 'other', ...source('a', 0)},
        {transaction_id: 'other', ...source('b', 1)}
    ]);
    assert.deepEqual(await repository.listCompetingTransactionInputs('target', [source('b', 1)]), [rows[2]]);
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
