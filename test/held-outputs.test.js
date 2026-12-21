import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import {setup} from './consensus-fixture';
import {stubRepositories} from './helper';
import config from '../core/config/config';
import console from '../core/console';
import database from '../database/database';
import wallet, {sourceToRecheck} from '../core/wallet/wallet';
import walletTransactionConsensus, {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';
import peer from '../net/peer';
import aggregation from '../api/kC5N9Tz06b2rA4Pg/index';
import sendWithData from '../api/XQmpDjEVF691r2gX/index';
import {walletErrorMessage} from '../api/api-error';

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
    });

    test('validates each spend once across the pages of one payment', {timeout: 30000}, async t => {
        const {funding, input, refresh, markInvalid, consensus} = await setup(t);
        t.mock.method(console, 'log', () => {});
        const winner = await refresh([input(funding), input(funding, 1)]);
        await markInvalid(winner);
        const validate = t.mock.method(consensus, '_validateTransaction');
        const filter   = consensus.createFreeOutputFilter();
        assert.deepEqual(await filter([output(funding)]), []);
        assert.deepEqual(await filter([output(funding, 1)]), []);
        assert.deepEqual(validate.mock.calls.map(call => call.arguments[0]), [winner.transaction_id]);
        // a new payment checks again
        await consensus.createFreeOutputFilter()([output(funding)]);
        assert.equal(validate.mock.callCount(), 2);
    });

    // a validator over spenders by output, with given verdicts
    function stubbed(t, spenders, verdict) {
        const consensus = new WalletTransactionConsensus();
        t.mock.method(console, 'log', () => {});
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
        });
        assert.deepEqual(await consensus.createFreeOutputFilter()(outputs), [outputs[2]]);
    });

    test('checks spends for one TRANSACTION_TIME_LIMIT_PROXY in all, then leaves out the outputs it did not reach', async t => {
        let clock = 1000000;
        t.mock.method(Date, 'now', () => clock);
        const {consensus, validate} = stubbed(t, {'a:0': ['first'], 'b:0': ['second'], 'c:0': ['third']}, async id => {
            clock += config.TRANSACTION_TIME_LIMIT_PROXY * 0.6;
            throw {cause: 'transaction_double_spend', transaction_id_fail: id};
        });
        assert.deepEqual(await consensus.createFreeOutputFilter()(outputs), outputs.slice(0, 2));
        assert.equal(validate.mock.callCount(), 2);
    });

    test('keeps every output when the spenders cannot be looked up, as before the check', async t => {
        const {consensus, validate} = stubbed(t, {}, async () => {});
        consensus._lookupSpenders.mock.mockImplementation(async () => {
            throw {cause: 'peer_error', transaction_id_fail: null};
        });
        assert.deepEqual(await consensus.createFreeOutputFilter()(outputs), outputs);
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

    for (const [name, failure, reopened, synced] of [
        ['a double spend of the aggregation itself', rejected({cause: 'transaction_double_spend', transaction_id_fail: 'refresh', transaction_input_double_spend: {output_transaction_id: 'source6', output_position: 0}}), [], 1],
        ['an invalid source', rejected({cause: 'transaction_invalid', transaction_id_fail: 'source6', message: 'invalid input date'}), ['source6'], 1],
        ['an aggregation that fails its own check after the proxy took it', {error: 'transaction_invalid', transaction_list: TRANSACTIONS}, [], 0],
        ['no proxy', {error: 'proxy_not_found'}, [], 0]
    ]) {
        test(`${name} reopens ${reopened.length ? reopened.join(', ') : 'no source'}`, async t => {
            const reset   = t.mock.method(wallet, 'resetValidation', async () => {});
            const sync    = t.mock.method(wallet, 'syncWalletTransactions', async () => {});
            const update  = t.mock.method(wallet, '_doWalletUpdate', () => {});
            t.mock.method(peer, 'transactionSend', () => {});
            t.mock.getter(network, 'registeredClients', () => []);
            await assert.rejects(wallet.processTransaction(() => Promise.reject(failure)), error => error === failure);
            assert.deepEqual(reset.mock.calls.map(call => call.arguments[0]), reopened.length ? [reopened] : []);
            assert.equal(update.mock.callCount(), reopened.length ? 1 : 0);
            assert.equal(sync.mock.callCount(), synced);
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
        const free    = ['held', 'clear', 'contested', 'large'].map((id, i) => ({
            transaction_id : id,
            output_position: 0,
            amount         : id === 'large' ? 5000 : 1000 + i
        }));
        const spenders = {'held:0': ['valid-spend'], 'contested:0': ['losing-spend']};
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
            if (id === 'losing-spend') {
                throw {cause: 'transaction_double_spend', transaction_id_fail: id};
            }
        });

        const used = await sendWithData.getTransactionOutputToSpend({
            transaction_data_type       : 'tangled_nft',
            transaction_output_attribute: {parent_transaction_id: nft.transaction_id},
            transaction_output_fee      : {amount: 1500},
            transaction_output_list     : [{amount: 1}]
        });
        assert.deepEqual(used.map(o => o.transaction_id), ['nft-parent', 'clear', 'contested']);
        assert.deepEqual(validate.mock.calls.map(call => call.arguments[0]), ['valid-spend', 'losing-spend']);
    });
});
