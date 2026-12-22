import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup, setupTracked} from './consensus-fixture';
import config from '../core/config/config';
import walletSync from '../core/wallet/wallet-sync';

test('batched spend status includes every output and distinguishes missing and empty records', async t => {
    const {consensus, main, funding, payment, update} = await setup(t);
    const id = funding.transaction_id;
    const empty = (await payment()).transaction_id;
    const missing = funding.transaction_input_list[0].output_transaction_id;
    await update('DELETE FROM transaction_output WHERE transaction_id = ?', empty);
    await main.setTransactionAsStable(empty);
    const standing = await consensus._readSpendStanding([id, missing, empty, id]);
    assert.deepEqual(standing.get(missing), {final: false, rejected: false, date: null, firstSeen: null});
    assert.equal(standing.get(empty).final, false);
    assert.equal(standing.get(empty).rejected, false);
    assert.deepEqual(standing.get(id), {
        final: true, rejected: false, date: funding.transaction_date, firstSeen: (await main.getTransaction(id)).create_date
    });
    await update('UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ? AND output_position = 1', id);
    const result = (await consensus._readSpendStanding([id])).get(id);
    assert.equal(result.final, false);
    assert.equal(result.rejected, true);
});

test('spend status retains evidence from both copies and fails if a shard cannot be read', async t => {
    const {consensus, main, funding, openShard, update} = await setup(t);
    const id = funding.transaction_id;
    const other = await openShard('other');
    await other.addTransactionFromShardObject(await main.getTransactionObjectFromDB(id, {readOnly: true}), true);
    t.after(() => other.clearTransactionObjectCache(id));
    await other.setTransactionAsStable(id);
    await other.setOutputAsStable(id);
    await update('UPDATE `transaction` SET status = 3, create_date = create_date - 60 WHERE transaction_id = ?', id);
    assert.deepEqual((await consensus._readSpendStanding([id])).get(id), {
        final: true, rejected: true, date: funding.transaction_date, firstSeen: (await main.getTransaction(id)).create_date
    });
    t.mock.method(other, 'listSpendStanding', async () => { throw Error('failed local read'); });
    await assert.rejects(consensus._readSpendStanding([id]), /failed local read/);
});

test('a write during a partial ranking read invalidates earlier hits in the same walk', async t => {
    const {consensus, funding, payment, main, update} = await setupTracked(t);
    const id = funding.transaction_id;
    const other = (await payment()).transaction_id;
    const context = {};
    const read = main.listSpendStanding.bind(main);
    const calls = [];
    t.mock.method(main, 'listSpendStanding', async ids => {
        calls.push(ids);
        const rows = await read(ids);
        if (calls.length === 2) {
            await update('UPDATE `transaction` SET status = 3 WHERE transaction_id = ?', id);
        }
        return rows;
    });
    assert.ok((await consensus._rankingStanding([id], context)).get(id).final);
    assert.ok((await consensus._rankingStanding([id], context)).get(id).final);
    const refreshed = await consensus._rankingStanding([id, other], context);
    assert.equal(refreshed.get(id).final, false);
    assert.equal(refreshed.get(id).rejected, true);
    assert.deepEqual(calls, [[id], [other], [id, other]]);
    assert.equal((await consensus._rankingStanding([id], context)).get(id).final, false);
    assert.equal(calls.length, 4);
});

test('a repository without write revisions never reuses a ranking read', async t => {
    const {consensus, funding, main} = await setup(t);
    const ids = [funding.transaction_id];
    const context = {};
    t.mock.method(consensus, '_captureValidationRevisions', () => () => false);
    const read = t.mock.method(main, 'listSpendStanding');
    await consensus._rankingStanding(ids, context);
    await consensus._rankingStanding(ids, context);
    assert.equal(read.mock.callCount(), 2);
});

for (const deep of [false, true]) {
    test(`only a local wallet walk queues a missing source and leaves the vote unchanged (depth limited=${deep})`, async t => {
        const {consensus, main, funding, payment, request} = await setup(t, {extraPayments: 2});
        t.after(() => consensus.clearState());
        const child = await payment(await payment());
        const id = child.transaction_id;
        const missing = funding.transaction_input_list[0].output_transaction_id;
        await main.resetTransaction(funding.transaction_id);
        main.clearTransactionObjectCache(funding.transaction_id);
        const limit = config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX;
        if (deep) {
            t.after(() => config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = limit);
            config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = 1;
        }
        const queue = t.mock.method(walletSync, 'add', () => {});
        const before = await request(child);
        if (deep) {
            assert.equal(before.cause, 'transaction_validation_max_depth');
        }
        assert.equal(before.valid, false);
        assert.equal(queue.mock.callCount(), 0);
        t.mock.method(consensus, '_isNeedNodesInConsensusRound', round => {
            round.resolve();
            return false;
        });
        for (let attempt = 0; attempt < 2; attempt++) {
            const round = consensus._consensusRoundState[id] = {active: true, is_wallet_transaction: true};
            await consensus._startConsensusRound(id);
            await consensus._fundingSync.running;
            assert.ok(round.fundingBlocked);
            delete consensus._consensusRoundState[id];
        }
        assert.deepEqual(queue.mock.calls.map(call => call.arguments), [[missing, {priority: 1}]]);
        assert.equal((await main.getTransaction(id)).is_stable, 0);
        assert.equal((await request(child)).cause, before.cause);
    });
}

test('the sync search is single-flight and a reset discards late results', async t => {
    const {consensus} = await setup(t);
    let finish;
    const find = t.mock.method(consensus, '_findMissingFunding', () => new Promise(resolve => finish = resolve));
    const queue = t.mock.method(walletSync, 'add', () => {});
    consensus._recoverFunding('first', null, 'a');
    consensus._recoverFunding('second', null, 'b');
    assert.equal(find.mock.callCount(), 1);
    const pending = consensus._fundingSync.running;
    consensus.clearState();
    finish('missing');
    await pending;
    assert.equal(queue.mock.callCount(), 0);
});

test('a shared funding gap can be retried after its cooldown', async t => {
    const {consensus} = await setup(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const queue = t.mock.method(walletSync, 'add', () => {});
    consensus._recoverFunding('first', 'missing');
    now += 59999;
    consensus._recoverFunding('second', 'missing');
    assert.equal(queue.mock.callCount(), 1);
    now++;
    consensus._recoverFunding('second', 'missing');
    assert.equal(queue.mock.callCount(), 2);
});
