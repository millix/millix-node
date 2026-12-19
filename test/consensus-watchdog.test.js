import {test} from 'node:test';
import assert from 'node:assert/strict';
import config from '../core/config/config';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import wallet from '../core/wallet/wallet';
import walletSync from '../core/wallet/wallet-sync';
import database from '../database/database';
import network from '../net/network';

function setup(t) {
    const thresholds = {
        CONSENSUS_ROUND_NODE_COUNT         : 8,
        CONSENSUS_ROUND_VALIDATION_REQUIRED: 2,
        CONSENSUS_ROUND_VALIDATION_MAX     : 3,
        CONSENSUS_ROUND_NOT_FOUND_MAX      : 2,
        CONSENSUS_ROUND_DOUBLE_SPEND_MAX   : 2
    };
    for (const [key, value] of Object.entries(thresholds)) {
        const previous = config[key];
        config[key] = value;
        t.after(() => config[key] = previous);
    }

    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    let now = Date.now();
    const advance = ms => now += ms;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(console, 'log', () => {});
    t.mock.method(global, 'setTimeout', () => {});
    const stop = t.mock.method(network, 'stop', async () => {});
    t.mock.method(consensus, '_finalizeDoubleSpend', async () => {});
    t.mock.method(consensus, '_persistValid', async () => ['shard_zero']);
    t.mock.method(consensus, '_findFinalCompetitor', async () => null);
    t.mock.method(consensus, '_persistInvalidation', async () => {});
    t.mock.method(consensus, 'resetInputsSpentByTransaction', async () => {});
    t.mock.method(consensus, 'resetValidTransactionSpendingFromInvalidTransaction', async () => {});
    t.mock.method(database, 'applyShards', async () => []);
    t.mock.method(walletSync, 'syncTransactionSpendingOutputs', () => {});
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', () => {});

    const previous = now - 2 * config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX;
    consensus._lastTransactionValidatedTimestamp = previous;
    const start = id => consensus._consensusRoundState[id] = {
        transaction                       : {transaction_id: id, transaction_input_list: [], transaction_output_list: []},
        active                            : true,
        consensus_round_count             : 0,
        consensus_round_validation_count  : 0,
        consensus_round_invalid_count     : 0,
        consensus_round_double_spend_count: 0,
        consensus_round_not_found_count   : 0,
        consensus_round_response          : [{}],
        consensus_round_node_discard      : new Set(),
        requestPeerValidation             : () => {},
        resolve                           : t.mock.fn()
    };
    const vote = (id, index, cause) => consensus.processTransactionValidationResponse({
        transaction_id     : id,
        valid              : !cause,
        cause,
        transaction_id_fail: cause === 'transaction_not_found' ? 'input' : undefined
    }, {nodeID: 'peer-' + index});
    return {consensus, previous, stop, start, vote, advance};
}

for (const cause of [undefined, 'transaction_double_spend', 'transaction_invalid', 'transaction_not_found']) {
    test(`a ${cause || 'valid'} decision keeps the network running while another transaction waits for its last vote`, async t => {
        const {consensus, previous, stop, start, vote} = setup(t);
        const pending = start('pending');
        const decision = start('decision');
        for (let i = 0; i < 7; i++) {
            await vote('pending', i, 'transaction_double_spend');
        }
        for (let i = 0; i < 15; i++) {
            await vote('decision', i, cause);
        }
        assert.equal(consensus._lastTransactionValidatedTimestamp, previous);
        assert.equal(decision.active, true);
        await vote('decision', 15, cause);
        assert.equal(decision.resolve.mock.callCount(), 1);
        assert.equal(consensus.transactionValidationCount, cause ? 0 : 1);

        await consensus.doConsensusTransactionValidationWatchDog();
        assert.equal(stop.mock.callCount(), 0);
        assert.equal(pending.active, true);
        assert.equal(Object.keys(pending.consensus_round_response[0]).length, 7);

        consensus._validationWatchDogState.pending.timestamp = Date.now() - config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX;
        await consensus.doConsensusTransactionValidationWatchDog();
        assert.equal(pending.resolve.mock.callCount(), 1);
        assert.equal(stop.mock.callCount(), 0);
    });
}

test('abstentions and three split rounds leave the global restart deadline in force', async t => {
    const {consensus, stop, start, vote} = setup(t);
    const split = start('split');
    await vote('split', -1, 'peer_error');
    for (let i = 0; i < 24; i++) {
        await vote('split', i, i % 2 ? 'transaction_invalid' : undefined);
    }
    assert.equal(split.resolve.mock.callCount(), 1);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(stop.mock.callCount(), 1);
});

test('a late first round gives the next eight voters a fresh deadline even when a network restart is due', async t => {
    const {consensus, stop, start, vote, advance} = setup(t);
    const wait = config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX;
    const payment = start('payment');
    consensus._lastTransactionValidatedTimestamp = Date.now();
    await consensus.doConsensusTransactionValidationWatchDog();
    advance(60000 + wait - 1000);
    for (let i = 0; i < 8; i++) {
        await vote('payment', i);
    }
    advance(500);
    for (let i = 8; i < 15; i++) {
        await vote('payment', i);
    }
    advance(500);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(stop.mock.callCount(), 0);
    assert.equal(payment.active, true);
    assert.equal(payment.consensus_round_validation_count, 1);
    assert.equal(Object.keys(payment.consensus_round_response[1]).length, 7);
    advance(wait - 1001);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(stop.mock.callCount(), 0);
    await vote('payment', 15);
    assert.equal(payment.resolve.mock.callCount(), 1);
    assert.equal(consensus.transactionValidationCount, 1);
});

test('an unfinished round defers a global restart only for its own fixed budget', async t => {
    const {consensus, stop, start, vote, advance} = setup(t);
    start('split');
    for (let i = 0; i < 8; i++) {
        await vote('split', i, i % 2 ? 'transaction_invalid' : undefined);
    }
    advance(config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX - 1);
    await vote('split', 8);
    await vote('split', 9, 'peer_error');
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(stop.mock.callCount(), 0);
    advance(1);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(stop.mock.callCount(), 1);
});

test('a watchdog tick expires all stalled second rounds without repeating the startup grace', async t => {
    const {consensus, stop, start, vote, advance} = setup(t);
    consensus._lastTransactionValidatedTimestamp = undefined;
    const first = start('first');
    first.is_wallet_transaction = true;
    const second = start('second');
    for (let i = 0; i < 8; i++) {
        await vote('first', i);
        await vote('second', i, 'transaction_double_spend');
    }
    advance(config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(first.resolve.mock.callCount(), 1);
    assert.equal(second.resolve.mock.callCount(), 1);
    assert.deepEqual(consensus._validationWatchDogState, {});
    // Both attempts expired. Only the wallet payment gets a scheduled retry.
    const retryAt = Date.now() + 60000;
    assert.deepEqual(consensus.getRetryTransactionList(), {first: retryAt});
    assert.deepEqual(consensus.getRejectedTransactionList(), new Set(['first', 'second']));
    assert.equal(consensus._stalledTransactions.get('first'), retryAt + config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX);
    assert.equal(consensus._stalledTransactions.get('second'), Date.now() + config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX);
    assert.equal(stop.mock.callCount(), 0);
});
