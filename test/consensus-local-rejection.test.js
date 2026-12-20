import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './consensus-fixture';
import {spendRules} from './helper';
import config from '../core/config/config';
import wallet from '../core/wallet/wallet';
import console from '../core/console';

async function ledger(t) {
    spendRules(t);
    const fixture = await setup(t, {extraPayments: 6});
    const {consensus, main} = fixture;
    t.after(() => consensus.clearState());
    const changes = [];
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', ([transaction], reason) => changes.push([transaction.transaction_id, reason]));
    // Stop at the first peer selection, without needing any network.
    const voted = [];
    t.mock.method(consensus, '_isNeedNodesInConsensusRound', round => {
        voted.push(round.transaction.transaction_id);
        round.resolve();
        return false;
    });
    const start = async ({transaction_id: id}) => {
        const round = consensus._consensusRoundState[id] = {active: true};
        await consensus._startConsensusRound(id);
        delete consensus._consensusRoundState[id];
        return round;
    };
    const stable = async ({transaction_id: id}) => {
        await main.setTransactionAsStable(id);
        await main.setOutputAsStable(id);
        main.clearTransactionObjectCache(id);
    };
    return {...fixture, changes, voted, start, stable};
}

async function assertDoubleSpend(repository, {transaction_id: id}, direct) {
    assert.equal((await repository.getTransaction(id)).is_stable, 1);
    const outputs = await repository.getTransactionOutputs(id);
    assert.ok(outputs.length && outputs.every(o => o.is_double_spend === 1 && o.is_stable === 1 && o.is_spent === 1));
    const inputs = await repository.getTransactionInputs(id);
    assert.equal(inputs.filter(i => i.is_double_spend).length, direct ? 1 : 0);
}

test('a proven overspend immediately invalidates both branches and their shared child once', async t => {
    const {main, consensus, funding, store, input, payment, refresh, stable, start, voted, changes} = await ledger(t);
    const source = input(funding);
    const bad = await store([source], [5000, source.amount - 5000]);
    const left = await payment(bad);
    const right = await refresh([input(bad, 1)]);
    const shared = await refresh([input(left), input(right)]);
    const unrelated = await refresh([input(funding, 1)]);
    await stable(left);
    await stable(shared);
    await start(bad);
    assert.deepEqual(voted, []);
    assert.equal(changes.length, 4);
    for (const {transaction_id: id} of [bad, left, right, shared]) {
        assert.equal((await main.getTransaction(id)).status, 3);
        assert.ok((await main.getTransactionInputs(id)).every(i => i.status === 3));
        assert.ok((await main.getTransactionOutputs(id)).every(o => o.status === 3 && !o.is_double_spend));
        assert.deepEqual(changes.filter(([key]) => key === id), [[id, 'transaction_validation:invalid']]);
        assert.equal(consensus._consensusRejections.has(id), false);
    }
    assert.equal((await main.getTransaction(unrelated.transaction_id)).is_stable, 0);
});

test('a verified stable winner rejects the losing chain and stops live and paused child rounds', async t => {
    const {main, consensus, funding, input, refresh, payment, stable, start, voted, changes, request} = await ledger(t);
    const winner = await payment();
    const loser = await refresh([input(funding)]);
    const child = await payment(loser);
    const grandchild = await payment(child);
    await consensus._persistValid(winner.transaction_id, winner);
    await stable(grandchild);
    const active = consensus._consensusRoundState[child.transaction_id] = {
        active: true, requestPeerValidation: t.mock.fn(), resolve: t.mock.fn(),
        consensus_round_response: [{}], consensus_round_count: 0
    };
    const paused = consensus._consensusRoundState[grandchild.transaction_id] = {paused: true, active: false, resolve: t.mock.fn()};
    await start(loser);
    assert.deepEqual(voted, []);
    assert.equal(active.active, false);
    assert.equal(paused.paused, undefined);
    assert.equal(active.resolve.mock.callCount(), 1);
    assert.equal(paused.resolve.mock.callCount(), 1);
    consensus.processTransactionValidationResponse({transaction_id: child.transaction_id, valid: true}, {nodeID: 'late'});
    assert.deepEqual(active.consensus_round_response, [{}]);
    assert.equal(changes.length, 3);
    for (const transaction of [loser, child, grandchild]) {
        await assertDoubleSpend(main, transaction, transaction === loser);
        assert.equal(consensus._consensusRejections.has(transaction.transaction_id), false);
    }
    assert.ok((await main.getTransactionOutputs(winner.transaction_id)).every(o => !o.is_double_spend));
    assert.equal((await main.getTransactionOutputs(funding.transaction_id)).find(o => o.output_position === 0).is_spent, 1);
    const reply = await request(loser);
    assert.equal(reply.cause, 'transaction_double_spend');
    assert.equal(reply.winner, undefined);
});

