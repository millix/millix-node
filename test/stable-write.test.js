import {test} from 'node:test';
import assert from 'node:assert/strict';
import console from '../core/console';
import {execEngine, isMysql} from './database';
import {openLedger} from './transaction-ledger';
import {buildTransaction, escrowInput, newKey, now, walletAddress} from './helper';

async function setup(t) {
    const {main, update} = await openLedger(t);
    const owner = newKey();
    const address = walletAddress(owner);
    const store = async (input, amount, date) => {
        const transaction = buildTransaction({
            inputList      : [input],
            outputList     : [{...address, amount}],
            signerList     : [owner],
            transactionDate: date
        });
        transaction.transaction_date = new Date(date * 1000).toISOString();
        await main.addTransactionFromObject(transaction, true);
        t.after(() => main.clearTransactionObjectCache(transaction.transaction_id));
        return transaction.transaction_id;
    };
    const parent = await store(escrowInput(address, 9000), 6000, now() - 10);
    const id = await store({...escrowInput(address, 6000, now() - 10), output_transaction_id: parent}, 3000, now() - 5);
    const write = () => main.updateTransactionAsStable(id, [0, -1]);
    return {main, update, parent, id, write};
}

test('a stable write counts the payment and its local funding transaction only once', async t => {
    const {main, parent, id, write} = await setup(t);
    assert.deepEqual(await write(), {stabilized: 1, parents: 1});
    for (const transactionID of [id, parent]) {
        assert.equal((await main.getTransaction(transactionID)).is_stable, 1);
        const outputs = await main.getTransactionOutputs(transactionID);
        assert.equal(outputs.length, 2);
        assert.ok(outputs.every(output => output.is_stable === 1 && output.is_double_spend === 0));
        assert.equal(outputs.find(output => output.output_position === 0).is_spent, transactionID === parent ? 1 : 0);
    }
    assert.deepEqual(await write(), {stabilized: 0, parents: 0});
    await main.resetTransaction(id);
    assert.deepEqual(await write(), {stabilized: 1, parents: 0});
});

test('missing copies are skipped but missing or mismatched signed outputs fail before the write', async t => {
    const {main, update, id, write} = await setup(t);
    assert.equal(await main.updateTransactionAsStable('absent', [0]), false);
    await assert.rejects(main.updateTransactionAsStable(id, [0, 1]), /incomplete outputs/);
    await update('DELETE FROM transaction_output WHERE transaction_id = ? AND output_position = -1', id);
    await assert.rejects(write(), /incomplete outputs/);
    await update('DELETE FROM transaction_output WHERE transaction_id = ?', id);
    await assert.rejects(write(), /incomplete outputs/);
    assert.equal((await main.getTransaction(id)).is_stable, 0);
});

test('a failed stable output write rolls back the payment and its parents', async t => {
    const {main, parent, id, write} = await setup(t);
    await execEngine(main.database,
        "CREATE TRIGGER stop_stable BEFORE UPDATE ON transaction_output BEGIN SELECT RAISE(ABORT, 'stable failed'); END;",
        "CREATE TRIGGER stop_stable BEFORE UPDATE ON transaction_output FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'stable failed';");
    await assert.rejects(write(), /stable failed/);
    for (const transactionID of [id, parent]) {
        assert.equal((await main.getTransaction(transactionID)).is_stable, 0);
        assert.ok((await main.getTransactionOutputs(transactionID)).every(output => output.is_stable === 0));
    }
});

test('a stale double-spend flag on an input prevents a partial stable commit', async t => {
    const {main, update, parent, id, write} = await setup(t);
    await update('UPDATE transaction_input SET is_double_spend = 1, double_spend_date = 1 WHERE transaction_id = ?', id);
    await execEngine(main.database,
        'CREATE TRIGGER keep_input BEFORE UPDATE ON transaction_input BEGIN SELECT RAISE(IGNORE); END;',
        'CREATE TRIGGER keep_input BEFORE UPDATE ON transaction_input FOR EACH ROW SET NEW.is_double_spend = OLD.is_double_spend;');
    await assert.rejects(write(), /expected 1 rows|incomplete transaction/);
    assert.equal((await main.getTransaction(id)).is_stable, 0);
    assert.equal((await main.getTransaction(parent)).is_stable, 0);
});

test('SQLite rolls back the entire write if even one signed output was skipped', {skip: isMysql}, async t => {
    const {main, parent, id, write} = await setup(t);
    await execEngine(main.database, 'CREATE TRIGGER skip_fee BEFORE UPDATE ON transaction_output WHEN OLD.output_position = -1 BEGIN SELECT RAISE(IGNORE); END;');
    await assert.rejects(write(), /expected 2 rows, updated 1/);
    assert.equal((await main.getTransaction(id)).is_stable, 0);
    assert.equal((await main.getTransaction(parent)).is_stable, 0);
    assert.ok((await main.getTransactionOutputs(id)).every(output => output.is_stable === 0));
});

for (const transient of [true, false]) {
    test('a ' + (transient ? 'transient' : 'persistent') + ' verification failure retries only the read', async t => {
        const {main, write} = await setup(t);
        const read = main._readStableFlags.bind(main);
        let attempts = 0;
        t.mock.method(main, '_readStableFlags', async id => {
            attempts++;
            if (attempts === 2 || (!transient && attempts > 2)) {
                throw new Error('read failed');
            }
            return read(id);
        });
        const commit = t.mock.method(main, '_writeStable');
        const log = t.mock.method(console, 'error', () => {});
        if (transient) {
            assert.deepEqual(await write(), {stabilized: 1, parents: 1});
        }
        else {
            await assert.rejects(write(), {written: true, stabilized: 1, parents: 1, message: /failed to verify/});
        }
        assert.equal(attempts, 3);
        assert.equal(commit.mock.callCount(), 1);
        assert.ok(log.mock.calls.some(call => call.arguments[0].includes('retrying stable write verification')));
    });
}

test('a successful SQL call with inconsistent output flags is not a verified stable write', async t => {
    const {main, update, id, write} = await setup(t);
    const commit = main._writeStable.bind(main);
    t.mock.method(main, '_writeStable', async (...args) => {
        const changes = await commit(...args);
        await update('UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ? AND output_position = 0', id);
        return changes;
    });
    await assert.rejects(write(), {written: true, message: /incomplete stable flags/});
});
