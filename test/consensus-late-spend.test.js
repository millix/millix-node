import {test} from 'node:test';
import assert from 'node:assert/strict';
import {setup} from './consensus-fixture';
import {escrowInput, newKey, now, spendRules, VERSION} from './helper';
import config from '../core/config/config';
import console from '../core/console';
import ntp from '../core/ntp';
import {settleDelay} from '../core/wallet/spend-rules';
import wallet from '../core/wallet/wallet';
import walletSync from '../core/wallet/wallet-sync';

// The late double spend. B spends an output and the network finalizes it:
// stable, then hibernated. A year later the key's owner reveals A, another
// spend of the same output that claims an earlier date. Before the spend
// rules (core/wallet/spend-rules.js), spends of one output are ranked by
// their signed date, which the signer chooses, so A wins.
const YEAR = 365 * 24 * 60 * 60;

const verdict = reply => ({valid: reply.valid, ...(reply.cause && {cause: reply.cause})});
const VALID = {valid: true};
const DOUBLE_SPEND = {valid: false, cause: 'transaction_double_spend'};
const ABSTAIN = {valid: false, cause: 'peer_error'};

async function lateSpend(t) {
    const fixture = await setup(t);
    const {main, address, sign, save, store, input, consensus, update} = fixture;
    const fee = config.TRANSACTION_FEE_PROXY;
    const then = now() - YEAR;
    const amount = fixture.funding.transaction_output_list.find(output => output.output_position === 0).amount;
    // Its own source is not stored: the stable mark ends every walk here.
    const source = await store([escrowInput(address, 2 * amount + fee, then - 15, 7)], [amount, amount], VERSION.transaction_signed, then);
    await main.setTransactionAsStable(source.transaction_id);
    await main.setOutputAsStable(source.transaction_id);
    const spend = (date, position = 0) => {
        const spent = input(source, position);
        return sign([spent], [spent.amount - fee], VERSION.transaction_signed, date);
    };
    const finalized = await save(spend(then + 60));
    await consensus._persistValid(finalized.transaction_id, finalized);
    // Seen, finalized and hibernated a year ago. Write the flags directly so
    // the scenario does not depend on the hibernation rules PR 2 changes.
    for (const id of [source.transaction_id, finalized.transaction_id]) {
        await update(`UPDATE \`transaction\` SET status = 2, create_date = ${then + 60}, stable_date = ${then + 70} WHERE transaction_id = ?`, id);
        await update('UPDATE transaction_input SET status = 2 WHERE transaction_id = ?', id);
        await update('UPDATE transaction_output SET status = 2 WHERE transaction_id = ?', id);
        main.clearTransactionObjectCache(id);
    }
    const stored = await main.getTransaction(finalized.transaction_id);
    assert.equal(stored.is_stable, 1);
    assert.equal(stored.status, 2);
    // A: signed with a date before B, first seen today
    const late = spend(then + 30);
    return {...fixture, source, finalized, late, spend, then, fee};
}

test('a spend revealed a year after its finalized competitor loses, whatever date it claims', {timeout: 30000}, async t => {
    spendRules(t);
    const {late, finalized, save, request} = await lateSpend(t);
    await save(late);
    assert.deepEqual(verdict(await request(late)), DOUBLE_SPEND);
    assert.deepEqual(verdict(await request(finalized)), VALID);
});

test('a fresh refresh cannot carry a late ancestor past its finalized competitor', {timeout: 30000}, async t => {
    spendRules(t);
    const {late, save, refresh, input, request} = await lateSpend(t);
    await save(late);
    const carrier = await refresh([input(late)], 0, now());
    assert.deepEqual(verdict(await request(carrier)), DOUBLE_SPEND);
});

test('an input must carry the real date of the output it spends', {timeout: 30000}, async t => {
    spendRules(t);
    const {source, input, sign, save, request, fee} = await lateSpend(t);
    // The output is a year old, so a payment dated today could not spend it.
    // Its input claims the output is a minute old instead.
    const spent = {...input(source, 1), output_transaction_date: now() - 60};
    const payment = await save(sign([spent], [spent.amount - fee], VERSION.transaction_signed, now()));
    assert.deepEqual(verdict(await request(payment)), {valid: false, cause: 'transaction_invalid'});
});

test('a spend this node finalized beats an earlier one seen in time', {timeout: 30000}, async t => {
    spendRules(t);
    const {funding, input, store, consensus, request} = await setup(t);
    const spent = input(funding);
    const finalized = await store([spent], [spent.amount - config.TRANSACTION_FEE_PROXY], VERSION.transaction_signed, now() - 40);
    await consensus._persistValid(finalized.transaction_id, finalized);
    const earlier = await store([spent], [spent.amount - config.TRANSACTION_FEE_PROXY], VERSION.transaction_signed, now() - 45);
    assert.deepEqual(verdict(await request(earlier)), DOUBLE_SPEND);
    assert.deepEqual(verdict(await request(finalized)), VALID);
});