test('a pending winner, even on an ancestor, and a valid payment still go to peers', async t => {
    const {main, funding, input, payment, refresh, start, voted, changes} = await ledger(t);
    const winner = await payment();
    const loser = await refresh([input(funding)]);
    const child = await payment(loser);
    for (const transaction of [winner, loser, child]) {
        await start(transaction);
        assert.equal((await main.getTransaction(transaction.transaction_id)).is_stable, 0);
    }
    assert.deepEqual(voted, [winner, loser, child].map(tx => tx.transaction_id));
    assert.deepEqual(changes, []);
});

test('a child can reveal the original double spend before the parent reaches the queue', async t => {
    const {main, funding, input, store, payment, refresh, stable, start, voted, changes} = await ledger(t);
    const winner = await payment();
    await stable(winner);
    const loser = await store([input(funding)], [4000, 4000]);
    const child = await payment(loser);
    const sibling = await refresh([input(loser, 1)]);
    await start(child);
    assert.deepEqual(voted, []);
    assert.equal(changes.length, 3);
    for (const tx of [child, loser, sibling]) {
        await assertDoubleSpend(main, tx, tx === loser);
    }
});

test('a stable competitor must prove its other inputs and amounts', async t => {
    const {funding, input, payment, refresh, stable, start, voted, changes} = await ledger(t);
    const overspend = await refresh([input(funding)], 1);
    await stable(overspend);
    const candidate = await payment();
    await start(candidate);
    assert.deepEqual(voted, [candidate.transaction_id]);
    assert.deepEqual(changes, []);
});

for (const existing of ['invalid', 'double_spend', undefined]) {
    test(`two failed sources preserve ${existing || 'the validator result'} and still reach the next payment`, async t => {
        const {main, consensus, funding, input, payment, refresh, stable, start, voted, changes, request} = await ledger(t);
        const winner = await payment();
        await stable(winner);
        const loser = await refresh([input(funding)]);
        const bad = await refresh([input(funding, 1)], 1);
        const inputs = [input(loser), input(bad)];
        if (existing === 'double_spend') {
            inputs.reverse();
        }
        const shared = await refresh(inputs);
        const child = await payment(shared);
        const id = shared.transaction_id;
        const first = await request(shared);
        const outcome = existing || (first.cause === 'transaction_double_spend' ? 'double_spend' : 'invalid');
        if (existing === 'invalid') {
            await main.invalidateTransaction(id);
        }
        else if (existing) {
            await main.updateTransactionAsDoubleSpend(id);
        }
        main.clearTransactionObjectCache(id);
        await start(existing === 'invalid' ? loser : bad);
        await start(existing === 'invalid' ? bad : loser);
        assert.deepEqual(voted, []);
        if (outcome === 'invalid') {
            assert.equal((await main.getTransaction(id)).status, 3);
        }
        else {
            await assertDoubleSpend(main, shared, false);
        }
        assert.equal(changes.filter(([key]) => key === id).length, existing ? 0 : 1);
        assert.equal(changes.filter(([key]) => key === child.transaction_id).length, 1);
        assert.equal(consensus._consensusRejections.size, 0);
    });
}

function captureRetry(t, consensus) {
    let retry;
    const timer = global.setTimeout;
    t.mock.method(global, 'setTimeout', (callback, delay, ...args) => {
        if (delay === 60000) {
            retry = callback;
            return {unref() {}};
        }
        return timer(callback, delay, ...args);
    });
    t.mock.method(console, 'error', () => {});
    return async () => {
        assert.ok(retry);
        retry();
        await consensus._committing;
        assert.equal(consensus._localRetries.size, 0);
    };
}

test('a failed copy is retried before notifying or propagating to children', async t => {
    const {main, openShard, consensus, funding, input, payment, refresh, stable, start, voted, changes} = await ledger(t);
    const winner = await payment();
    await stable(winner);
    const loser = await refresh([input(funding)]);
    const child = await payment(loser);
    const id = loser.transaction_id;
    const other = await openShard('other');
    await other.addTransactionFromShardObject(await main.getTransactionObjectFromDB(id, {readOnly: true}), true);
    const write = t.mock.method(other, 'updateTransactionAsDoubleSpend');
    write.mock.mockImplementationOnce(async () => { throw Error('unavailable shard'); });
    const retry = captureRetry(t, consensus);
    await start(loser);
    assert.deepEqual(voted, []);
    assert.deepEqual(changes, []);
    assert.ok(consensus._getPendingTransactionExclusions().includes(id));
    assert.equal((await main.getTransaction(child.transaction_id)).is_stable, 0);
    await retry();
    await assertDoubleSpend(main, loser, true);
    await assertDoubleSpend(other, loser, true);
    await assertDoubleSpend(main, child, false);
    assert.equal(changes.length, 2);
});

