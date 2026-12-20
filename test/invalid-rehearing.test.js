// A payment marked invalid that this node's own ledger gives no reason to reject is validated again, and an old
// node's answer that only repeats its own stored mark is not a vote. Real ledger (consensus-fixture), no network.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './consensus-fixture';
import config from '../core/config/config';
import console from '../core/console';
import wallet from '../core/wallet/wallet';
import walletTransactionConsensus from '../core/wallet/wallet-transaction-consensus';
import walletSync from '../core/wallet/wallet-sync';

async function ledger(t) {
    const fixture = await setup(t);
    const {main, funding} = fixture;
    t.mock.method(console, 'log', () => {});
    walletTransactionConsensus.clearState();                 // resetValidation clears the node's own waits for the payment
    const before = wallet.defaultKeyIdentifier;
    wallet.defaultKeyIdentifier = funding.transaction_output_list[0].address_key_identifier;
    t.after(() => { wallet.defaultKeyIdentifier = before; });
    const settle = async transaction => {
        await main.setTransactionAsStable(transaction.transaction_id);
        await main.setOutputAsStable(transaction.transaction_id);
    };
    const state = async transaction => {
        const header = await main.getTransaction(transaction.transaction_id);
        return {status: header.status, is_stable: header.is_stable};
    };
    return {...fixture, settle, state};
}

const PENDING = {status: 1, is_stable: 0};

test('a wallet payment marked invalid, whose money is settled here and spent by nothing else, is validated again', {timeout: 30000}, async t => {
    const {consensus, payment, markInvalid, state} = await ledger(t);
    const paid = await payment();
    await markInvalid(paid);
    assert.equal((await state(paid)).status, 3);

    assert.equal(await consensus._hearAgain(paid.transaction_id), true);
    assert.deepEqual(await state(paid), PENDING);
    assert.equal(consensus._invalidHearings.get(paid.transaction_id).count, 1);
});

test('not while another settled payment spends the same money', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, markInvalid, settle, state} = await ledger(t);
    const paid  = await payment();
    const other = await refresh([input(funding)]);
    await settle(other);
    await markInvalid(paid);

    assert.equal(await consensus._hearAgain(paid.transaction_id), false);
    assert.equal((await state(paid)).status, 3);
});

test('not while its funding is pending or itself marked invalid; once the funding settles it is', {timeout: 30000}, async t => {
    const {consensus, payment, markInvalid, settle, state, main} = await ledger(t);
    const first  = await payment();
    const second = await payment(first);
    await markInvalid(second);
    assert.equal(await consensus._hearAgain(second.transaction_id), false);       // funding pending

    await markInvalid(first);
    assert.equal(await consensus._hearAgain(second.transaction_id), false);       // funding marked invalid
    assert.equal(await consensus._hearAgain(first.transaction_id), true);         // the funding itself is ready
    await settle(first);
    main.clearTransactionObjectCache(first.transaction_id);
    assert.equal(await consensus._hearAgain(second.transaction_id), true);
    assert.deepEqual(await state(second), PENDING);
});

test('not a payment of another wallet, and not one that fails this node\'s own check', {timeout: 30000}, async t => {
    const {consensus, payment, markInvalid, state} = await ledger(t);
    const paid = await payment();
    await markInvalid(paid);
    const own = wallet.defaultKeyIdentifier;
    wallet.defaultKeyIdentifier = 'another wallet';
    assert.equal(await consensus._hearAgain(paid.transaction_id), false);
    wallet.defaultKeyIdentifier = own;

    const check = t.mock.method(consensus, '_verifyTransactionPayload', async () => {
        throw {cause: 'transaction_invalid', message: 'transaction_consume_expired_output'};
    });
    assert.equal(await consensus._hearAgain(paid.transaction_id), false);
    assert.equal((await state(paid)).status, 3);
    check.mock.restore();
    assert.equal(await consensus._hearAgain(paid.transaction_id), true);
});

