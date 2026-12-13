import {test} from 'node:test';
import assert from 'node:assert/strict';
import config from '../core/config/config';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';

const NOW = 1_800_000_000_000;

function consensusAt(t, clock) {
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    t.mock.method(Date, 'now', () => clock.now);
    t.mock.method(console, 'log', () => {});
    return consensus;
}

test('a payment set aside again and again waits twice as long each time, never more than the most', t => {
    const clock     = {now: NOW};
    const consensus = consensusAt(t, clock);
    const waits     = [];
    for (let i = 0; i < 12; i++) {
        consensus._setAside('payment', 60 * 1000);
        waits.push(consensus._transactionRetryValidation.payment - NOW);
    }
    assert.deepEqual(waits.slice(0, 5), [60, 120, 240, 480, 960].map(s => s * 1000));
    assert.equal(waits[11], config.CONSENSUS_VALIDATION_RETRY_WAIT_MAX);
    assert.ok(consensus.getRejectedTransactionList().has('payment'));
});

test('a payment set aside comes back once its time has passed; one set aside with no time stays aside', t => {
    const clock     = {now: NOW};
    const consensus = consensusAt(t, clock);
    consensus._setAside('payment', 60 * 1000);
    consensus.getRejectedTransactionList().add('invalidated');
    assert.deepEqual(consensus._getPendingTransactionExclusions().sort(), ['invalidated', 'payment']);
    clock.now = NOW + 59 * 1000;
    assert.ok(consensus._getPendingTransactionExclusions().includes('payment'));
    clock.now = NOW + 61 * 1000;
    assert.deepEqual(consensus._getPendingTransactionExclusions(), ['invalidated']);
    assert.equal(consensus.getRejectedTransactionList().has('payment'), false);
});

test('a validated payment starts its waits over', t => {
    const clock     = {now: NOW};
    const consensus = consensusAt(t, clock);
    consensus._setAside('payment', 60 * 1000);
    consensus._setAside('payment', 60 * 1000);
    delete consensus._transactionRetryAttempt.payment; // what the validated branch does
    consensus._setAside('payment', 60 * 1000);
    assert.equal(consensus._transactionRetryValidation.payment - NOW, 60 * 1000);
});

test('a peer that could not trace the payment deep enough is no vote: its answer is dropped and another peer asked, never an invalid round', async t => {
    const clock     = {now: NOW};
    const consensus = consensusAt(t, clock);
    const next      = t.mock.method(consensus, '_nextConsensusRound', () => {});
    const setAside  = t.mock.method(consensus, '_setAside');
    const round     = {
        transaction                       : {transaction_id: 'payment', transaction_input_list: [], transaction_output_list: []},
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
    consensus._consensusRoundState.payment = round;
    const peers    = config.CONSENSUS_ROUND_NODE_COUNT;
    const tooDeep  = Math.ceil(peers * 2 / 3);
    for (let index = 0; index < peers; index++) {
        await consensus.processTransactionValidationResponse(index < tooDeep
            ? {transaction_id: 'payment', valid: false, cause: 'transaction_validation_max_depth', transaction_id_fail: 'source'}
            : {transaction_id: 'payment', valid: true}, {nodeID: `peer-${index}`});
    }
    assert.equal(round.consensus_round_invalid_count, 0);
    assert.equal(setAside.mock.callCount(), 0);
    assert.equal(next.mock.callCount(), 0);
    assert.equal(round.consensus_round_node_discard.size, tooDeep);
    assert.equal(Object.keys(round.consensus_round_response[0]).length, peers - tooDeep);
});
