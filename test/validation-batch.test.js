import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import config from '../core/config/config';
import genesis from '../core/genesis/genesis-config';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import {isMysql} from './database';
import {buildTransaction, escrowInput, newKey, walletAddress} from './helper';
import {openLedger} from './transaction-ledger';

async function setup(t) {
    const ledger = await openLedger(t);
    const owner = newKey();
    let sequence = 0;
    const store = async (signers = [owner]) => {
        const transaction = buildTransaction({
            inputList : signers.map((key, index) => escrowInput(walletAddress(key), 2000, undefined, index)),
            outputList: signers.map(key => ({...walletAddress(key), amount: 1000})),
            signerList: signers,
            metadata  : {note: String(++sequence)}
        });
        await ledger.main.addTransactionFromObject({
            ...structuredClone(transaction),
            transaction_date: new Date(transaction.transaction_date * 1000).toISOString()
        }, true);
        t.after(() => ledger.main.clearTransactionObjectCache(transaction.transaction_id));
        return transaction;
    };
    return {...ledger, store, owner};
}

test('one validation batch reads all evidence including flagged signers and local spend flags', {timeout: 30000}, async t => {
    const {main, store, owner, update} = await setup(t);
    const first = await store([owner, newKey()]);
    const second = await store();
    const third = await store();
    await update('UPDATE transaction_signature SET signer_data = NULL WHERE transaction_id = ?', first.transaction_id);
    await update('UPDATE transaction_signature SET status = 3 WHERE transaction_id = ?', second.transaction_id);
    await update('UPDATE `transaction` SET status = 3 WHERE transaction_id = ?', second.transaction_id);
    await update('UPDATE transaction_input SET is_double_spend = 1 WHERE transaction_id = ?', third.transaction_id);
    await update('UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?', third.transaction_id);
    const transactions = [first, second, third];
    const ids = transactions.map(item => item.transaction_id);
    const expected = await Promise.all(ids.map(id => main.getTransactionObject(id, {readOnly: true})));
    const query = t.mock.method(main.database, isMysql ? 'query' : 'all');
    const result = await main.getTransactionObjectsForValidation([...ids, 'missing', ids[0]]);
    assert.equal(result.size, 3);
    const [sql, params] = query.mock.calls[0].arguments;
    if (isMysql) {
        assert.equal(query.mock.callCount(), 7); // header, inputs, outputs, signatures, keys, attributes, parents
        assert.ok(query.mock.calls.every(call => /^SELECT .* IN \(/.test(call.arguments[0])));
        assert.equal(params.length, 4);
    }
    else {
        assert.equal(query.mock.callCount(), 1);
        assert.deepEqual(JSON.parse(params[1]), [...ids, 'missing']);
        const plan = await main._allRows('EXPLAIN QUERY PLAN ' + sql, params);
        assert.equal(plan.filter(row => row.detail.startsWith('SEARCH ')).length, 7);
        assert.ok(!plan.some(row => /^SCAN (?!JSON_EACH )/i.test(row.detail)));
    }
    for (const [index, id] of ids.entries()) {
        const {stored} = result.get(id);
        assert.deepEqual(stored, expected[index]);
        assert.deepEqual(walletUtils.normalizeStoredTransaction(main, stored, id), transactions[index]);
    }
});

test('a missing or malformed part affects only its own transaction and never schedules a write', {timeout: 30000}, async t => {
    const {main, store, update} = await setup(t);
    const damaged = [];
    for (const sql of [
        'DELETE FROM transaction_signature WHERE transaction_id = ?',
        'DELETE FROM transaction_input WHERE transaction_id = ?',
        'DELETE FROM transaction_output WHERE transaction_id = ?',
        'DELETE FROM transaction_parent WHERE transaction_id_child = ?',
        "UPDATE transaction_output_attribute SET `value` = '{' WHERE transaction_id = ?"
    ]) {
        const {transaction_id: id} = await store();
        await update(sql, id);
        damaged.push(id);
    }
    const valid = await store();
    const recovery = t.mock.method(main, '_scheduleMissingSignatureRecovery');
    main._missingSignatureRecoveries.set('recovering', Promise.resolve());
    const rows = await main.getTransactionObjectsForValidation([...damaged, valid.transaction_id, 'recovering', 'absent']);
    assert.ok(rows.get(valid.transaction_id).stored);
    assert.equal(rows.has('absent'), false);
    assert.deepEqual(rows.get('recovering'), {error: 'unavailable'});
    for (const id of damaged) {
        assert.deepEqual(rows.get(id), {error: 'damaged'});
    }
    assert.equal(recovery.mock.callCount(), 0);
});

test('a binary attribute cannot hide an intact sibling from SQLite validation', {skip: isMysql}, async t => {
    const {main, store, update} = await setup(t);
    const damaged = await store();
    const valid = await store();
    await update("UPDATE transaction_output_attribute SET value = X'00' WHERE transaction_id = ?", damaged.transaction_id);
    const rows = await main.getTransactionObjectsForValidation([damaged.transaction_id, valid.transaction_id]);
    assert.deepEqual(rows.get(damaged.transaction_id), {error: 'damaged'});
    assert.deepEqual(walletUtils.normalizeStoredTransaction(main, rows.get(valid.transaction_id).stored, valid.transaction_id), valid);
});

test('a shard uses current main database address attributes, including disabled public keys', {timeout: 30000}, async t => {
    const {main, openShard, store, owner, update} = await setup(t);
    const {transaction_id: id} = await store();
    const shard = await openShard('other');
    await shard.addTransactionFromShardObject(await main.getTransactionObject(id, {readOnly: true}), true);
    t.after(() => shard.clearTransactionObjectCache(id));
    const key = async () => {
        const {stored} = (await shard.getTransactionObjectsForValidation([id])).get(id);
        return stored.transaction_signature_list[0].address_attribute.key_public;
    };
    assert.equal(await key(), owner.public_key);
    await update('UPDATE address_attribute SET status = 3 WHERE address_base = ?', owner.address_base);
    assert.equal(await key(), null);
    const error = new Error('address query unavailable');
    t.mock.method(main.addressRepository, 'listAddressAttribute', async () => { throw error; });
    await assert.rejects(key(), error);
});

test('an attached SQLite shard resolves current legacy signer keys in the batch query', {skip: isMysql}, async t => {
    const {main, openShard, store, owner, update} = await setup(t);
    const ids = [(await store()).transaction_id, (await store()).transaction_id];
    const shard = await openShard('other');
    for (const id of ids) {
        await update('UPDATE transaction_signature SET signer_data = NULL WHERE transaction_id = ?', id);
        await shard.addTransactionFromShardObject(await main.getTransactionObject(id, {readOnly: true}), true);
        t.after(() => shard.clearTransactionObjectCache(id));
    }
    const run = promisify(shard.database.run).bind(shard.database);
    await run("ATTACH DATABASE ':memory:' AS shard_zero");
    await run('CREATE TABLE shard_zero.address_attribute AS SELECT ? AS address_base, ? AS address_attribute_type_id, ? AS value, 1 AS status',
        [owner.address_base, main.normalizationRepository.get('key_public'), owner.public_key]);
    shard.database.shardZero = 'shard_zero';
    const query = t.mock.method(shard.database, 'all');
    const keys = async () => [...(await shard.getTransactionObjectsForValidation(ids)).values()].map(
        ({stored}) => stored.transaction_signature_list[0].address_attribute.key_public);
    assert.deepEqual(await keys(), [owner.public_key, owner.public_key]);
    await run('UPDATE shard_zero.address_attribute SET status = 3');
    assert.deepEqual(await keys(), [null, null]);
    assert.equal(query.mock.callCount(), 2);
});

test('a batch resolves each hash independently, falling back only for damaged or missing IDs', {timeout: 30000}, async t => {
    const {main, openShard, store, update} = await setup(t);
    const good = await store();
    const damaged = await store();
    const shard = await openShard('other');
    const id = damaged.transaction_id;
    await shard.addTransactionFromShardObject(await main.getTransactionObject(id, {readOnly: true}), true);
    t.after(() => shard.clearTransactionObjectCache(id));
    await update('UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?', id);
    const recovery = t.mock.method(wallet, 'recoverTransaction', () => {});
    const read = t.mock.method(shard, 'getTransactionObjectsForValidation');
    const results = await wallet.readVerifiedTransactions([good.transaction_id, id, 'absent']);
    assert.deepEqual(read.mock.calls[0].arguments[0], [id, 'absent']);
    assert.deepEqual(results.get(good.transaction_id).transaction, good);
    assert.deepEqual(results.get(id).transaction, damaged);
    assert.deepEqual(results.get('absent').error, {cause: 'transaction_not_found', transaction_id_fail: 'absent'});
    assert.equal(recovery.mock.callCount(), 1);
    assert.deepEqual(recovery.mock.calls[0].arguments, [id, new Set([main]), damaged]);

    read.mock.mockImplementationOnce(async () => { throw new Error('unavailable shard'); });
    const failed = await wallet.readVerifiedTransactions([good.transaction_id, id, 'absent']);
    assert.deepEqual(failed.get(good.transaction_id).transaction, good);
    for (const failedID of [id, 'absent']) {
        assert.deepEqual(failed.get(failedID).error, {cause: 'peer_error', transaction_id_fail: failedID});
    }
});

test('genesis permits empty lists and older transaction versions omit output attributes', {timeout: 30000}, async t => {
    const {main, update} = await openLedger(t);
    const id = genesis.genesis_transaction;
    await update('INSERT INTO `transaction` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash) VALUES (?, \'s\', 1, \'n\', \'h\')', id);
    const expected = await main.getTransactionObject(id, {readOnly: true});
    const result = await main.getTransactionObjectsForValidation([id]);
    assert.deepEqual(result.get(id), {stored: expected});
    assert.ok(!('transaction_output_attribute' in expected));
});

test('validation reads deduplicate and bound parameters and propagate query failures', {timeout: 30000}, async t => {
    const {main, store} = await setup(t);
    const {transaction_id: id} = await store();
    const query = t.mock.method(main, '_allRows');
    assert.deepEqual(await main.getTransactionObjectsForValidation([]), new Map());
    assert.equal(query.mock.callCount(), 0);
    const ids = Array.from({length: config.TRANSACTION_INPUT_MAX}, (_, i) => 'missing-' + i);
    const results = await main.getTransactionObjectsForValidation([...ids, ...ids, id]);
    assert.equal(results.size, 1);
    const headers = query.mock.calls.filter(call => call.arguments[0].includes('FROM `transaction`'));
    assert.deepEqual(headers.map(call => isMysql ? call.arguments[1] : JSON.parse(call.arguments[1][1])), [ids, [id]]);
    query.mock.mockImplementationOnce(async () => [{transaction_id: 'wrong'}]);
    await assert.rejects(main.getTransactionObjectsForValidation([id]), /Unrequested/);
    const error = new Error('query unavailable');
    query.mock.mockImplementationOnce(async () => { throw error; });
    await assert.rejects(main.getTransactionObjectsForValidation([id]), error);
});
