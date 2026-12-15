import {test} from 'node:test';
import assert from 'node:assert/strict';
import config from '../core/config/config';
import genesisConfig from '../core/genesis/genesis-config';
import walletUtils from '../core/wallet/wallet-utils';
import database from '../database/database';
import {execEngine, isMysql} from './database';
import {openLedger} from './transaction-ledger';
import {buildTransaction, escrowInput, newKey, walletAddress} from './helper';

async function setup(t) {
    const {main: repository, update} = await openLedger(t);
    const owner = newKey();
    const transaction = buildTransaction({
        inputList : [escrowInput(walletAddress(owner), 5000)],
        outputList: [{...walletAddress(newKey()), amount: 1000}],
        signerList: [owner]
    });
    const id = transaction.transaction_id;
    assert.ok(walletUtils.isValidTransactionHash(transaction));
    await repository.addTransactionFromObject({
        ...structuredClone(transaction),
        transaction_date: new Date(transaction.transaction_date * 1000).toISOString()
    }, true);
    t.after(() => repository.clearTransactionObjectCache(id));
    return {repository, id, transaction, update: sql => update(sql, id)};
}

test('read-only reconstruction bypasses caches and leaves inconsistent or missing rows alone', async t => {
    const {repository, id, update} = await setup(t);
    const fix = t.mock.method(repository, '_verifyTransactionDataConsistency');
    const recover = t.mock.method(repository, '_scheduleMissingSignatureRecovery');
    await update('UPDATE `transaction` SET status = 3 WHERE transaction_id = ?');
    assert.equal((await repository.getTransactionObject(id)).status, 1);
    const fresh = await repository.getTransactionObject(id, {readOnly: true});
    assert.equal(fresh.status, 3);
    assert.equal(fresh.transaction_output_list[0].status, 1);
    assert.equal(fix.mock.callCount(), 0);
    await update('DELETE FROM transaction_signature WHERE transaction_id = ?');
    const missing = t.mock.fn();
    assert.equal(await repository.getTransactionObjectFromDB(id, {readOnly: true, onMissingSignatures: missing}), null);
    assert.equal(missing.mock.callCount(), 1);
    assert.equal(recover.mock.callCount(), 0);
    assert.ok(await repository.getTransaction(id));
});

test('ordinary reads cannot spread invalid or double-spend flags to siblings or another shard', async t => {
    const {repository, id, transaction, update} = await setup(t);
    const apply = t.mock.method(database, 'applyShards');
    const write = t.mock.method(repository, 'updateTransactionOutput');
    await update('UPDATE `transaction` SET status = 3 WHERE transaction_id = ?');
    const fresh = await repository.getTransactionObjectFromDB(id);
    assert.ok(fresh.transaction_input_list.every(input => input.status === 1));
    assert.ok(fresh.transaction_output_list.every(output => output.status === 1));
    await update('UPDATE `transaction` SET status = 1 WHERE transaction_id = ?');
    await update('UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ? AND output_position = -1');
    const next = await repository.getTransactionObjectFromDB(id);
    assert.equal(next.transaction_output_list.filter(output => output.is_double_spend).length, 1);
    assert.equal(apply.mock.callCount(), 0);
    assert.equal(write.mock.callCount(), 0);
    assert.equal(await repository.deleteCorruptTransaction(id, transaction), false);
});

test('recovery waits for a concurrent writer and rechecks the signed copy under the same lock', {timeout: 30000}, async t => {
    const {repository, id, transaction, update} = await setup(t);
    await update('UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?');
    const release = isMysql ? await repository._lockStore(transaction) : await repository._lockTransactionForRecovery(id);
    const read = t.mock.method(repository, 'getTransactionObjectFromDB');
    const recovery = repository.deleteCorruptTransaction(id, transaction);
    try {
        await update('UPDATE transaction_output SET amount = amount - 1 WHERE transaction_id = ?');
        assert.equal(read.mock.callCount(), 0);
    }
    finally {
        release();
    }
    assert.equal(await recovery, false);
    assert.ok(await repository.getTransaction(id));
    assert.equal(await repository.deleteCorruptTransaction(genesisConfig.genesis_transaction, transaction), false);
});

