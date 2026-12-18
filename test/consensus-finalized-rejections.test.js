import {test} from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import {failedFundingChildren, setup, useDiskProofs, validationTimings} from './consensus-fixture';
import config from '../core/config/config';
import console from '../core/console';
import wallet from '../core/wallet/wallet';

const contested = input => _.pick(input, ['output_transaction_id', 'output_position', 'output_shard_id']);

// Drive this node's own round to a final rejection with identical votes.
async function finalize(t, consensus, transaction, vote) {
    if (!wallet._checkIfWalletUpdate.mock) {
        t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
        t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    }
    const id = transaction.transaction_id;
    const round = consensus._consensusRoundState[id] = {
        transaction, active: true, consensus_round_count: 0, consensus_round_validation_count: 0,
        consensus_round_invalid_count: 0, consensus_round_double_spend_count: 0, consensus_round_not_found_count: 0,
        consensus_round_response: [{}], consensus_round_node_discard: new Set(), requestPeerValidation: () => {}, resolve: t.mock.fn()
    };
    for (let i = 0; i < config.CONSENSUS_ROUND_NODE_COUNT * config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX; i++) {
        await consensus.processTransactionValidationResponse({transaction_id: id, valid: false, ...vote}, {nodeID: 'voter-' + i});
    }
    assert.equal(round.resolve.mock.callCount(), 1);
    assert.equal(round.active, false);
}

function finalized(log) {
    return log.mock.calls.filter(call => call.arguments[0].endsWith('] finalized rejection'))
        .map(call => JSON.parse(call.arguments[2]));
}

async function doubleSpend(t) {
    const fixture = await setup(t);
    const {funding, input, refresh, payment} = fixture;
    const earlier = await refresh([input(funding)]);
    const target = await payment();
    const vote = {cause: 'transaction_double_spend', transaction_input_double_spend: contested(target.transaction_input_list[0])};
    return {...fixture, earlier, target, vote};
}

test('a finalized double spend keeps our local proof and needs only an evidence check', {timeout: 30000}, async t => {
    const {consensus, target, vote, request} = await doubleSpend(t);
    const id = target.transaction_id;
    const loss = await request(target);
    assert.equal(loss.cause, 'transaction_double_spend');
    const log = t.mock.method(console, 'log', () => {});
    await finalize(t, consensus, target, vote);

    const [record] = finalized(log);
    assert.equal(record.outcome, 'double_spend');
    assert.equal(record.evidence, 'rebased');
    assert.deepEqual(record.transaction_input_double_spend, contested(target.transaction_input_list[0]));
    const entry = consensus._validationResults.get(id);
    assert.deepEqual(entry.result, loss);
    // The payment's own record was rebased. Nothing else has been checked yet.
    assert.equal(entry.group.canShare(), false);
    assert.equal(entry.group.consensus.get(id).outcome, 'double_spend');

    const walks = t.mock.method(consensus, '_validateTransaction');
    const checks = t.mock.method(consensus, '_checkValidationEvidence');
    assert.deepEqual(await request(target, 'other'), loss);
    assert.equal(walks.mock.callCount(), 0);
    assert.equal(checks.mock.callCount(), 1);
    const timing = validationTimings(log).at(-1);
    assert.equal(timing.resultCache, 'rechecked');
    assert.equal(timing.consensus, true);
    assert.equal(timing.signatures, 0);
});

test('a finalized double spend without a local proof is established once by the next walk', {timeout: 30000}, async t => {
    const {consensus, target, vote, request} = await doubleSpend(t);
    const id = target.transaction_id;
    const log = t.mock.method(console, 'log', () => {});
    await finalize(t, consensus, target, vote);
    assert.equal(finalized(log)[0].evidence, 'none');
    // The votes carry no evidence. The decision alone answers nothing.
    assert.equal(consensus._validationResults.get(id), undefined);

    const walks = t.mock.method(consensus, '_validateTransaction');
    const loss = await request(target);
    assert.equal(loss.cause, 'transaction_double_spend');
    assert.equal(walks.mock.callCount(), 1);
    assert.equal(validationTimings(log).at(-1).consensus, true);
    assert.deepEqual(await request(target, 'other'), loss);
    assert.equal(walks.mock.callCount(), 1);
});

test('a manual invalidation forgets the decision and requires independent verification', {timeout: 30000}, async t => {
    const {consensus, target, vote, request} = await doubleSpend(t);
    const id = target.transaction_id;
    await request(target);
    await finalize(t, consensus, target, vote);
    assert.ok(consensus._consensusRejections.has(id));
    await consensus.invalidateTransaction(id);
    assert.equal(consensus._consensusRejections.has(id), false);
    assert.equal(consensus._validationResults.get(id), undefined);

    const log = t.mock.method(console, 'log', () => {});
    const walks = t.mock.method(consensus, '_validateTransaction');
    assert.equal((await request(target, 'other')).cause, 'transaction_double_spend');
    assert.equal(walks.mock.callCount(), 1);
    assert.equal(validationTimings(log).at(-1).consensus, undefined);
    assert.equal(consensus._validationResults.get(id).group.consensus, undefined);
});

