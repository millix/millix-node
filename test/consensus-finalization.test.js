import {test} from 'node:test';
import assert from 'node:assert/strict';
import config from '../core/config/config';
import console from '../core/console';
import backlogMetrics, {BacklogMetrics} from '../core/backlog-metrics';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import wallet from '../core/wallet/wallet';
import walletSync from '../core/wallet/wallet-sync';
import {execEngine} from './database';
import {openLedger} from './transaction-ledger';
import {setup as setupLedger} from './consensus-fixture';
import {buildTransaction, escrowInput, newKey, now, walletAddress} from './helper';

async function setup(t) {
    // Each test advances its own clock. Events in a prior test's simulated
    // future must not reappear when this test advances to the same minute.
    const metrics = new BacklogMetrics();
    for (const method of ['received', 'reopened', 'finalized', 'snapshot']) {
        t.mock.method(backlogMetrics, method, metrics[method].bind(metrics));
    }
    const {main, openShard} = await openLedger(t);
    const owner = newKey();
    const address = walletAddress(owner);
    const previousKey = wallet.defaultKeyIdentifier;
    wallet.defaultKeyIdentifier = address.address_key_identifier;
    t.after(() => wallet.defaultKeyIdentifier = previousKey);
    const payment = buildTransaction({
        inputList: [escrowInput(address, 5000)], outputList: [{...address, amount: 2000}],
        signerList: [owner], transactionDate: now() - 60
    });
    const id = payment.transaction_id;
    await main.addTransactionFromObject({...structuredClone(payment), transaction_date: new Date(payment.transaction_date * 1000).toISOString()}, true);
    t.after(() => main.clearTransactionObjectCache(id));
    for (const [key, value] of Object.entries({
        CONSENSUS_ROUND_NODE_COUNT: 8, CONSENSUS_ROUND_VALIDATION_REQUIRED: 2, CONSENSUS_ROUND_VALIDATION_MAX: 3,
        CONSENSUS_ROUND_DOUBLE_SPEND_MAX: 2, CONSENSUS_ROUND_NOT_FOUND_MAX: 2
    })) {
        const previous = config[key];
        config[key] = value;
        t.after(() => config[key] = previous);
    }

    let ms = Date.now();
    t.mock.method(Date, 'now', () => ms);
    const log = t.mock.method(console, 'log', () => {});
    const errors = t.mock.method(console, 'error', () => {});
    const sync = t.mock.method(walletSync, 'syncTransactionSpendingOutputs', () => {});
    const notify = t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const start = () => consensus._consensusRoundState[id] = {
        transaction: payment, active: true, is_wallet_transaction: true,
        consensus_round_count: 0, consensus_round_validation_count: 0, consensus_round_invalid_count: 0,
        consensus_round_double_spend_count: 0, consensus_round_not_found_count: 0,
        consensus_round_response: [{}], consensus_round_node_discard: new Set(),
        timestamp: ms, requestPeerValidation: () => {}, resolve: t.mock.fn()
    };
    const vote = async (count = 16, offset = 0) => {
        for (let i = offset; i < offset + count; i++) {
            await consensus.processTransactionValidationResponse({transaction_id: id, valid: true}, {nodeID: 'validator-' + i});
        }
    };
    const successes = () => log.mock.calls.filter(call => call.arguments[2] === 'validated during consensus round number');
    return {main, openShard, id, payment, owner, consensus, start, vote, successes, errors, notify, sync, advance: delay => ms += delay};
}