test('a failed query or local normalization failure cannot authorize a deletion', async t => {
    const {repository, id, transaction} = await setup(t);
    const failed = t.mock.method(repository, 'getTransactionInputs', async () => { throw Error('failed query'); });
    await assert.rejects(repository.deleteCorruptTransaction(id, transaction), /failed query/);
    failed.mock.restore();
    repository.addressRepository.addressVersionList = [];
    assert.equal(await repository.deleteCorruptTransaction(id, transaction), false);
    assert.ok(await repository.getTransaction(id));
});

for (const [field, sql] of [
    ['signer data', "UPDATE transaction_signature SET signer_data = '{' WHERE transaction_id = ?"],
    ['address', "UPDATE transaction_output SET address = 'bad' WHERE transaction_id = ?"],
    ['version', "UPDATE `transaction` SET version = 'xxxx' WHERE transaction_id = ?"],
    ['output attribute', "UPDATE transaction_output_attribute SET `value` = '{' WHERE transaction_id = ?"]
]) {
    test(`recovery of malformed ${field} requires a verified replacement`, async t => {
        const {repository, id, transaction, update} = await setup(t);
        await update(sql);
        assert.equal(await repository.deleteCorruptTransaction(id), false);
        assert.equal(await repository.deleteCorruptTransaction(id, {...transaction, payload_hash: 'bad'}), false);
        assert.ok(await repository.getTransaction(id));
        assert.equal(await repository.deleteCorruptTransaction(id, transaction), true);
        assert.equal(await repository.hasTransaction(id), false);
        assert.deepEqual(await repository.getTransactionInputs(id), []);
    });
}

test('a missing parent is distinguished from a missing header during recovery', async t => {
    const {repository, id, transaction, update} = await setup(t);
    await update('DELETE FROM transaction_parent WHERE transaction_id_child = ?');
    const incomplete = t.mock.fn();
    assert.equal(await repository.getTransactionObject(id, {readOnly: true, onIncompleteTransaction: incomplete}), null);
    assert.equal(incomplete.mock.callCount(), 1);
    assert.equal(await repository.deleteCorruptTransaction(id, transaction), true);
    assert.equal(await repository.deleteCorruptTransaction(id, transaction), false);
});

test('a failed deletion rolls back all rows and allows a later repair', async t => {
    const {repository, id, transaction, update} = await setup(t);
    await update('UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?');
    await execEngine(repository.database,
        "CREATE TRIGGER reject_delete BEFORE DELETE ON transaction_signature BEGIN SELECT RAISE(ABORT, 'delete failed'); END",
        "CREATE TRIGGER reject_delete BEFORE DELETE ON transaction_signature FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'delete failed';");
    await assert.rejects(repository.deleteCorruptTransaction(id, transaction), /delete failed/);
    assert.equal((await repository.getTransactionInputs(id)).length, 1);
    assert.equal((await repository.getTransactionOutputs(id)).length, 2);
    await execEngine(repository.database, 'DROP TRIGGER reject_delete', 'DROP TRIGGER reject_delete;');
    assert.equal(await repository.deleteCorruptTransaction(id, transaction), true);
});

async function setupPruning(t, existingCopy = false) {
    const {main, openShard, update} = await openLedger(t);
    const shardID = 'P'.repeat(50);
    const shard = await openShard(shardID);
    const owner = newKey();
    const transactionDate = Date.UTC(2024, 0, 1) / 1000;
    const transaction = buildTransaction({
        inputList : [escrowInput(walletAddress(owner), 5000, transactionDate - 60)],
        outputList: [{...walletAddress(newKey()), amount: 1000}],
        signerList: [owner],
        transactionDate,
        shardID
    });
    const id = transaction.transaction_id;
    await main.addTransactionFromObject({
        ...structuredClone(transaction),
        transaction_date: new Date(transactionDate * 1000).toISOString()
    }, true);
    if (existingCopy) {
        await shard.addTransactionFromShardObject(await main.getTransactionObjectFromDB(id, {readOnly: true}), true);
    }
    t.after(() => [main, shard].forEach(repository => repository.clearTransactionObjectCache(id)));
    const readCopy = () => shard.getTransactionObjectFromDB(id, {readOnly: true});
    return {main, shard, transaction, id, update, readCopy};
}