test('a flag written outside our round cannot carry the earlier consensus decision', {timeout: 30000}, async t => {
    const {consensus, target, vote, request, markInvalid} = await doubleSpend(t);
    const id = target.transaction_id;
    await finalize(t, consensus, target, vote);
    // An operator flag written straight to the ledger replaces our verdict.
    await markInvalid(target);
    assert.ok(consensus._consensusRejections.has(id));
    const log = t.mock.method(console, 'log', () => {});
    assert.equal((await request(target)).cause, 'transaction_double_spend');
    assert.equal(validationTimings(log).at(-1).consensus, undefined);
    assert.equal(consensus._validationResults.get(id).group.consensus, undefined);
});

test('a finalized double spend is checked again after its winner loses another input', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, failed, winner, request} = await failedFundingChildren(t, 'transaction_double_spend');
    const id = failed.transaction_id;
    assert.equal((await request(failed)).cause, 'transaction_double_spend');
    await finalize(t, consensus, failed, {cause: 'transaction_double_spend', transaction_input_double_spend: contested(failed.transaction_input_list[0])});
    assert.ok(consensus._validationResults.get(id).group.consensus.has(id));

    await refresh([input(funding, 1)], 0, winner.transaction_date - 1);
    const walks = t.mock.method(consensus, '_validateTransaction');
    // The ledger still records our verdict, but nothing proves it any more.
    assert.ok((await request(failed)).valid);
    assert.equal(walks.mock.callCount(), 1);
    assert.equal(consensus._validationResults.get(id).result.valid, true);
});

test('a finalized invalid payment keeps only its own verdict from a child walk and still funds a shortcut', {timeout: 30000}, async t => {
    const {consensus, failed, first, second, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const loss = await request(first);
    assert.equal(loss.transaction_id_fail, failed.transaction_id);
    const log = t.mock.method(console, 'log', () => {});
    await finalize(t, consensus, failed, {cause: 'transaction_invalid_amount', transaction_id_fail: failed.transaction_id});
    assert.equal(finalized(log)[0].outcome, 'invalid');

    // The child's verdict depends on the payment our round just decided.
    const entry = consensus._validationResults.get(failed.transaction_id);
    assert.deepEqual([...entry.group.ids], [failed.transaction_id]);
    assert.equal(consensus._validationResults.get(first.transaction_id), undefined);
    const expand = t.mock.method(consensus, '_validateSpendInputs');
    assert.deepEqual(await request(second), {...loss, transaction_id: second.transaction_id});
    assert.deepEqual(expand.mock.calls.map(call => call.arguments[0].transaction.transaction_id), [second.transaction_id]);
    assert.equal(validationTimings(log).at(-1).negativeFundingShortcuts, 1);
    assert.equal(entry.group.unverified, false);

    // The child's comparison verified the whole proof. With no write since,
    // a direct request is answered immediately.
    const walks = t.mock.method(consensus, '_validateTransaction');
    assert.deepEqual(await request(failed), {...loss, transaction_id: failed.transaction_id});
    assert.equal(walks.mock.callCount(), 0);
    const timing = validationTimings(log).at(-1);
    assert.equal(timing.resultCache, 'hit');
    assert.equal(timing.consensus, true);
});

test('a split invalid vote keeps no decision and leaves the payment to be asked again', {timeout: 30000}, async t => {
    const {consensus, failed, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    await request(failed);
    const id = failed.transaction_id;
    const round = consensus._consensusRoundState[id] = {
        transaction: failed, active: true, consensus_round_count: 0, consensus_round_validation_count: 1,
        consensus_round_invalid_count: config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX - 1, consensus_round_double_spend_count: 0,
        consensus_round_not_found_count: 0, consensus_round_response: [{}], consensus_round_node_discard: new Set(),
        requestPeerValidation: () => {}, resolve: t.mock.fn()
    };
    for (let i = 0; i < config.CONSENSUS_ROUND_NODE_COUNT; i++) {
        await consensus.processTransactionValidationResponse({transaction_id: id, valid: false, cause: 'transaction_invalid'}, {nodeID: 'voter-' + i});
    }
    assert.equal(round.active, false);
    assert.equal(consensus._consensusRejections.has(id), false);
    assert.equal(consensus._validationResults.get(id), undefined);
    assert.ok(consensus.getRetryTransactionList()[id]);
});

test('a reinstated proof reaches the disk only after verification and keeps its decision across a restart', {timeout: 30000}, async t => {
    const {consensus, failed, request} = await failedFundingChildren(t, 'transaction_double_spend');
    const id = failed.transaction_id;
    const restart = await useDiskProofs(t, consensus);
    const loss = await request(failed);
    await consensus._proofStore.drain();
    assert.ok(consensus._proofStore.has(id));
    await finalize(t, consensus, failed, {cause: 'transaction_double_spend'});
    await consensus._proofStore.drain();
    assert.equal(consensus._proofStore.has(id), false, 'an unverified rebase stays in memory');
    assert.equal(consensus._consensusRejections.get(id).transaction_input_double_spend, undefined);

    const recheck = t.mock.method(consensus, '_validateTransaction');
    assert.deepEqual(await request(failed), loss);
    assert.equal(recheck.mock.callCount(), 0);
    await consensus._proofStore.drain();
    assert.ok(consensus._proofStore.has(id));

    const validator = await restart();
    const walks = t.mock.method(validator, '_validateTransaction');
    const log = t.mock.method(console, 'log', () => {});
    assert.deepEqual(await request(failed, 'peer', validator), loss);
    assert.equal(walks.mock.callCount(), 0);
    const [timing] = validationTimings(log);
    assert.equal(timing.diskProofHits, 1);
    assert.equal(timing.consensus, true);
    assert.equal(validator._consensusRejections.get(id).outcome, 'double_spend');
});
