import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import {setup} from './consensus-fixture';
import {stubRepositories} from './helper';
import config from '../core/config/config';
import console from '../core/console';
import database from '../database/database';
import wallet, {proxyHeldOutput, sourceToRecheck} from '../core/wallet/wallet';
import walletTransactionConsensus, {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';
import peer from '../net/peer';
import aggregation from '../api/kC5N9Tz06b2rA4Pg/index';
import sendWithData from '../api/XQmpDjEVF691r2gX/index';
import listOutput from '../api/FDLyQ5uo5t7jltiQ/index';
import sendSigned from '../api/VnJIBrrM0KY3uQ9X/index';
import walletUtils from '../core/wallet/wallet-utils';
import {walletErrorMessage} from '../api/api-error';
import {compareOutput} from '../core/wallet/free-output';
import {spendRules} from './helper';

// an aggregation that a proxy rejects as a double spend reopened every one
// of its sources, up to 120 validated outputs, and the next aggregation chose
// the same outputs again: a spend this node had marked invalid still won at
// the proxy. the wallet now leaves out an output that a stored spend still
// holds, and a rejection reopens at most the one source it names. a
// payment leaves such an output out the same way (free-output.test.js), and
// one of an nft picks its fee outputs past it.

const output = (transaction, position = 0) => ({
    transaction_id : transaction.transaction_id,
    output_position: position
});

describe('the free output filter', () => {
    test('leaves out an output whose spend validates, even marked invalid, and keeps one whose spend is proven invalid', {timeout: 30000}, async t => {
        const {funding, input, store, refresh, markInvalid, consensus} = await setup(t);
        t.mock.method(console, 'log', () => {});
        const fee   = config.TRANSACTION_FEE_PROXY;
        const left  = await refresh([input(funding)]);
        const split = input(funding, 1).amount - fee;
        const right = await store([input(funding, 1)], [Math.floor(split / 2), split - Math.floor(split / 2)]);
        // the node marked both spends invalid: the first validates (the
        // proxy picks it as the winner), the second spends more than it has
        const winner = await refresh([input(left)]);
        await markInvalid(winner);
        const overspend = await refresh([input(right)], 1);
        await markInvalid(overspend);

        const free = output(right, 1);
        const kept = await consensus.createFreeOutputFilter()([output(left), output(right), free]);
        assert.deepEqual(kept, [output(right), free]);
        // the one that validates goes to a peer vote, the overspend does not
        assert.deepEqual(consensus.getRedecisionList().map(entry => [entry.transaction_id, entry.reason]), [[winner.transaction_id, 'wallet']]);
    });

    test('validates each spend at most once each way across the pages of one payment', {timeout: 30000}, async t => {
        const {funding, input, refresh, markInvalid, consensus} = await setup(t);
        t.mock.method(console, 'log', () => {});
        const winner = await refresh([input(funding), input(funding, 1)]);
        await markInvalid(winner);
        const validate = t.mock.method(consensus, '_validateTransaction');
        const filter   = consensus.createFreeOutputFilter();
        assert.deepEqual(await filter([output(funding)]), []);
        assert.deepEqual(await filter([output(funding, 1)]), []);
        // once as this node ranks spends, once with finality set aside: it
        // is stored rejected
        const blind = call => !!call.arguments[2]?.finalityBlind;
        assert.deepEqual(validate.mock.calls.map(call => [call.arguments[0], blind(call)]), [[winner.transaction_id, false], [winner.transaction_id, true]]);
        // a new payment checks again; the winner is pending now, under a
        // peer vote, and it is checked only as this node ranks spends
        await consensus.createFreeOutputFilter()([output(funding)]);
        assert.equal(validate.mock.callCount(), 3);
        assert.equal(blind(validate.mock.calls[2]), false);
    });

    // a validator over spenders by output, with given verdicts. every spend
    // is stored pending and was seen in time, but those named in rejected,
    // which this node stored as rejected, and those named in final, stored
    // final
    function stubbed(t, spenders, verdict, rejected = [], final = []) {
        const consensus = new WalletTransactionConsensus();
        t.mock.method(console, 'log', () => {});
        t.mock.method(consensus, '_readSpendStanding', async ids => new Map(ids.map(id => [id, {
            final    : final.includes(id),
            rejected : rejected.includes(id),
            firstSeen: Math.floor(Date.now() / 1000),
            date     : Math.floor(Date.now() / 1000)
        }])));
        t.mock.method(consensus, '_lookupSpenders', async inputs => {
            const byOutput = {};
            for (const input of inputs) {
                const key = `${input.output_transaction_id}:${input.output_position}`;
                if (spenders[key]) {
                    byOutput[key] = spenders[key].map(id => ({transaction_id: id, ...input}));
                }
            }
            return byOutput;
        });
        const validate = t.mock.method(consensus, '_validateTransaction', verdict);
        return {consensus, validate};
    }

    const outputs = ['a', 'b', 'c'].map(id => ({transaction_id: id, output_position: 0}));

    test('leaves out an output when a spend cannot be proven invalid: a missing history or a future date', async t => {
        const {consensus} = stubbed(t, {'a:0': ['unknown'], 'b:0': ['future'], 'c:0': ['bad', 'double']}, async id => {
            throw {
                unknown: {cause: 'peer_error', transaction_id_fail: 'elsewhere'},
                future : {cause: 'transaction_invalid', transaction_id_fail: id, message: 'transaction_date_invalid'},
                bad    : {cause: 'transaction_invalid_amount', transaction_id_fail: id},
                double : {cause: 'transaction_double_spend', transaction_id_fail: id}
            }[id];
        }, ['unknown', 'future', 'bad', 'double']);
        assert.deepEqual(await consensus.createFreeOutputFilter()(outputs), [outputs[2]]);
    });

    test('leaves out an output while a spend proven invalid is still undecided here: pending, final, or at a peer vote', async t => {
        const four = [...outputs, {transaction_id: 'd', output_position: 0}];
        const {consensus} = stubbed(t, {'a:0': ['pending'], 'b:0': ['final'], 'c:0': ['voted'], 'd:0': ['settled']}, async id => {
            throw {cause: 'transaction_double_spend', transaction_id_fail: id};
        }, ['voted', 'settled'], ['final']);
        // a vote under way, its spend still stored as rejected
        consensus._redecisions = new Map([['voted', {transaction_id: 'voted', state: 'pending', demoted: [], started_at: Date.now(), finished_at: null}]]);
        assert.deepEqual(await consensus.createFreeOutputFilter()(four), [four[3]]);
        // the vote ends with the spend rejected: the output is free
        consensus._redecisions.get('voted').state = 'rejected';
        assert.deepEqual(await consensus.createFreeOutputFilter()(four), four.slice(2));
    });

    test('checks spends, both ways, for one TRANSACTION_TIME_LIMIT_PROXY in all, then leaves out the outputs it did not reach', async t => {
        spendRules(t);
        let clock = Date.now();
        t.mock.method(Date, 'now', () => clock);
        const {consensus, validate} = stubbed(t, {'a:0': ['first'], 'b:0': ['second'], 'c:0': ['third']}, async id => {
            clock += config.TRANSACTION_TIME_LIMIT_PROXY * 0.4;
            throw {cause: 'transaction_double_spend', transaction_id_fail: id};
        }, ['first', 'second', 'third']);
        // first: disproved both ways; second: as this node ranks spends
        // only, then the time is up
        assert.deepEqual(await consensus.createFreeOutputFilter()(outputs), outputs.slice(0, 1));
        assert.deepEqual(validate.mock.calls.map(call => call.arguments[0]), ['first', 'first', 'second']);
    });

    test('leaves out an output whose earlier spend this node rejected for a later final one, and sends that spend to a peer vote', async t => {
        spendRules(t);
        // the Dec 8 outputs: the spend that a final spend here beats
        // validates once finality here is set aside
        const {consensus} = stubbed(t, {'a:0': ['earlier'], 'b:0': ['other']}, async (id, nodeID, options) => {
            if (id === 'other' || !options?.finalityBlind) {
                throw {cause: 'transaction_double_spend', transaction_id_fail: id};
            }
        }, ['earlier', 'other']);
        const redecide = t.mock.method(consensus, 'redecideSpend', async () => 'started');
        assert.deepEqual(await consensus.createFreeOutputFilter()(outputs), outputs.slice(1));
        assert.deepEqual(redecide.mock.calls.map(call => call.arguments), [['earlier', {output: {output_transaction_id: 'a', output_position: 0}, reason: 'wallet'}]]);
    });

    test('leaves out an output a proxy refused a payment of this run, though no stored spend holds it', async t => {
        const {consensus} = stubbed(t, {}, async () => {});
        wallet._proxyHeldOutputs.add('b_0');
        t.after(() => wallet._proxyHeldOutputs.delete('b_0'));
        assert.deepEqual(await consensus.createFreeOutputFilter()(outputs), [outputs[0], outputs[2]]);
    });

    test('leaves out every output when the spenders cannot be looked up', async t => {
        const {consensus, validate} = stubbed(t, {}, async () => {});
        consensus._lookupSpenders.mock.mockImplementation(async () => {
            throw {cause: 'peer_error', transaction_id_fail: null};
        });
        assert.deepEqual(await consensus.createFreeOutputFilter()(outputs), []);
        assert.equal(validate.mock.callCount(), 0);
    });
});

// an aggregation of 120 inputs and the transaction that spends it
const SOURCES      = _.times(120, i => `source${i}`);
const TRANSACTIONS = [
    {
        transaction_id        : 'refresh',
        transaction_input_list: SOURCES.map(id => ({output_transaction_id: id, output_position: 0}))
    },
    {
        transaction_id        : 'aggregate',
        transaction_input_list: [{output_transaction_id: 'refresh', output_position: 0}]
    }
];
const rejected     = data => ({error: 'transaction_proxy_rejected', data, transaction_list: TRANSACTIONS});

describe('a rejected payment', () => {
    test('reopens only a source the rejection names as failing', () => {
        const doubleSpend = {cause: 'transaction_double_spend', transaction_input_double_spend: {output_transaction_id: 'source6', output_position: 0}};
        assert.equal(sourceToRecheck(rejected({...doubleSpend, transaction_id_fail: 'refresh'})), null);
        assert.equal(sourceToRecheck(rejected({...doubleSpend, transaction_id_fail: 'source6'})), 'source6');
        assert.equal(sourceToRecheck(rejected({cause: 'transaction_invalid', transaction_id_fail: 'source7', message: 'invalid input date'})), 'source7');
        // an ancestor or a stranger is not this payment's to reopen
        assert.equal(sourceToRecheck(rejected({cause: 'transaction_invalid', transaction_id_fail: 'elsewhere'})), null);
        assert.equal(sourceToRecheck(rejected({cause: 'peer_error', transaction_id_fail: 'source6'})), null);
        assert.equal(sourceToRecheck({error: 'transaction_invalid', transaction_list: TRANSACTIONS}), null);
        assert.equal(sourceToRecheck({error: 'proxy_not_found'}), null);
        assert.equal(sourceToRecheck(undefined), null);
    });

    test('names the output a proxy holds spent when the double spend is the payment\'s own', () => {
        const source6 = {output_transaction_id: 'source6', output_position: 0};
        assert.deepEqual(proxyHeldOutput(rejected({cause: 'transaction_double_spend', transaction_id_fail: 'refresh', transaction_input_double_spend: source6})), source6);
        // a source failed, not the payment: sourceToRecheck's
        assert.equal(proxyHeldOutput(rejected({cause: 'transaction_double_spend', transaction_id_fail: 'source6', transaction_input_double_spend: source6})), null);
        // the payment does not spend the output named
        assert.equal(proxyHeldOutput(rejected({cause: 'transaction_double_spend', transaction_id_fail: 'aggregate', transaction_input_double_spend: source6})), null);
        assert.equal(proxyHeldOutput(rejected({cause: 'transaction_double_spend', transaction_id_fail: 'refresh'})), null);
        assert.equal(proxyHeldOutput(rejected({cause: 'transaction_invalid', transaction_id_fail: 'refresh', transaction_input_double_spend: source6})), null);
        assert.equal(proxyHeldOutput({error: 'proxy_not_found'}), null);
        assert.equal(proxyHeldOutput(undefined), null);
    });

    for (const [name, failure, reopened, synced, held] of [
        ['a double spend of the aggregation itself', rejected({cause: 'transaction_double_spend', transaction_id_fail: 'refresh', transaction_input_double_spend: {output_transaction_id: 'source6', output_position: 0}}), [], 1, [{output_transaction_id: 'source6', output_position: 0}]],
        ['an invalid source', rejected({cause: 'transaction_invalid', transaction_id_fail: 'source6', message: 'invalid input date'}), ['source6'], 1, []],
        ['an aggregation that fails its own check after the proxy took it', {error: 'transaction_invalid', transaction_list: TRANSACTIONS}, [], 0, []],
        ['no proxy', {error: 'proxy_not_found'}, [], 0, []]
    ]) {
        test(`${name} reopens ${reopened.length ? reopened.join(', ') : 'no source'}${held.length ? ', and holds the output spent' : ''}`, async t => {
            const reset   = t.mock.method(wallet, 'resetValidation', async () => {});
            const sync    = t.mock.method(wallet, 'syncWalletTransactions', async () => {});
            const update  = t.mock.method(wallet, '_doWalletUpdate', () => {});
            const hint    = t.mock.method(wallet, '_onProxyHeldOutput', async () => {});
            t.mock.method(peer, 'transactionSend', () => {});
            t.mock.getter(network, 'registeredClients', () => []);
            await assert.rejects(wallet.processTransaction(() => Promise.reject(failure)), error => error === failure);
            assert.deepEqual(reset.mock.calls.map(call => call.arguments[0]), reopened.length ? [reopened] : []);
            assert.equal(update.mock.callCount(), reopened.length ? 1 : 0);
            assert.equal(sync.mock.callCount(), synced);
            assert.deepEqual(hint.mock.calls.map(call => call.arguments[0]), held);
        });
    }

    for (const [stored, asked] of [[[], 1], [['a-spend'], 0]]) {
        test(`an output a proxy holds spent stays out this run, its spends are settled again, and ${asked ? 'with none stored the peers are asked for theirs' : 'with one stored no peer is asked'}`, async t => {
            const held    = {output_transaction_id: 'held-source', output_position: 2};
            t.after(() => wallet._proxyHeldOutputs.delete('held-source_2'));
            t.mock.method(console, 'log', () => {});
            const resolve = t.mock.method(walletTransactionConsensus, 'resolveOutput', async () => ({winner: null, needed: false, undecided: false, spender_list: stored}));
            const request = t.mock.method(peer, 'transactionOutputSpendRequest', async () => ({transaction_list: []}));
            await wallet._onProxyHeldOutput(held);
            assert.equal(wallet.isProxyHeldOutput(held), true);
            assert.deepEqual(resolve.mock.calls.map(call => call.arguments), [[held, {reason: 'proxy'}]]);
            assert.deepEqual(request.mock.calls.map(call => call.arguments), asked ? [['held-source', 2]] : []);
        });
    }
});

describe('the aggregation api', () => {
    const answer = async (t, failure) => {
        t.mock.method(wallet, 'aggregateOutputs', () => Promise.reject(failure));
        t.mock.method(console, 'log', () => {});
        return new Promise(send => aggregation.handler(null, {}, {send}));
    };

    test('answers what the proxy rejected, without the signed transactions', async t => {
        const data = {cause: 'transaction_double_spend', transaction_id_fail: 'refresh', transaction_input_double_spend: {output_transaction_id: 'source6', output_position: 0}};
        assert.deepEqual(await answer(t, rejected(data)), {
            api_status : 'fail',
            api_message: {error: 'transaction_proxy_rejected', data}
        });
    });

    test('answers the wallet\'s own errors as the wallet ui reads them', async t => {
        assert.deepEqual((await answer(t, {error: 'proxy_not_found'})).api_message, {error: 'proxy_not_found'});
        assert.deepEqual((await answer(t, {error: 'aggregation_not_possible'})).api_message, {error: 'aggregation_not_possible'});
        assert.deepEqual((await answer(t, {error: 'insufficient_balance', data: {balance_stable: 0}})).api_message, {
            error: 'insufficient_balance',
            data : {balance_stable: 0}
        });
    });

    test('answers a thrown error with its message, never "(undefined)"', async t => {
        assert.equal((await answer(t, new TypeError('x is not a function'))).api_message, 'unexpected generic api error: (TypeError: x is not a function)');
        assert.equal(walletErrorMessage({error: new Error('could not sign')}), 'unexpected generic api error: (could not sign)');
        assert.equal(walletErrorMessage(undefined), 'unexpected generic api error: (no reason given)');
    });
});

describe('a payment of an nft', () => {
    test('pays its fee with the smallest outputs no stored spend still holds', async t => {
        const KEY     = '1WalletKeyAAAAAAAAAAAAAAAAAAAAAAAA';
        const nft     = {transaction_id: 'nft-parent', output_position: 0, amount: 1};
        const free    = ['held', 'clear', 'undecided', 'contested', 'large'].map((id, i) => ({
            transaction_id : id,
            output_position: 0,
            amount         : id === 'large' ? 5000 : 1000 + i
        }));
        const spenders = {'held:0': ['valid-spend'], 'undecided:0': ['pending-spend'], 'contested:0': ['losing-spend']};
        const restore  = stubRepositories({
            transaction: {
                listTransactionOutput         : async () => [nft],
                getFreeOutput                 : async () => free,
                listCompetingTransactionInputs: async (excludeID, inputs) => inputs.flatMap(input => (spenders[`${input.output_transaction_id}:${input.output_position}`] || [])
                    .map(id => ({transaction_id: id, ...input})))
            }
        });
        t.after(restore);
        t.mock.method(database, 'applyShards', func => Promise.all([func('shard')]).then(lists => [].concat(...lists)));
        t.mock.method(wallet, 'updateTransactionOutputWithAddressInformation', async list => list);
        t.mock.method(console, 'log', () => {});
        const key = wallet.defaultKeyIdentifier;
        wallet.defaultKeyIdentifier = KEY;
        t.after(() => wallet.defaultKeyIdentifier = key);
        const validate = t.mock.method(walletTransactionConsensus, '_validateTransaction', async id => {
            if (id !== 'valid-spend') {
                throw {cause: 'transaction_double_spend', transaction_id_fail: id};
            }
        });
        // seen in time; stored pending, but the losing spend, stored as
        // rejected
        t.mock.method(walletTransactionConsensus, '_readSpendStanding', async ids => new Map(ids.map(id => [id, {
            final: false, rejected: id === 'losing-spend', firstSeen: Math.floor(Date.now() / 1000), date: Math.floor(Date.now() / 1000)
        }])));

        const used = await sendWithData.getTransactionOutputToSpend({
            transaction_data_type       : 'tangled_nft',
            transaction_output_attribute: {parent_transaction_id: nft.transaction_id},
            transaction_output_fee      : {amount: 1500},
            transaction_output_list     : [{amount: 1}]
        });
        // a pending spend holds its output though it is proven invalid; the
        // losing spend, rejected here, holds nothing
        assert.deepEqual(used.map(o => o.transaction_id), ['nft-parent', 'clear', 'contested']);
        // each checked again with finality set aside
        assert.deepEqual(validate.mock.calls.map(call => call.arguments[0]), ['valid-spend', 'pending-spend', 'pending-spend', 'losing-spend', 'losing-spend']);
    });
});

describe('a spend stored as rejected that still validates', () => {
    const keyOf = o => `${o.transaction_id}:${o.output_position}`;

    test('goes to a peer vote once a run, and once confirmed the balance and the free outputs leave out what it spends', {timeout: 30000}, async t => {
        spendRules(t);
        const {main, address, funding, input, refresh, consensus} = await setup(t);
        t.mock.method(console, 'log', () => {});
        const winner = await refresh([input(funding)]);
        // invalidated as the invalidate_transaction api does: the outputs it
        // spent are free again
        await consensus.invalidateTransaction(winner.transaction_id);
        const owner   = address.address_key_identifier;
        const free    = async () => (await main.listFreeOutputPage(owner, {limit: 10})).map(keyOf).sort();
        const balance = () => main.getWalletBalance(owner, true);
        const spent   = keyOf(output(funding));
        const before  = await free();
        const counted = await balance();
        // the node counts the output its stored rejection spends
        assert.ok(before.includes(spent));

        const reset = t.mock.method(consensus, '_reopen');
        assert.deepEqual(await consensus.createFreeOutputFilter()([output(funding)]), []);
        assert.deepEqual(reset.mock.calls.map(call => call.arguments[0]), [[winner.transaction_id]]);

        // the network confirms it: the consensus writes it stable
        await consensus._persistValid(winner.transaction_id, winner);
        const received = winner.transaction_output_list.filter(item => item.address_key_identifier === owner);
        assert.deepEqual(await free(), before.filter(key => key !== spent).concat(received.map(item => keyOf({...item, transaction_id: winner.transaction_id}))).sort());
        assert.equal(await balance(), counted - input(funding).amount + _.sumBy(received, 'amount'));

        // rejected again: not sent back a second time this run
        await consensus.invalidateTransaction(winner.transaction_id);
        assert.deepEqual(await consensus.createFreeOutputFilter()([output(funding)]), []);
        assert.equal(reset.mock.callCount(), 1);
    });

    test('a spend proven invalid, or one not stored as rejected, is not sent back', {timeout: 30000}, async t => {
        const {funding, input, refresh, markInvalid, consensus} = await setup(t);
        t.mock.method(console, 'log', () => {});
        const overspend = await refresh([input(funding)], 1);
        await markInvalid(overspend);
        // pending: the consensus decides it anyway
        await refresh([input(funding, 1)]);
        const redecide = t.mock.method(consensus, 'redecideSpend');
        assert.deepEqual(await consensus.createFreeOutputFilter()([output(funding), output(funding, 1)]), [output(funding)]);
        assert.equal(redecide.mock.callCount(), 0);
    });
});

// Dec 22: 17 outputs a node counted as 17,000 stable were marked unspent
// while a final or pending spend there still spent them (a reset of a
// source, or the startup checkup, frees every output of a transaction). Such
// an output is neither free nor counted until every spend of it is rejected
// here.
describe('an output marked unspent that a stored spend still holds', () => {
    const keyOf = o => `${o.transaction_id}:${o.output_position}`;

    test('counts in no balance and is not free until every spend of it is rejected here', {timeout: 30000}, async t => {
        const {main, address, funding, input, refresh, markInvalid, consensus, update} = await setup(t);
        t.mock.method(console, 'log', () => {});
        const owner  = address.address_key_identifier;
        const amount = input(funding).amount;
        const unmark = () => update('UPDATE transaction_output SET is_spent = 0, spent_date = NULL WHERE transaction_id = ?', funding.transaction_id);
        const state  = async () => ({
            page   : (await main.listFreeOutputPage(owner, {limit: 10})).map(keyOf).sort(),
            all    : (await main.getFreeOutput(owner)).map(keyOf).sort(),
            count  : await main.countWalletFreeOutput(owner),
            balance: await main.getWalletBalance(owner, true)
        });
        const spent   = keyOf(output(funding));
        const base    = await state();
        assert.ok(base.page.includes(spent) && base.all.includes(spent));
        const without = {
            page   : base.page.filter(key => key !== spent),
            all    : base.all.filter(key => key !== spent),
            count  : base.count - 1,
            balance: base.balance - amount
        };

        // a pending spend
        const first = await refresh([input(funding)]);
        await unmark();
        assert.deepEqual(await state(), without);

        // rejected here: free again
        await markInvalid(first);
        await unmark();
        assert.deepEqual(await state(), base);

        // another spend, final here: the output is spent, what it received
        // counts
        const second = await refresh([input(funding)]);
        await consensus._persistValid(second.transaction_id, second);
        await unmark();
        const received = second.transaction_output_list.filter(item => item.address_key_identifier === owner);
        const after    = await state();
        assert.ok(!after.page.includes(spent) && !after.all.includes(spent));
        assert.equal(after.count, without.count + received.length);
        assert.equal(after.balance, without.balance + _.sumBy(received, 'amount'));
    });

    // An aggregation of 95 outputs was ruled a double spend for one of them.
    // The ruling marks its outputs and leaves its inputs status 2, so it
    // still held the others, and they were missing from the balance.
    test('counts again once its spend is ruled a double spend of another output, until that ruling is taken back', {timeout: 30000}, async t => {
        const {main, address, funding, input, refresh, consensus, update} = await setup(t);
        t.mock.method(console, 'log', () => {});
        const owner = address.address_key_identifier;
        const free  = () => update('UPDATE transaction_output SET is_spent = 0, spent_date = NULL WHERE transaction_id = ? AND output_position = 0', funding.transaction_id);
        const kept  = keyOf(output(funding));
        const lost  = keyOf(output(funding, 1));
        const state = async () => ({
            page   : (await main.listFreeOutputPage(owner, {limit: 10})).map(keyOf).sort(),
            all    : (await main.getFreeOutput(owner)).map(keyOf).sort(),
            count  : await main.countWalletFreeOutput(owner),
            balance: await main.getWalletBalance(owner, true),
            address: await main.getAddressBalance(paid, true)
        });
        const {address: paid} = (await main.getFreeOutput(owner)).find(item => keyOf(item) === kept);

        // another payment of the second output is final
        const winner = await refresh([input(funding, 1)]);
        await consensus._persistValid(winner.transaction_id, winner);
        await update('UPDATE transaction_output SET is_spent = 1 WHERE transaction_id = ? AND output_position = 1', funding.transaction_id);
        const base = await state();
        assert.ok(base.page.includes(kept) && !base.page.includes(lost));

        // the aggregation spends both: it holds the first while undecided
        const loser = await refresh([input(funding), input(funding, 1)]);
        await free();
        const held = await state();
        assert.deepEqual(held, {
            page   : base.page.filter(key => key !== kept),
            all    : base.all.filter(key => key !== kept),
            count  : base.count - 1,
            balance: base.balance - input(funding).amount,
            address: base.address - input(funding).amount
        });

        // ruled a double spend of the second: the first is free and counted
        await main.updateTransactionAsDoubleSpend(loser.transaction_id, input(funding, 1));
        await free();
        assert.deepEqual(await state(), base);

        // back to pending: held again
        await main.resetTransaction(loser.transaction_id, 'test');
        await free();
        assert.deepEqual(await state(), held);
    });
});

// an app that keeps its own keys picks its outputs from list_transaction_output,
// signs, and sends through send_transaction. a proxy refused its payment for an
// output already spent on the network; the node listed the output as unspent
// still, and the app paid with it again
describe('an app that pays with its own keys', () => {
    const keyOf = o => `${o.transaction_id}:${o.output_position}`;

    const unspent = (owner, query = {p3: owner, p10: '0'}) =>
        new Promise(send => listOutput.handler(null, {query}, {send})).then(list => list.map(keyOf).sort());

    test('is listed as unspent only the outputs no stored spend holds; every other list is as it was', {timeout: 30000}, async t => {
        const {address, funding, input, refresh, markInvalid, update} = await setup(t);
        t.mock.method(console, 'log', () => {});
        const owner  = address.address_key_identifier;
        const unmark = () => update('UPDATE transaction_output SET is_spent = 0, spent_date = NULL WHERE transaction_id = ?', funding.transaction_id);
        const spent  = keyOf(output(funding));
        const base   = await unspent(owner);
        assert.ok(base.includes(spent));

        const spend = await refresh([input(funding)]);
        await unmark();
        const listed = await unspent(owner);
        assert.ok(!listed.includes(spent) && listed.includes(keyOf(output(funding, 1))));
        // without p10, or asked for one transaction, nothing is left out
        assert.ok((await unspent(owner, {p3: owner})).includes(spent));
        assert.ok((await unspent(owner, {p0: funding.transaction_id})).includes(spent));

        await markInvalid(spend);
        await unmark();
        assert.deepEqual(await unspent(owner), base);
    });

    // a proxy that refuses: the api's answer to a payment, for a refusal
    const refusing = t => {
        t.mock.method(console, 'log', () => {});
        t.mock.method(walletUtils, 'verifyTransaction', async () => [true]);
        t.mock.method(network, 'getNodeSocket', () => ({nodeID: 'proxy'}));
        const proxy = t.mock.method(peer, 'transactionProxy', () => {});
        return (payment, refusal) => {
            proxy.mock.mockImplementation(() => Promise.reject(refusal));
            return new Promise(send => sendSigned.handler(null, {method: 'POST', body: {p0: [payment]}}, {send}));
        };
    };

    test('is not listed an output a proxy refused its payment for, though this node stores no spend of it', {timeout: 30000}, async t => {
        const {address, funding} = await setup(t);
        const owner   = address.address_key_identifier;
        const refused = {output_transaction_id: funding.transaction_id, output_position: 0};
        t.after(() => wallet._proxyHeldOutputs.delete(`${funding.transaction_id}_0`));
        const resolve = t.mock.method(walletTransactionConsensus, 'resolveOutput', async () => ({spender_list: []}));
        const request = t.mock.method(peer, 'transactionOutputSpendRequest', async () => ({transaction_list: []}));
        const payment = {transaction_id: 'payment', node_id_proxy: 'proxy', transaction_input_list: [refused]};
        const base    = await unspent(owner);
        assert.deepEqual(await refusing(t)(payment, {
            error: 'transaction_proxy_rejected',
            data : {cause: 'transaction_double_spend', transaction_id_fail: 'payment', transaction_input_double_spend: refused}
        }), {api_status: 'fail', api_message: 'transaction_proxy_rejected'});
        assert.deepEqual(await unspent(owner), base.filter(key => key !== keyOf(output(funding))));
        // settled as the wallet settles its own: the peers are asked for the spend
        await new Promise(setImmediate);
        assert.deepEqual(resolve.mock.calls.map(call => call.arguments), [[refused, {reason: 'proxy'}]]);
        assert.deepEqual(request.mock.calls.map(call => call.arguments), [[funding.transaction_id, 0]]);
    });

    test('keeps its outputs when its payment is refused for another reason', async t => {
        const send  = refusing(t);
        const hold  = t.mock.method(wallet, '_onProxyHeldOutput', async () => {});
        const reset = t.mock.method(wallet, 'resetValidation', async () => {});
        t.mock.method(wallet, '_doWalletUpdate', () => {});
        const payment = {transaction_id: 'payment', node_id_proxy: 'proxy', transaction_input_list: [{output_transaction_id: 'source', output_position: 0}]};
        for (const refusal of [
            {error: 'proxy_time_limit_exceed'},
            {error: 'proxy_network_error'},
            {error: 'transaction_proxy_rejected', data: {cause: 'peer_error', transaction_id_fail: 'source'}},
            'proxy_unavailable'
        ]) {
            assert.deepEqual(await send(payment, refusal), {api_status: 'fail', api_message: refusal.error || refusal});
        }
        assert.equal(hold.mock.callCount(), 0);
        assert.equal(reset.mock.callCount(), 0);
        // a source the proxy finds invalid is checked again, as for the wallet's own
        await send(payment, {error: 'transaction_proxy_rejected', data: {cause: 'transaction_invalid', transaction_id_fail: 'source'}});
        assert.deepEqual(reset.mock.calls.map(call => call.arguments[0]), [['source']]);
    });
});

describe('the held output check', () => {
    test('reads every page of free outputs and sends a spend stored as rejected that validates to a peer vote', async t => {
        const KEY      = '1WalletKeyAAAAAAAAAAAAAAAAAAAAAAAA';
        const list     = _.times(300, i => ({transaction_id: `free${String(i).padStart(4, '0')}`, output_position: 0, amount: 1000 + i}));
        const spenders = {'free0299:0': ['stale-spend'], 'free0005:0': ['pending-spend']};
        const restore  = stubRepositories({
            transaction: {
                listFreeOutputPage            : async (key, {descending, after, limit}) => {
                    const order = descending ? (a, b) => compareOutput(b, a) : compareOutput;
                    return list.slice().sort(order).filter(o => !after || order(o, after) > 0).slice(0, limit);
                },
                listCompetingTransactionInputs: async (excludeID, inputs) => inputs.flatMap(input => (spenders[`${input.output_transaction_id}:${input.output_position}`] || [])
                    .map(id => ({transaction_id: id, ...input})))
            }
        });
        t.after(restore);
        t.mock.method(database, 'applyShards', func => Promise.all([func('shard')]).then(lists => [].concat(...lists)));
        t.mock.method(console, 'log', () => {});
        const key = wallet.defaultKeyIdentifier;
        wallet.defaultKeyIdentifier = KEY;
        t.after(() => wallet.defaultKeyIdentifier = key);
        spendRules(t);
        t.mock.method(walletTransactionConsensus, '_validateTransaction', async () => {});
        t.mock.method(walletTransactionConsensus, '_readSpendStanding', async ids => new Map(ids.map(id => [id, {
            final: false, rejected: id === 'stale-spend', firstSeen: Math.floor(Date.now() / 1000), date: Math.floor(Date.now() / 1000)
        }])));
        const redecide = t.mock.method(walletTransactionConsensus, 'redecideSpend', async () => 'started');
        await wallet._doHeldOutputCheck();
        assert.deepEqual(redecide.mock.calls.map(call => call.arguments[0]), ['stale-spend']);
    });
});