test('three hearings in a run, each after a wait from its ruling that doubles', {timeout: 30000}, async t => {
    const {consensus, payment, markInvalid, state} = await ledger(t);
    const paid = await payment(), id = paid.transaction_id;
    const wait = config.CONSENSUS_INVALID_RECHECK_WAIT;
    for (let hearing = 1; hearing <= config.CONSENSUS_INVALID_RECHECK_MAX; hearing++) {
        await markInvalid(paid);
        consensus._noteInvalidRuling(id);
        const left = consensus._invalidHearings.get(id).next - Date.now();
        assert.ok(left > wait * 2 ** (hearing - 1) - 5000 && left <= wait * 2 ** (hearing - 1), `wait before hearing ${hearing}: ${left}`);
        assert.equal(await consensus._hearAgain(id), false);                       // its wait is not over
        consensus._invalidHearings.get(id).next = Date.now() - 1;
        assert.equal(await consensus._hearAgain(id), true);
        assert.deepEqual(await state(paid), PENDING);
        assert.equal(await consensus._hearAgain(id), false);                       // already pending
    }
    await markInvalid(paid);
    consensus._noteInvalidRuling(id);
    consensus._invalidHearings.get(id).next = Date.now() - 1;
    assert.equal(await consensus._hearAgain(id), false);                           // ruled invalid after its last hearing: it stays
    assert.equal((await state(paid)).status, 3);
});

test('hearings are kept when the state is cleared for a restart of the network', {timeout: 30000}, async t => {
    const {consensus, payment, markInvalid} = await ledger(t);
    const paid = await payment();
    await markInvalid(paid);
    await consensus._hearAgain(paid.transaction_id);
    consensus.clearState();
    assert.equal(consensus._invalidHearings.get(paid.transaction_id).count, 1);
});

test('when a payment settles, the payments spending it that are marked invalid are validated again', {timeout: 30000}, async t => {
    const {consensus, payment, markInvalid, settle, state, main} = await ledger(t);
    const first  = await payment();
    const second = await payment(first);
    await markInvalid(second);
    await settle(first);
    main.clearTransactionObjectCache(first.transaction_id);

    await consensus._hearInvalidSpendersOf(first.transaction_id);
    assert.deepEqual(await state(second), PENDING);
});

test('while a validation slot is left for the wallet, its invalid payments are looked through: one is heard, the oldest ready one, at most once a minute', {timeout: 30000}, async t => {
    const {consensus, funding, input, store, payment, markInvalid, state, main} = await ledger(t);
    const older = await payment();
    const spend = input(funding, 1);
    const newer = await store([spend], [spend.amount - config.TRANSACTION_FEE_PROXY]);
    await markInvalid(older);
    await markInvalid(newer);

    assert.equal(await consensus._hearInvalidWalletPayment(), older.transaction_id);
    assert.deepEqual(await state(older), PENDING);
    assert.equal((await state(newer)).status, 3);
    assert.equal(await consensus._hearInvalidWalletPayment(), undefined);          // within the minute
    consensus._invalidHearingScan.at = 0;
    assert.equal(await main.countWalletUnstablePayments(wallet.defaultKeyIdentifier), 1);
    assert.equal(await consensus._hearInvalidWalletPayment(), newer.transaction_id);   // one pending: a slot is still free
    assert.deepEqual(await state(newer), PENDING);
    consensus._invalidHearingScan.at = 0;
    const third = await payment(older);                                            // with two pending, a hearing waits
    await markInvalid(third);
    assert.equal(await consensus._hearInvalidWalletPayment(), undefined);
    assert.equal((await state(third)).status, 3);
    await markInvalid(newer);                                                      // ruled again: waits for its own hearing
    consensus._invalidHearingScan.at = 0;
    assert.equal(await consensus._hearInvalidWalletPayment(), undefined);          // the end of the list
    assert.equal(consensus._invalidHearingScan.list, undefined);                   // next time the list is read again
});

