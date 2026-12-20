// A payment set aside stays set aside across the watchdog's network restart, with its count of
// tries, and the rounds in flight at the restart are set aside too. No network, no database.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import config from '../core/config/config';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';

test('the restart keeps what was set aside, and sets aside the rounds it cut short', async t => {
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.method(console, 'log', () => {});
    const later = [];
    t.mock.method(global, 'setTimeout', fn => { later.push(fn); });
    const stop = t.mock.method(network, 'stop', async () => {});
    const initialize = t.mock.method(network, 'initialize', async () => {});

    // one payment already set aside twice, one round in flight for the wallet
    consensus._setAside('old', 60 * 1000);
    consensus._setAside('old', 60 * 1000);
    assert.equal(consensus._transactionRetryAttempt.old, 2);
    const oldRetryAt = consensus._transactionRetryValidation.old;
    consensus._consensusRoundState.inflight = {
        transaction: {transaction_id: 'inflight', transaction_input_list: [], transaction_output_list: []}, active: true, is_wallet_transaction: true,
        consensus_round_count: 0, consensus_round_validation_count: 0, consensus_round_invalid_count: 0, consensus_round_double_spend_count: 0,
        consensus_round_not_found_count: 0, consensus_round_response: [{}], consensus_round_node_discard: new Set(), requestPeerValidation: () => {}, resolve: t.mock.fn()
    };
    consensus._lastTransactionValidatedTimestamp = now - 2 * config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX;

    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(later.length, 1);
    await later[0]();
    assert.equal(initialize.mock.callCount(), 1);

    assert.deepEqual(Object.keys(consensus._consensusRoundState), []);                 // the rest of the state is cleared as before
    assert.equal(consensus._lastTransactionValidatedTimestamp, undefined);
    assert.equal(consensus._transactionRetryValidation.old, oldRetryAt);               // the old one keeps its wait and its tries
    assert.equal(consensus._transactionRetryAttempt.old, 2);
    assert.equal(consensus._transactionRetryAttempt.inflight, 1);                      // the round cut short is set aside
    assert.equal(consensus._transactionRetryValidation.inflight, now + 60 * 1000);
    assert.ok(consensus._stalledTransactions.has('inflight'));
    const excluded = [...consensus._getPendingTransactionExclusions()];
    assert.ok(excluded.includes('old') && excluded.includes('inflight'));              // neither is picked next
    now += 2 * 60 * 1000 + 1;
    assert.ok(![...consensus._getPendingTransactionExclusions()].includes('old'));     // and each comes back when its wait is over
});