test('a failed child lookup retries the stable branch without notifying twice for the parent', async t => {
    const {main, consensus, funding, input, payment, refresh, stable, start, changes} = await ledger(t);
    const bad = await refresh([input(funding)], 1);
    const child = await payment(bad);
    await stable(child);
    const retry = captureRetry(t, consensus);
    t.mock.method(main, 'listTransactionInput').mock.mockImplementationOnce(async () => { throw Error('unavailable index'); });
    await start(bad);
    assert.deepEqual(changes, [[bad.transaction_id, 'transaction_validation:invalid']]);
    await retry();
    assert.equal((await main.getTransaction(child.transaction_id)).status, 3);
    assert.deepEqual(changes.map(([id]) => id), [bad.transaction_id, child.transaction_id]);
});

for (const state of ['pending', 'unavailable']) {
    test(`a winner that becomes ${state} before the local decision cannot bypass voting`, async t => {
        const {main, consensus, funding, input, payment, refresh, stable, start, changes, voted} = await ledger(t);
        const winner = await payment();
        await stable(winner);
        const loser = await refresh([input(funding)]);
        const standing = consensus._readSpendStanding.bind(consensus);
        t.mock.method(consensus, '_readSpendStanding', async ids => {
            if (ids.length === 1 && ids[0] === winner.transaction_id) {
                if (state === 'unavailable') {
                    throw Error('winner lookup failed');
                }
                await main.resetTransaction(winner.transaction_id);
            }
            return standing(ids);
        });
        await start(loser);
        assert.deepEqual(voted, [loser.transaction_id]);
        assert.deepEqual(changes, []);
        assert.equal((await main.getTransaction(loser.transaction_id)).is_stable, 0);
    });
}

test('an old local walk cannot cancel or write for a replacement round', async t => {
    const {main, consensus, funding, input, refresh, changes, voted} = await ledger(t);
    const bad = await refresh([input(funding)], 1);
    const id = bad.transaction_id;
    const replacement = {active: true, resolve: t.mock.fn()};
    consensus._consensusRoundState[id] = {active: true};
    const check = consensus._validateSpendInputs.bind(consensus);
    t.mock.method(consensus, '_validateSpendInputs', (...args) => {
        consensus._consensusRoundState[id] = replacement;
        return check(...args);
    });
    await consensus._startConsensusRound(id);
    assert.equal((await main.getTransaction(id)).is_stable, 0);
    assert.equal(replacement.active, true);
    assert.equal(replacement.resolve.mock.callCount(), 0);
    assert.deepEqual(changes, []);
    assert.deepEqual(voted, []);
});

test('a valid vote queued during a local write cannot stabilize the losing chain', async t => {
    const {main, consensus, funding, input, payment, refresh, stable, start, changes} = await ledger(t);
    const winner = await payment();
    await stable(winner);
    const loser = await refresh([input(funding)]);
    const child = await payment(loser);
    const id = child.transaction_id;
    const replies = {};
    for (let index = 1; index < config.CONSENSUS_ROUND_NODE_COUNT; index++) {
        replies['peer-' + index] = {response: {transaction_id: id, valid: true}};
    }
    const round = consensus._consensusRoundState[id] = {
        transaction: child, active: true, requestPeerValidation: t.mock.fn(), resolve: t.mock.fn(),
        consensus_round_count: 0, consensus_round_response: [replies],
        consensus_round_validation_count: config.CONSENSUS_ROUND_VALIDATION_REQUIRED - 1
    };
    const write = main.updateTransactionAsDoubleSpend.bind(main);
    let finalization;
    t.mock.method(main, 'updateTransactionAsDoubleSpend', (target, ...args) => {
        if (target === loser.transaction_id) {
            finalization = consensus.processTransactionValidationResponse({transaction_id: id, valid: true}, {nodeID: 'last'});
        }
        return write(target, ...args);
    });
    const accepted = t.mock.method(consensus, '_persistValid');
    await start(loser);
    assert.ok(finalization);
    await finalization;
    assert.equal(accepted.mock.callCount(), 0);
    assert.equal(round.resolve.mock.callCount(), 1);
    await assertDoubleSpend(main, loser, true);
    await assertDoubleSpend(main, child, false);
    assert.deepEqual(changes.map(([key]) => key), [loser.transaction_id, id]);
});