test('the invalid payments of a key are listed from its own inputs and outputs', {timeout: 30000}, async t => {
    const {main, funding, input, store, payment, markInvalid} = await ledger(t);
    const key   = wallet.defaultKeyIdentifier;
    const older = await payment();
    const spend = input(funding, 1);
    const newer = await store([spend], [spend.amount - config.TRANSACTION_FEE_PROXY]);
    assert.deepEqual(await main.listInvalidTransactionsOf(key), []);
    await markInvalid(newer);
    await markInvalid(older);

    const ids = (await main.listInvalidTransactionsOf(key)).map(row => row.transaction_id).sort();
    assert.deepEqual(ids, [older.transaction_id, newer.transaction_id].sort());
    assert.deepEqual(await main.listInvalidTransactionsOf('another wallet'), []);
});

test('of two payments spending the same money the earlier goes first: a later one waits while the earlier is validated, an earlier one does not wait for a later', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, markInvalid, state} = await ledger(t);
    const earlier = await payment();
    const later   = await refresh([input(funding)]);
    await markInvalid(later);
    assert.equal(await consensus._hearAgain(later.transaction_id), false);         // the earlier one is pending
    assert.equal((await state(later)).status, 3);

    await markInvalid(earlier);
    assert.equal(await consensus._hearAgain(earlier.transaction_id), true);        // both marked: the earlier is heard
    assert.equal(await consensus._hearAgain(later.transaction_id), false);         // and the later waits for its ruling
    await markInvalid(earlier);
    assert.equal(await consensus._hearAgain(later.transaction_id), true);          // the earlier was ruled out again: the later's turn
});

test('an earlier payment marked invalid does not wait for a later one that is pending', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, markInvalid, state} = await ledger(t);
    const earlier = await payment();
    await refresh([input(funding)]);                                               // later, pending
    await markInvalid(earlier);
    assert.equal(await consensus._hearAgain(earlier.transaction_id), true);
    assert.deepEqual(await state(earlier), PENDING);
});

test('when a payment settles, of two invalid payments spending the same output of it the earlier is the one heard', {timeout: 30000}, async t => {
    const {consensus, input, refresh, payment, markInvalid, settle, state, main} = await ledger(t);
    const first   = await payment();
    const earlier = await payment(first);
    const later   = await refresh([input(first)]);
    await markInvalid(later);
    await markInvalid(earlier);
    await settle(first);
    main.clearTransactionObjectCache(first.transaction_id);

    await consensus._hearInvalidSpendersOf(first.transaction_id);
    assert.deepEqual(await state(earlier), PENDING);
    assert.equal((await state(later)).status, 3);
});

// this node's own round, driven by what its validators answer
function round(t, consensus, transaction) {
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    const asked = t.mock.fn();
    return consensus._consensusRoundState[transaction.transaction_id] = {
        transaction, active: true, consensus_round_count: 0, consensus_round_validation_count: 0,
        consensus_round_invalid_count: 0, consensus_round_double_spend_count: 0, consensus_round_not_found_count: 0,
        consensus_round_response: [{}], consensus_round_node_discard: new Set(), requestPeerValidation: asked, resolve: t.mock.fn(), asked
    };
}

test('an old node\'s "invalid transaction found" repeats its own stored mark: it is no vote, and another validator is asked', {timeout: 30000}, async t => {
    const {consensus, payment, state} = await ledger(t);
    const paid = await payment(), id = paid.transaction_id;
    const state0 = round(t, consensus, paid);
    const answers = config.CONSENSUS_ROUND_NODE_COUNT * config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX;
    for (let i = 0; i < answers; i++) {
        await consensus.processTransactionValidationResponse({
            transaction_id: id, valid: false, cause: 'transaction_invalid', transaction_id_fail: 'a funder',
            message: 'invalid transaction found: a funder'
        }, {nodeID: 'old-' + i});
    }
    assert.equal(state0.consensus_round_invalid_count, 0);
    assert.equal(state0.active, true);
    assert.equal(state0.asked.mock.callCount(), answers);
    assert.equal(state0.consensus_round_node_discard.size, answers);
    assert.equal(consensus._getRoundStats(state0).storedMarks, answers);
    assert.deepEqual(await state(paid), PENDING);
});

