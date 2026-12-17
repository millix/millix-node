import {test} from 'node:test';
import assert from 'node:assert/strict';
import backlogMetrics, {BacklogMetrics} from '../core/backlog-metrics';
import {execEngine} from './database';
import {openLedger} from './transaction-ledger';
import {buildTransaction, escrowInput, newKey, walletAddress} from './helper';

test('the rolling minute counts committed headers and drops expired events even when idle', t => {
    let ms = 100000;
    t.mock.method(Date, 'now', () => ms);
    const metrics = new BacklogMetrics();
    const empty = metrics.snapshot();
    metrics.received(3);
    metrics.reopened();
    assert.equal(metrics.snapshot().net_reduction, -4);
    ms += 59000;
    metrics.finalized('valid');
    metrics.finalized('parent', 2);
    metrics.finalized('double_spend');
    metrics.finalized('invalid');
    metrics.finalized('valid', 0);
    assert.deepEqual(metrics.snapshot(), {
        received: 3, reopened: 1, finalized: 5, valid: 1, parent: 2, double_spend: 1, invalid: 1, net_reduction: 1
    });
    ms += 1000;
    assert.equal(metrics.snapshot().net_reduction, 5);
    metrics.received(2);
    assert.equal(metrics.snapshot().net_reduction, 3);
    ms += 60000;
    assert.deepEqual(metrics.snapshot(), empty);
});

function payment() {
    const owner = newKey();
    const transaction = buildTransaction({
        inputList : [escrowInput(walletAddress(owner), 5000)],
        outputList: [{...walletAddress(newKey()), amount: 1000}],
        signerList: [owner]
    });
    transaction.transaction_date = new Date(transaction.transaction_date * 1000).toISOString();
    return transaction;
}

test('duplicate stores and repeated resets contribute only real changes to the backlog', async t => {
    const {main, update} = await openLedger(t);
    const transaction = payment();
    const id = transaction.transaction_id;
    t.after(() => main.clearTransactionObjectCache(id));
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const before = backlogMetrics.snapshot();
    await main.addTransactionFromObject(structuredClone(transaction), true);
    await main.addTransactionFromObject(structuredClone(transaction), true);
    assert.equal(backlogMetrics.snapshot().received, before.received + 1);
    await main.resetTransaction('missing');
    await update('UPDATE `transaction` SET status = 2 WHERE transaction_id = ?', id);
    await main.resetTransaction(id);
    assert.equal((await main.getTransaction(id)).status, 1);
    assert.equal(backlogMetrics.snapshot().reopened, before.reopened);
    await update('UPDATE `transaction` SET is_stable = 1, stable_date = 1 WHERE transaction_id = ?', id);
    await main.resetTransaction(id);
    await main.resetTransaction(id);
    assert.equal((await main.getTransaction(id)).is_stable, 0);
    assert.equal(backlogMetrics.snapshot().reopened, before.reopened + 1);
});

test('only transitions out of the backlog contribute to finalizations, including double spends and invalidations', async t => {
    const {main} = await openLedger(t);
    const transaction = payment();
    const id = transaction.transaction_id;
    t.after(() => main.clearTransactionObjectCache(id));
    const ms = Date.now();
    t.mock.method(Date, 'now', () => ms);
    const before = backlogMetrics.snapshot();
    await main.addTransactionFromObject(transaction, true);
    await main.updateTransactionAsDoubleSpend(id);
    await main.updateTransactionAsDoubleSpend(id);
    await main.updateTransactionAsDoubleSpend('missing');
    await main.resetTransaction(id);
    await main.invalidateTransaction(id);
    await main.invalidateTransaction(id);
    await main.invalidateTransaction('missing');
    const after = backlogMetrics.snapshot();
    assert.equal(after.received, before.received + 1);
    assert.equal(after.reopened, before.reopened + 1);
    assert.equal(after.double_spend, before.double_spend + 1);
    assert.equal(after.invalid, before.invalid + 1);
    assert.equal(after.finalized, before.finalized + 2);
    assert.equal(after.net_reduction, before.net_reduction);
});

test('a failed store or rolled-back reset does not appear in the rolling counts', async t => {
    const {main, update} = await openLedger(t);
    const transaction = payment();
    const id = transaction.transaction_id;
    t.after(() => main.clearTransactionObjectCache(id));
    await main.addTransactionFromObject(transaction, true);
    await update('UPDATE `transaction` SET is_stable = 1, stable_date = 1 WHERE transaction_id = ?', id);
    const now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const before = backlogMetrics.snapshot();
    await execEngine(main.database,
        "CREATE TRIGGER stop_reset BEFORE UPDATE ON transaction_output BEGIN SELECT RAISE(ABORT, 'reset failed'); END;",
        "CREATE TRIGGER stop_reset BEFORE UPDATE ON transaction_output FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'reset failed';");
    await main.resetTransaction(id);
    assert.equal((await main.getTransaction(id)).is_stable, 1);
    await execEngine(main.database,
        "CREATE TRIGGER stop_store BEFORE INSERT ON transaction_signature BEGIN SELECT RAISE(ABORT, 'store failed'); END;",
        "CREATE TRIGGER stop_store BEFORE INSERT ON transaction_signature FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'store failed';");
    const failed = payment();
    await assert.rejects(main.addTransactionFromObject(failed, true), /store failed/);
    assert.equal(await main.hasTransaction(failed.transaction_id), false);
    assert.deepEqual(backlogMetrics.snapshot(), before);
});