test('neither final: a spend seen in time beats a late one with an earlier date', {timeout: 30000}, async t => {
    spendRules(t);
    const {source, spend, then, save, refresh, input, request} = await lateSpend(t);
    // only a refresh can spend a year-old output today
    const timely = await refresh([input(source, 1)], 0, now() - 50);
    const late = await save(spend(then + 30, 1));
    assert.deepEqual(verdict(await request(late)), DOUBLE_SPEND);
    assert.deepEqual(verdict(await request(timely)), VALID);
});

test('when every spend is late and none is final, the node does not choose', {timeout: 30000}, async t => {
    spendRules(t);
    const {spend, then, save, request} = await lateSpend(t);
    const first = await save(spend(then + 30, 1));
    const second = await save(spend(then + 31, 1));
    assert.deepEqual(verdict(await request(first)), ABSTAIN);
    assert.deepEqual(verdict(await request(second)), ABSTAIN);
});

test('before activation the signed date still decides', {timeout: 30000}, async t => {
    spendRules(t, now() + 3600);
    const {late, finalized, save, request} = await lateSpend(t);
    await save(late);
    assert.deepEqual(verdict(await request(late)), VALID);
    assert.deepEqual(verdict(await request(finalized)), DOUBLE_SPEND);
});

for (const [clock, expected] of [['past', DOUBLE_SPEND], ['before', VALID]]) {
    test(`activation goes by the node's clock: a clock ${clock} it ${expected.valid ? 'keeps the old rules' : 'applies the rules'}, whatever the spend's date`, {timeout: 30000}, async t => {
        const activation = now() + 3600;
        spendRules(t, activation);
        t.mock.method(ntp, 'now', () => new Date((clock === 'past' ? activation + 60 : activation - 60) * 1000));
        const {late, save, request} = await lateSpend(t);
        await save(late);
        assert.deepEqual(verdict(await request(late)), expected);
    });
}

test('with the rules on, a transaction waits the settle window before its own round', async t => {
    const {main, payment, update} = await setup(t);
    const waiting = await payment();
    const seen = now() - 60;
    await update(`UPDATE \`transaction\` SET create_date = ${seen} WHERE transaction_id = ?`, waiting.transaction_id);
    const next = async () => (await main.findUnstableTransaction([], config.MODE_NODE_VALIDATION_FULL)).map(row => row.transaction_id);
    // without the rules, thirty seconds
    spendRules(t, null);
    assert.deepEqual(await next(), [waiting.transaction_id]);
    spendRules(t);
    assert.deepEqual(await next(), []);
    await update(`UPDATE \`transaction\` SET create_date = ${now() - config.CONSENSUS_SPEND_SETTLE_WINDOW - 1} WHERE transaction_id = ?`, waiting.transaction_id);
    assert.deepEqual(await next(), [waiting.transaction_id]);
});

// Votes enough valid rounds for the transaction, as validators still on
// the old rules would, and returns the node's log of its own decision.
async function finalize(t, consensus, transaction) {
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
    for (let i = 0; i < config.CONSENSUS_ROUND_NODE_COUNT * config.CONSENSUS_ROUND_VALIDATION_REQUIRED; i++) {
        await consensus.processTransactionValidationResponse({transaction_id: id, valid: true}, {nodeID: 'validator-' + i});
    }
    const refusals = log.mock.calls.filter(call => call.arguments[0].endsWith('] not finalized: a competing spend is already final'));
    log.mock.restore();
    return refusals.map(call => JSON.parse(call.arguments[2]));
}

test('a node does not finalize a late spend when its peers vote it valid', {timeout: 30000}, async t => {
    const {main, late, finalized, save, consensus, source} = await lateSpend(t);
    await save(late);
    assert.deepEqual(await finalize(t, consensus, late), [{
        transaction_id       : late.transaction_id,
        competitor_id        : finalized.transaction_id,
        output_transaction_id: source.transaction_id,
        output_position      : 0
    }]);
    assert.equal((await main.getTransaction(late.transaction_id)).is_stable, 0);
    assert.ok(consensus.getRetryTransactionList()[late.transaction_id] > Date.now());
});