test('an invalid answer that names a fault is still a vote: three rounds of it mark the payment invalid, and its next hearing waits', {timeout: 30000}, async t => {
    const {consensus, payment, state} = await ledger(t);
    const paid = await payment(), id = paid.transaction_id;
    const state0 = round(t, consensus, paid);
    for (let i = 0; i < config.CONSENSUS_ROUND_NODE_COUNT * config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX; i++) {
        await consensus.processTransactionValidationResponse({
            transaction_id: id, valid: false, cause: 'transaction_invalid', transaction_id_fail: id, message: 'transaction_consume_expired_output'
        }, {nodeID: 'voter-' + i});
    }
    assert.equal(state0.resolve.mock.callCount(), 1);
    assert.equal((await state(paid)).status, 3);
    const hearing = consensus._invalidHearings.get(id);
    assert.equal(hearing.count, 0);
    assert.ok(hearing.next > Date.now() + config.CONSENSUS_INVALID_RECHECK_WAIT - 5000);
    assert.equal(await consensus._hearAgain(id), false);
});

test('the whole way: a payment wrongly marked invalid is heard, its peers say valid, it settles, the money it spent is spent again, and the payment after it is heard in turn', {timeout: 30000}, async t => {
    const {consensus, main, funding, payment, markInvalid, state, update} = await ledger(t);
    t.mock.method(walletSync, 'syncTransactionSpendingOutputs', () => {});
    const first  = await payment(), id = first.transaction_id;
    const second = await payment(first);
    await markInvalid(first);
    await markInvalid(second);                                                     // marked after it: what funds it is invalid here
    await update('UPDATE transaction_output SET is_spent = 0 WHERE transaction_id = ?', funding.transaction_id);
    const spent = async () => (await main.getTransactionOutputs(funding.transaction_id)).find(output => output.output_position === 0).is_spent;
    assert.equal(await spent(), 0);                                                // the money shows as free while the mark stands

    assert.equal(await consensus._hearAgain(second.transaction_id), false);
    assert.equal(await consensus._hearAgain(id), true);
    const state0 = round(t, consensus, first);
    for (let i = 0; i < config.CONSENSUS_ROUND_NODE_COUNT * config.CONSENSUS_ROUND_VALIDATION_REQUIRED; i++) {
        await consensus.processTransactionValidationResponse({transaction_id: id, valid: true}, {nodeID: 'validator-' + i});
    }
    assert.equal(state0.resolve.mock.callCount(), 1);
    const settled = await state(first);
    assert.equal(settled.is_stable, 1);
    assert.notEqual(settled.status, 3);
    assert.equal(await spent(), 1);
    assert.deepEqual(await state(second), PENDING);                                // heard by itself once its funding settled
});

test('the look runs on its own once a minute, whatever else the node has to validate', {timeout: 30000}, async t => {
    const {consensus} = await ledger(t);
    const task = (await import('../core/task')).default;
    const scheduled = [];
    t.mock.method(task, 'scheduleTask', (name, run, every) => scheduled.push([name, every]));
    t.mock.method(consensus, '_sampleBacklog', () => {});
    await consensus.initialize().catch(() => {});
    assert.ok(scheduled.some(([name, every]) => name === 'wallet_transaction_consensus_invalid_rehearing' && every === 60000), JSON.stringify(scheduled));
});

test('a payment marked invalid that only pays the wallet is listed too', {timeout: 30000}, async t => {
    const {main, payment, markInvalid, update} = await ledger(t);
    const paid = await payment();
    await update('UPDATE transaction_input SET address_key_identifier = \'someone else\' WHERE transaction_id = ?', paid.transaction_id);
    await markInvalid(paid);
    assert.deepEqual((await main.listInvalidTransactionsOf(wallet.defaultKeyIdentifier)).map(row => row.transaction_id), [paid.transaction_id]);
    assert.deepEqual((await main.listInvalidTransactionsOf('someone else')).map(row => row.transaction_id), [paid.transaction_id]);
});