test('a signed payment settles while a disputed parent is still waiting for votes', {timeout: 30000}, async t => {
    const {consensus, main, address, funding, input, payment, refresh} = await setupLedger(t, {extraPayments: 2});
    const parent = await payment();
    const child = await payment(parent);
    const independent = await refresh([input(funding, 1)]);
    const previousKey = wallet.defaultKeyIdentifier;
    wallet.defaultKeyIdentifier = address.address_key_identifier;
    t.after(() => {
        consensus.clearState();
        wallet.defaultKeyIdentifier = previousKey;
    });
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    t.mock.method(walletSync, 'syncTransactionSpendingOutputs', () => {});
    t.mock.method(consensus, '_scheduleValidation', () => {});
    // Let selection, verification and the stable write run. Supply the
    // replies locally once each round is ready to request peers.
    let collecting;
    t.mock.method(consensus, '_isNeedNodesInConsensusRound', round => {
        collecting(round);
        return false;
    });
    const start = async expected => {
        const ready = new Promise(resolve => collecting = resolve);
        const done = consensus.doValidateTransaction();
        const round = await Promise.race([ready, done]);
        assert.equal(round?.transaction.transaction_id, expected.transaction_id);
        return {round, done};
    };
    const first = await start(parent);
    for (let i = 0; i < 8; i++) {
        consensus.processTransactionValidationResponse({
            transaction_id: parent.transaction_id, valid: false, cause: 'transaction_double_spend'
        }, {nodeID: 'voter-' + i});
    }
    const second = await start(independent);
    assert.equal(second.round.selectedForSettledInputs, true);
    const required = config.CONSENSUS_ROUND_NODE_COUNT * config.CONSENSUS_ROUND_VALIDATION_REQUIRED;
    for (let i = 0; i < required; i++) {
        if (i === required - 1) {
            assert.equal((await main.getTransaction(independent.transaction_id)).is_stable, 0);
        }
        await consensus.processTransactionValidationResponse({transaction_id: independent.transaction_id, valid: true}, {nodeID: 'voter-' + i});
    }
    await second.done;
    await consensus._sampleBacklog();
    assert.equal(consensus.getBacklogStats().unstable, 2);
    assert.equal((await main.getTransaction(independent.transaction_id)).is_stable, 1);
    assert.equal((await main.getTransaction(child.transaction_id)).is_stable, 0);
    assert.equal((await main.getTransaction(parent.transaction_id)).is_stable, 0);
    assert.equal(consensus._roundStatus(first.round).votes, 8);
    consensus.clearState();
    await first.done;
});

test('a local success is published only after two valid rounds and verified storage', async t => {
    const {main, id, consensus, start, vote, successes, notify, sync, advance} = await setup(t);
    await consensus._sampleBacklog();
    assert.equal(consensus.getBacklogStats().eligible, 1);
    const round = start();
    const write = main._writeStable.bind(main);
    t.mock.method(main, '_writeStable', async (...args) => {
        await consensus.doConsensusTransactionValidationWatchDog();
        assert.equal(round.active, false);
        assert.equal(consensus.transactionValidationCount, 0);
        assert.equal(successes().length, 0);
        assert.deepEqual(consensus._getPendingTransactionExclusions(), [id]);
        assert.equal(notify.mock.callCount(), 0);
        return write(...args);
    });
    await vote(15);
    assert.equal((await main.getTransaction(id)).is_stable, 0);
    assert.equal(round.consensus_round_validation_count, 1);
    await vote(1, 15);
    assert.equal((await main.getTransaction(id)).is_stable, 1);
    assert.equal(consensus.transactionValidationCount, 1);
    assert.equal(successes().length, 1);
    assert.equal(notify.mock.calls[0].arguments[1], 'transaction_validation:valid');
    assert.equal(sync.mock.callCount(), 1);
    assert.equal(round.resolve.mock.callCount(), 1);
    advance(60000);
    await consensus._sampleBacklog();
    const stats = consensus.getBacklogStats();
    assert.equal(stats.unstable, 0);
    assert.equal(stats.eligible, 0);
    assert.equal(stats.net_reduction_per_minute, 1);
});

test('a partial shard failure is logged and retried without counting the first commit twice', async t => {
    const {main, openShard, id, consensus, start, vote, errors, successes, notify, sync, advance} = await setup(t);
    const other = await openShard('other');
    await other.addTransactionFromShardObject(await main.getTransactionObjectFromDB(id, {readOnly: true}), true);
    t.after(() => other.clearTransactionObjectCache(id));
    await execEngine(other.database,
        "CREATE TRIGGER reject_stable BEFORE UPDATE ON transaction_output BEGIN SELECT RAISE(ABORT, 'write rejected'); END;",
        "CREATE TRIGGER reject_stable BEFORE UPDATE ON transaction_output FOR EACH ROW SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'write rejected';");
    const before = backlogMetrics.snapshot().valid;
    const round = start();
    await vote();
    assert.equal((await main.getTransaction(id)).is_stable, 1);
    assert.equal((await other.getTransaction(id)).is_stable, 0);
    assert.equal(backlogMetrics.snapshot().valid, before + 1);
    assert.equal(consensus.transactionValidationCount, 0);
    assert.equal(notify.mock.callCount() + sync.mock.callCount() + successes().length, 0);
    assert.ok(errors.mock.calls.some(({arguments: args}) => args[1] === id && args[2] === 'other' && /write rejected/.test(args[3].message)));
    assert.equal(round.resolve.mock.callCount(), 1);
    delete consensus._consensusRoundState[id];
    assert.equal(consensus.getRetryTransactionList()[id], Date.now() + 60000);
    await consensus._sampleBacklog();
    assert.equal(consensus.getBacklogStats().unstable, 1);
    assert.equal(consensus.getBacklogStats().eligible, 0);
    await execEngine(other.database, 'DROP TRIGGER reject_stable', 'DROP TRIGGER reject_stable');
    advance(60000);
    await consensus._sampleBacklog();
    assert.equal(consensus.getBacklogStats().eligible, 1);
    assert.ok(consensus.getRejectedTransactionList().has(id), 'reporting does not modify the selection state');
    const [selected] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(selected.transaction_id, id);
    start();
    await vote();
    assert.equal((await other.getTransaction(id)).is_stable, 1);
    assert.equal(consensus.transactionValidationCount, 1);
    assert.equal(successes().length, 1);
    assert.equal(notify.mock.callCount(), 1);
    assert.equal(consensus.getRetryTransactionList()[id], undefined);
    assert.equal(backlogMetrics.snapshot().valid, 1);
});