test('a node does not finalize a late ancestor when its peers vote the child valid', {timeout: 30000}, async t => {
    const {main, late, save, refresh, input, consensus} = await lateSpend(t);
    await save(late);
    const carrier = await refresh([input(late)], 0, now());
    const [refusal] = await finalize(t, consensus, carrier);
    assert.equal(refusal.transaction_id, late.transaction_id);
    assert.equal((await main.getTransaction(late.transaction_id)).is_stable, 0);
    assert.equal((await main.getTransaction(carrier.transaction_id)).is_stable, 0);
});

for (const [state, change] of [
    ['invalid', (fixture, competitor) => fixture.markInvalid(competitor)],
    ['a double spend', (fixture, competitor) => fixture.main.updateTransactionAsDoubleSpend(competitor.transaction_id, competitor.transaction_input_list[0])],
    ['not final yet', () => {}]
]) {
    test(`a competing spend that is ${state} does not stop the node finalizing`, {timeout: 30000}, async t => {
        const fixture = await setup(t);
        const {main, funding, input, store, payment, consensus} = fixture;
        const target = await payment();
        const competitor = await store([input(funding)], [100]);
        await change(fixture, competitor);
        assert.deepEqual(await finalize(t, consensus, target), []);
        assert.equal((await main.getTransaction(target.transaction_id)).is_stable, 1);
    });
}

test('a late transaction is not hibernated when it arrives', async t => {
    const {main, late, save} = await lateSpend(t);
    await save(late, false);
    assert.equal((await main.getTransaction(late.transaction_id)).status, 1);
});

test('only a transaction this node finalized and first saw ten minutes ago is hibernated', async t => {
    const {main, late, save, payment, consensus, update} = await lateSpend(t);
    const expire = () => main.expireTransactionsOnShard(now() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60, [newKey().address_base]);
    const status = async transaction => (await main.getTransaction(transaction.transaction_id)).status;
    await save(late);
    const recent = await payment();
    await consensus._persistValid(recent.transaction_id, recent);
    await update(`UPDATE \`transaction\` SET transaction_date = ${now() - YEAR} WHERE transaction_id = ?`, recent.transaction_id);
    await expire();
    // not final, however old its date
    assert.equal(await status(late), 1);
    // final, but first seen moments ago
    assert.equal(await status(recent), 1);
    await update(`UPDATE \`transaction\` SET create_date = ${now() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60} WHERE transaction_id = ?`, recent.transaction_id);
    await expire();
    assert.equal(await status(recent), 2);
    assert.equal(await status(late), 1);
});

test('the validation queue does not favor a back-dated transaction', async t => {
    const {main, late, save, payment, update} = await lateSpend(t);
    const timely = await payment();
    await save(late);
    // Both have waited long enough to be selected. The timely one arrived first.
    const seen = now() - settleDelay() - 5;
    await update(`UPDATE \`transaction\` SET create_date = ${seen - 5} WHERE transaction_id = ?`, timely.transaction_id);
    await update(`UPDATE \`transaction\` SET create_date = ${seen} WHERE transaction_id = ?`, late.transaction_id);
    const [next] = await main.findUnstableTransaction([], config.MODE_NODE_VALIDATION_FULL);
    assert.equal(next.transaction_id, timely.transaction_id);
    // seen in the same second, the earlier date goes first, as before
    await update(`UPDATE \`transaction\` SET create_date = ${seen - 5} WHERE transaction_id = ?`, late.transaction_id);
    assert.equal((await main.findUnstableTransaction([], config.MODE_NODE_VALIDATION_FULL))[0].transaction_id, late.transaction_id);
});

// What the fix must keep working.

for (const active of [false, true]) {
    const mode = active ? 'with the spend rules' : 'before the spend rules';

    test(`of two spends seen moments apart, the earlier date still wins (${mode})`, {timeout: 30000}, async t => {
        spendRules(t, active ? 0 : null);
        const {funding, input, store, request} = await setup(t);
        const spent = input(funding);
        const first = await store([spent], [spent.amount - config.TRANSACTION_FEE_PROXY]);
        const second = await store([spent], [spent.amount - config.TRANSACTION_FEE_PROXY]);
        assert.deepEqual(verdict(await request(second)), DOUBLE_SPEND);
        assert.deepEqual(verdict(await request(first)), VALID);
    });

    test(`an old ancestor that nothing else spends is still accepted (${mode})`, {timeout: 30000}, async t => {
        spendRules(t, active ? 0 : null);
        const {spend, then, save, refresh, input, request} = await lateSpend(t);
        const ancestor = await save(spend(then + 30, 1));
        const carrier = await refresh([input(ancestor)], 0, now());
        assert.deepEqual(verdict(await request(carrier)), VALID);
    });
}
