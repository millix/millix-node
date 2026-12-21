import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './consensus-fixture';
import {escrowInput, now, spendRules, VERSION} from './helper';
import config from '../core/config/config';
import console from '../core/console';
import wallet from '../core/wallet/wallet';
import walletSync from '../core/wallet/wallet-sync';

// Two nodes that finalized different spends of one output never converge on
// their own: each proves the other's spend invalid locally, because a spend
// it finalized wins (core/wallet/spend-rules.js). The spend rules with
// finality set aside pick the same spend on every node: the earliest one
// seen in time. Such a winner that this node rejected, or beat with another
// final spend, goes to a peer vote (redecideSpend), and on a valid vote the
// final spends it beats give way.

const YEAR = 365 * 24 * 60 * 60;
const VALID = {valid: true};
const DOUBLE_SPEND = {valid: false, cause: 'transaction_double_spend'};

// Votes response from fresh validators until the round state of the
// transaction is decided, as many as rounds full rounds need. The node's log
// of its own decision, for the caller to read.
async function vote(t, consensus, transaction, response, rounds) {
    const log = t.mock.method(console, 'log', () => {});
    t.mock.method(walletSync, 'syncTransactionSpendingOutputs', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    const id = transaction.transaction_id;
    consensus._consensusRoundState[id] = {
        transaction, active: true, consensus_round_count: 0, consensus_round_validation_count: 0,
        consensus_round_invalid_count: 0, consensus_round_double_spend_count: 0, consensus_round_not_found_count: 0,
        consensus_round_response: [{}], consensus_round_node_discard: new Set(), timestamp: Date.now(),
        requestPeerValidation: () => {}, resolve: t.mock.fn()
    };
    for (let i = 0; i < config.CONSENSUS_ROUND_NODE_COUNT * rounds; i++) {
        await consensus.processTransactionValidationResponse({transaction_id: id, ...response}, {nodeID: 'validator-' + i});
    }
    const calls = log.mock.calls.map(call => call.arguments);
    log.mock.restore();
    return calls;
}

const refusals = log => log.filter(([message]) => message.endsWith('] not finalized: a competing spend is already final'));

// The Dec 8 ledger: A spends both outputs of the funding transaction, seen in
// time; this node rejected it, and so its child D. B, signed later, spends
// the first output again and is final here, and so is its child C.
async function divergence(t) {
    spendRules(t);
    const fixture = await setup(t);
    const {funding, input, refresh, consensus, markInvalid} = fixture;
    const a = await refresh([input(funding), input(funding, 1)]);
    const d = await refresh([input(a)]);
    const b = await refresh([input(funding)]);
    const c = await refresh([input(b)]);
    await consensus._persistValid(b.transaction_id, b);
    await consensus._persistValid(c.transaction_id, c);
    await markInvalid(a);
    await markInvalid(d);
    const contested = {output_transaction_id: funding.transaction_id, output_position: 0};
    return {...fixture, a, b, c, d, contested};
}

async function standing(consensus, transaction) {
    return (await consensus._readSpendStanding([transaction.transaction_id])).get(transaction.transaction_id);
}

test('the earlier spend this node rejected for a later final one goes to a peer vote, and on a valid vote the later one gives way', {timeout: 30000}, async t => {
    const {main, funding, a, b, c, d, contested, consensus} = await divergence(t);
    t.mock.method(console, 'log', () => {});
    const settlement = await consensus.resolveOutput(contested, {reason: 'test'});
    assert.equal(settlement.winner, a.transaction_id);
    assert.equal(settlement.needed, true);
    assert.equal(settlement.outcome, 'started');
    // back to pending, and its round asks the peers although B, final here,
    // disproves it locally
    assert.equal((await main.getTransaction(a.transaction_id)).status, 1);
    const pair = await consensus._loadVerifiedTransaction(a.transaction_id, false);
    assert.ok(await consensus._localSpendFailure(pair, null, true));
    assert.equal(await consensus._redecisionCheck(a.transaction_id, pair), true);
    console.log.mock.restore();

    const log = await vote(t, consensus, a, VALID, config.CONSENSUS_ROUND_VALIDATION_REQUIRED);
    assert.deepEqual(refusals(log), []);
    const stored = await main.getTransaction(a.transaction_id);
    assert.equal(stored.is_stable, 1);
    assert.notEqual(stored.status, 3);
    const after = await standing(consensus, a);
    assert.equal(after.final, true);
    assert.equal(after.rejected, false);
    // both outputs it spends (the fee output, -1, nothing spends)
    const spent = (await main.getTransactionOutputs(funding.transaction_id)).filter(output => output.output_position >= 0);
    assert.deepEqual(spent.map(output => output.is_spent), [1, 1]);
    // B is a double spend now, its child is decided again, and so is A's
    // child, which this node had rejected with A
    assert.equal((await standing(consensus, b)).final, false);
    assert.ok((await main.getTransactionOutputs(b.transaction_id)).every(output => output.is_double_spend === 1));
    assert.equal((await main.getTransaction(c.transaction_id)).is_stable, 0);
    assert.equal((await main.getTransaction(d.transaction_id)).status, 1);
    const [entry] = consensus.getRedecisionList();
    assert.equal(entry.transaction_id, a.transaction_id);
    assert.equal(entry.state, 'valid');
    assert.deepEqual(entry.demoted, [b.transaction_id]);
    assert.deepEqual(entry.output, contested);
});

test('when the peers vote the earlier spend a double spend, the final one stays and the earlier one is not tried again this run', {timeout: 30000}, async t => {
    const {main, a, b, contested, consensus} = await divergence(t);
    t.mock.method(console, 'log', () => {});
    assert.equal((await consensus.resolveOutput(contested)).outcome, 'started');
    console.log.mock.restore();
    await vote(t, consensus, a, {...DOUBLE_SPEND, transaction_input_double_spend: a.transaction_input_list[0]},
        config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX);
    assert.equal((await standing(consensus, a)).rejected, true);
    assert.equal((await standing(consensus, b)).final, true);
    assert.equal((await main.getTransaction(b.transaction_id)).is_stable, 1);
    assert.equal(consensus.getRedecisionList()[0].state, 'rejected');
    t.mock.method(console, 'log', () => {});
    const again = await consensus.resolveOutput(contested);
    assert.equal(again.winner, a.transaction_id);
    assert.equal(again.outcome, 'tried');
});

test('a late spend is never the winner: the final spend keeps the output', {timeout: 30000}, async t => {
    spendRules(t);
    const {main, address, funding, sign, save, store, input, consensus, update, markInvalid} = await setup(t);
    t.mock.method(console, 'log', () => {});
    const fee = config.TRANSACTION_FEE_PROXY;
    const then = now() - YEAR;
    const amount = funding.transaction_output_list.find(output => output.output_position === 0).amount;
    // a year old: the stable mark ends every walk here
    const source = await store([escrowInput(address, 2 * amount + fee, then - 15, 7)], [amount, amount], VERSION.transaction_signed, then);
    await main.setTransactionAsStable(source.transaction_id);
    await main.setOutputAsStable(source.transaction_id);
    const spend = date => sign([input(source)], [amount - fee], VERSION.transaction_signed, date);
    // seen in time a year ago and final
    const final = await save(spend(then + 60));
    await consensus._persistValid(final.transaction_id, final);
    await update(`UPDATE \`transaction\` SET create_date = ${then + 60} WHERE transaction_id = ?`, final.transaction_id);
    main.clearTransactionObjectCache(final.transaction_id);
    // signed before it, first seen today
    const late = await save(spend(then + 30));
    await markInvalid(late);
    const redecide = t.mock.method(consensus, 'redecideSpend');
    const settlement = await consensus.resolveOutput({output_transaction_id: source.transaction_id, output_position: 0});
    assert.equal(settlement.winner, final.transaction_id);
    assert.equal(settlement.needed, false);
    assert.equal(redecide.mock.callCount(), 0);
    assert.equal((await main.getTransaction(late.transaction_id)).status, 3);
});

test('an earlier spend that is invalid on its own is skipped: the final spend keeps the output, nothing is reset', {timeout: 30000}, async t => {
    spendRules(t);
    const {main, funding, input, refresh, consensus, markInvalid} = await setup(t);
    t.mock.method(console, 'log', () => {});
    // spends more than its input holds
    const overspend = await refresh([input(funding)], 1);
    const final = await refresh([input(funding)]);
    await consensus._persistValid(final.transaction_id, final);
    await markInvalid(overspend);
    const reopen = t.mock.method(consensus, '_reopen');
    const settlement = await consensus.resolveOutput({output_transaction_id: funding.transaction_id, output_position: 0});
    assert.equal(settlement.winner, final.transaction_id);
    assert.equal(settlement.needed, false);
    assert.equal(reopen.mock.callCount(), 0);
    assert.equal((await main.getTransaction(overspend.transaction_id)).status, 3);
});

test('a valid vote does not make a final spend give way unless the rules, finality set aside, rank it after the winner', {timeout: 30000}, async t => {
    const {main, a, b, contested, consensus} = await divergence(t);
    t.mock.method(console, 'log', () => {});
    assert.equal((await consensus.resolveOutput(contested)).outcome, 'started');
    // B turns out to be signed first: A no longer ranks above it
    t.mock.method(consensus, '_ranksAbove', async () => false);
    console.log.mock.restore();
    const log = await vote(t, consensus, a, VALID, config.CONSENSUS_ROUND_VALIDATION_REQUIRED);
    assert.equal(refusals(log).length, 1);
    assert.equal((await main.getTransaction(a.transaction_id)).is_stable, 0);
    assert.equal((await standing(consensus, b)).final, true);
    assert.equal(consensus.getRedecisionList()[0].state, 'refused');
});

test('votes under way are capped at LEDGER_AUDIT_RESOLVE_MAX, and none start with LEDGER_AUDIT_RESOLVE off', async t => {
    spendRules(t);
    const {consensus} = await setup(t);
    t.mock.method(console, 'log', () => {});
    t.mock.method(consensus, '_reopen', async () => {});
    const max = config.LEDGER_AUDIT_RESOLVE_MAX;
    for (let i = 0; i < max; i++) {
        assert.equal(await consensus.redecideSpend('winner-' + i), 'started');
    }
    assert.equal(await consensus.redecideSpend('one-more'), 'busy');
    assert.equal(await consensus.redecideSpend('winner-0'), 'tried');
    // a round of it under way: asked again later, not counted as tried
    consensus._consensusRoundState['in-a-round'] = {};
    assert.equal(await consensus.redecideSpend('in-a-round'), 'in_round');
    delete consensus._consensusRoundState['in-a-round'];
    // one decided: room for another
    consensus._settleRedecision('winner-0', 'valid');
    assert.equal(await consensus.redecideSpend('one-more'), 'started');
    const enabled = config.LEDGER_AUDIT_RESOLVE;
    config.LEDGER_AUDIT_RESOLVE = false;
    t.after(() => config.LEDGER_AUDIT_RESOLVE = enabled);
    assert.equal(await consensus.redecideSpend('another'), 'disabled');
});

test('a local proof that counts finality here does not reject a winner while its peer vote is under way', {timeout: 30000}, async t => {
    const {main, a, contested, consensus} = await divergence(t);
    t.mock.method(console, 'log', () => {});
    assert.equal((await consensus.resolveOutput(contested)).outcome, 'started');
    // as when a round of another transaction follows a link to it
    await consensus._propagateLocalRejection(a.transaction_id, {});
    assert.equal((await main.getTransaction(a.transaction_id)).status, 1);
    assert.equal((await standing(consensus, a)).rejected, false);
    // once the vote is over, the usual proof applies: a double spend
    consensus._settleRedecision(a.transaction_id, 'refused');
    await consensus._propagateLocalRejection(a.transaction_id, {});
    assert.equal((await standing(consensus, a)).rejected, true);
});