for (const [field, sql] of [
    ['signed amount', 'UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?'],
    ['header status', 'UPDATE `transaction` SET status = 3 WHERE transaction_id = ?'],
    ['signer status', 'UPDATE transaction_signature SET status = 3 WHERE transaction_id = ?'],
    ['double-spend flag', 'UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?']
]) {
    test(`pruning cannot copy a damaged ${field} over another shard`, async t => {
        const {main, shard, id, update, readCopy} = await setupPruning(t, true);
        const before = await readCopy();
        const store = t.mock.method(shard, 'addTransactionFromShardObject');
        // Leave the original cached object in place.
        await update(sql, id);
        await main.pruneShardZero(new Set());
        assert.equal(store.mock.callCount(), 0);
        assert.deepEqual(await readCopy(), before);
        assert.ok(await main.getTransaction(id));
    });
}

test('pruning requires a fresh persisted copy before removing the source', async t => {
    const {main, shard, transaction, id, readCopy} = await setupPruning(t);
    const writer = t.mock.method(shard, 'addTransactionFromShardObject', async row => shard.updateTransactionObjectCache(row));
    await main.pruneShardZero(new Set());
    assert.ok(await main.getTransaction(id));
    assert.equal(await readCopy(), null);
    writer.mock.restore();
    await main.pruneShardZero(new Set());
    assert.equal(await main.getTransaction(id), undefined);
    assert.deepEqual(walletUtils.normalizeStoredTransaction(shard, await readCopy(), id), transaction);
});

test('pruning advances past a full batch of corrupt rows with the same timestamp', async t => {
    const {main, shard, transaction, id, update} = await setupPruning(t);
    const limit = config.TRANSACTION_PRUNE_COUNT;
    config.TRANSACTION_PRUNE_COUNT = 1;
    t.after(() => config.TRANSACTION_PRUNE_COUNT = limit);
    await update('UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?', id);
    const owner = newKey();
    const next = buildTransaction({
        inputList      : [escrowInput(walletAddress(owner), 5000, transaction.transaction_date - 60)],
        outputList     : [{...walletAddress(newKey()), amount: 1000}],
        signerList     : [owner],
        transactionDate: transaction.transaction_date,
        shardID        : transaction.shard_id
    });
    await main.addTransactionFromObject({
        ...structuredClone(next),
        transaction_date: new Date(next.transaction_date * 1000).toISOString()
    }, true);
    await main.pruneShardZero(new Set());
    assert.ok(await main.getTransaction(next.transaction_id));
    await main.pruneShardZero(new Set());
    assert.ok(await main.getTransaction(id));
    assert.equal(await main.getTransaction(next.transaction_id), undefined);
    assert.ok(await shard.getTransaction(next.transaction_id));
});

test('pruning leaves an existing destination alone, including after a failed read', async t => {
    const {main, shard, id, readCopy} = await setupPruning(t, true);
    const before = await readCopy();
    const writer = t.mock.method(shard, 'addTransactionFromShardObject');
    t.mock.method(shard, 'getTransactionInputs').mock.mockImplementationOnce(async () => { throw Error('failed read'); });
    await main.pruneShardZero(new Set());
    assert.ok(await main.getTransaction(id));
    await main.pruneShardZero(new Set());
    assert.equal(await main.getTransaction(id), undefined);
    assert.equal(writer.mock.callCount(), 0);
    assert.deepEqual(await readCopy(), before);
});

test('pruning does not propagate an inconsistent raw address to an empty shard', async t => {
    const {main, shard, transaction, id, update, readCopy} = await setupPruning(t);
    // The independently stored key identifier still gives the original signed hash.
    await update('UPDATE transaction_output SET address = SUBSTR(address, 1, LENGTH(address) - 1) WHERE transaction_id = ?', id);
    const source = await main.getTransactionObjectFromDB(id, {readOnly: true});
    assert.deepEqual(walletUtils.normalizeStoredTransaction(main, source, id), transaction);
    const writer = t.mock.method(shard, 'addTransactionFromShardObject');
    await main.pruneShardZero(new Set());
    assert.equal(writer.mock.callCount(), 0);
    assert.equal(await readCopy(), null);
    assert.ok(await main.getTransaction(id));
});