for (const stage of ['absent', 'lookup', 'incomplete', 'unconfirmed']) {
    test(`no validation success for a copy that is ${stage}`, async t => {
        const {main, id, consensus, start, vote, errors, successes, notify} = await setup(t);
        const read = main._readStableFlags.bind(main);
        let calls = 0;
        t.mock.method(main, '_readStableFlags', async id => {
            calls++;
            if (stage === 'absent') return [];
            if (stage === 'lookup' || (stage === 'unconfirmed' && calls > 1)) throw new Error('read failed');
            const flags = await read(id);
            return stage === 'incomplete' ? flags.slice(1) : flags;
        });
        const round = start();
        await vote();
        assert.equal(round.resolve.mock.callCount(), 1);
        assert.equal(consensus.transactionValidationCount, 0);
        assert.equal(successes().length + notify.mock.callCount(), 0);
        assert.ok(errors.mock.calls.some(({arguments: args}) => args[0].includes('failed to persist valid transaction') && args[1] === id));
        assert.equal(consensus.getRetryTransactionList()[id], Date.now() + 60000);
    });
}

test('a wallet notification failure does not put a committed payment back in consensus', async t => {
    const {id, consensus, start, vote, errors, notify} = await setup(t);
    notify.mock.mockImplementation(() => { throw new Error('offline'); });
    start();
    await vote();
    assert.equal(consensus.transactionValidationCount, 1);
    assert.equal(consensus.getRetryTransactionList()[id], undefined);
    assert.ok(errors.mock.calls.some(({arguments: args}) => args[0].includes('cleanup failed after persistence')));
});

test('a failed sample preserves the previous total and the next rate uses the whole elapsed interval', async t => {
    const {main, id, consensus, advance} = await setup(t);
    await consensus._sampleBacklog();
    const first = consensus.getBacklogStats();
    assert.equal(first.unstable, 1);
    assert.equal(first.net_reduction_per_minute, null);
    await main.invalidateTransaction(id);
    t.mock.method(main, '_allRows').mock.mockImplementationOnce(async () => { throw new Error('read failed'); });
    advance(60000);
    await consensus._sampleBacklog();
    assert.equal(consensus.getBacklogStats().sampled_at_ms, first.sampled_at_ms);
    assert.equal(consensus.getBacklogStats().unstable, 1);
    advance(60000);
    await consensus._sampleBacklog();
    assert.equal(consensus.getBacklogStats().net_reduction_per_minute, 0.5);
});

test('one double spend and one reopened child explain a flat backlog', async t => {
    const {main, id, payment, owner, consensus, advance, errors} = await setup(t);
    const address = walletAddress(owner);
    const child = buildTransaction({
        inputList: [{...escrowInput(address, 2000, payment.transaction_date), output_transaction_id: id}],
        outputList: [{...address, amount: 1000}], signerList: [owner], transactionDate: now() - 45
    });
    const childID = child.transaction_id;
    await main.addTransactionFromObject({...child, transaction_date: new Date(child.transaction_date * 1000).toISOString()}, true);
    t.after(() => main.clearTransactionObjectCache(childID));
    await main.setTransactionAsStable(childID);
    await main.setOutputAsStable(childID);
    await consensus._sampleBacklog();
    assert.equal(consensus.getBacklogStats().unstable, 1);
    advance(60000);
    await consensus._finalizeDoubleSpend(id, payment, payment.transaction_input_list);
    await consensus._sampleBacklog();
    assert.equal(errors.mock.callCount(), 0);
    assert.equal((await main.getTransaction(id)).is_stable, 1);
    assert.equal((await main.getTransaction(childID)).is_stable, 0);
    const stats = consensus.getBacklogStats();
    assert.equal(stats.unstable, 1);
    assert.equal(stats.eligible, 1);
    assert.equal(stats.net_reduction_per_minute, 0);
    assert.equal(stats.last_minute.double_spend, 1);
    assert.equal(stats.last_minute.reopened, 1);
    assert.equal(stats.last_minute.net_reduction, 0);
});
