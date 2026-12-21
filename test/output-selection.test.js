import {afterEach, beforeEach, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import config from '../core/config/config';
import database from '../database/database';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import {selectOutputs} from '../core/wallet/output-selection';
import {stubRepositories} from './helper';
import {compareOutput} from '../core/wallet/free-output';
import unspentOutputSummary from '../api/FC8ylC617zzn1Gaa/index';
import walletTransactionConsensus from '../core/wallet/wallet-transaction-consensus';
import console from '../core/console';

// which unspent outputs pay a transaction: the fewest that pay it, of those
// the least change, a remainder under the floor into the fee, at most
// TRANSACTION_INPUT_MAX inputs; and the outputs a sender names

const OPTIONS = {
    inputMax : 128,
    changeMin: 1000,
    tryMax   : 100000
};
const outputs = amounts => amounts.map((amount, i) => ({
    transaction_id : `tx${i}`,
    output_position: 0,
    amount
}));
const amounts = selection => _.sortBy(selection.output_list.map(o => o.amount));
const sum     = selection => _.sum(selection.output_list.map(o => o.amount));

describe('the output selection', () => {
    test('one output when one pays it, though smaller ones would pay it exactly', () => {
        const selection = selectOutputs(outputs([70000, 50000, 30000, 20000, 5000]), 55000, OPTIONS);
        assert.deepEqual(amounts(selection), [70000]);
        assert.equal(selection.change, 15000);
        assert.equal(selection.fee_extra, 0);
    });

    test('of the combinations of the fewest outputs, the one that leaves the least', () => {
        // two outputs are the fewest; 61k and 50k leave 20,000, 61k and 30k pay it exactly
        const selection = selectOutputs(outputs([61000, 50000, 40000, 30000, 20000, 10000]), 91000, OPTIONS);
        assert.deepEqual(amounts(selection), [30000, 61000]);
        assert.equal(selection.change, 0);
    });

    test('a remainder smaller than the change floor goes into the fee, never into a dust output', () => {
        const selection = selectOutputs(outputs([100400, 300000]), 100000, OPTIONS);
        assert.deepEqual(amounts(selection), [100400]);
        assert.equal(selection.change, 0);
        assert.equal(selection.fee_extra, 400);
    });

    test('change is either none or at least the floor', () => {
        const list = outputs([7919, 15485, 32452, 49979, 67867, 86028, 104729, 122949, 141650, 160451]);
        for (let amount = 1000; amount < 700000; amount += 3331) {
            const selection = selectOutputs(list, amount, OPTIONS);
            assert.equal(sum(selection), amount + selection.change + selection.fee_extra);
            assert.ok(selection.change === 0 || selection.change >= OPTIONS.changeMin, `change ${selection.change} for ${amount}`);
            assert.ok(selection.fee_extra < OPTIONS.changeMin);
        }
    });

    test('a few million from 1,121 small outputs: one transaction, no aggregation', () => {
        // a wallet whose outputs are all small (5,000 to 25,000) and pays 2,000,000: smallest first runs out of
        // inputs at 128 and asks for aggregation, but fewer than 128 of the larger ones cover it
        const list = outputs(_.times(1121, i => 5000 + (i * 7919) % 20001));
        assert.ok(_.sum(_.sortBy(list.map(o => o.amount)).slice(0, 128)) < 2001000, 'smallest first could not pay it');
        const selection = selectOutputs(list, 2000000 + config.TRANSACTION_FEE_DEFAULT, OPTIONS);
        assert.ok(selection.output_list.length <= OPTIONS.inputMax);
        assert.ok(selection.change === 0 || selection.change >= OPTIONS.changeMin);
        assert.equal(sum(selection), 2001000 + selection.change + selection.fee_extra);
        // no more of them than the fewest that can pay it
        const largest = _.sortBy(list.map(o => o.amount)).reverse();
        let fewest = 0;
        while (_.sum(largest.slice(0, fewest)) < 2001000) {
            fewest++;
        }
        assert.equal(selection.output_list.length, fewest);
    });

    test('after a split, a payment spends one piece, and a big one the output kept whole', () => {
        // a split's 24 pieces of 100,000 and the rest of the balance kept whole as one output
        const list = outputs([..._.times(24, () => 100000), 18900000000]);
        assert.deepEqual(amounts(selectOutputs(list, 51000, OPTIONS)), [100000]);
        assert.deepEqual(amounts(selectOutputs(list, 2001000, OPTIONS)), [18900000000]);
    });

    test('aggregated outputs: one of them, not a mix of the small ones left', () => {
        const list = outputs([5000000, 5000000, ..._.times(40, () => 30000)]);
        assert.deepEqual(amounts(selectOutputs(list, 1001000, OPTIONS)), [5000000]);
    });

    test('a small payment from many small outputs: the fewest, the least over, the remainder into the fee', () => {
        const list      = outputs(_.times(500, i => 5000 + i));
        const selection = selectOutputs(list, 20000, OPTIONS);
        assert.deepEqual(amounts(selection), [5000, 5001, 5002, 5003]);
        assert.equal(selection.change, 0);
        assert.equal(selection.fee_extra, 6);
    });

    test('the search stops at its bound and still answers', () => {
        const list      = outputs(_.times(400, i => 100000 + (i * 104729) % 99991));
        const selection = selectOutputs(list, 12345678, {
            ...OPTIONS,
            tryMax: 50
        });
        assert.ok(sum(selection) >= 12345678);
        assert.ok(selection.output_list.length <= OPTIONS.inputMax);
    });

    test('outputs of the same amount are not tried twice over', () => {
        // 3,000 outputs of one amount and a target none of them reach exactly: the search must end long before its bound
        const list      = outputs(_.times(3000, () => 7000));
        const selection = selectOutputs(list, 50000, {
            ...OPTIONS,
            tryMax: 5000
        });
        assert.deepEqual(amounts(selection), _.times(8, () => 7000));
        assert.equal(selection.change, 6000);
    });

    test('short of the amount: insufficient_balance with the balance', () => {
        assert.throws(() => selectOutputs(outputs([1000, 2000]), 5000, OPTIONS), {
            error: 'insufficient_balance',
            data : {balance_stable: 3000}
        });
    });

    test('covered only by more than the input limit: transaction_input_max_error with the most one transaction can send', () => {
        assert.throws(() => selectOutputs(outputs(_.times(200, () => 1000)), 150000, OPTIONS), {
            error: 'transaction_input_max_error',
            data : {amount_max: 128000}
        });
    });
});

describe('the wallet\'s send', () => {
    const KEY = '1WalletKeyAAAAAAAAAAAAAAAAAAAAAAAA';
    let restore, saved, signed;
    const freeOutput = (amount, i) => ({
        transaction_id        : `tx${i}`,
        output_position       : 0,
        transaction_date      : 1700000000,
        shard_id              : 'shard',
        address_base          : `base${i}`,
        address_version       : '0a0',
        address_key_identifier: KEY,
        address_position      : i,
        amount
    });
    const send = (free, amount, srcOutputs = null) => {
        // listFreeOutputPage over the list: in amount order, after the cursor, at most limit
        restore = stubRepositories({
            transaction: {
                listFreeOutputPage            : (key, {descending, after, limit}) => {
                    const order = descending ? (a, b) => compareOutput(b, a) : compareOutput;
                    return Promise.resolve(free.slice().sort(order).filter(o => !after || order(o, after) > 0).slice(0, limit));
                },
                listCompetingTransactionInputs: async () => []
            }
        });
        return wallet.addTransaction([
            {
                address_base          : '1Payee',
                address_version       : '0a0',
                address_key_identifier: '1Payee',
                amount
            }
        ], {
            fee_type: 'transaction_fee_default',
            amount  : 1000
        }, srcOutputs);
    };

    beforeEach(() => {
        saved = _.pick(wallet, [
            'processTransaction',
            'updateTransactionOutputWithAddressInformation',
            'getActiveWalletKey',
            'getDefaultActiveWallet',
            'signAndStoreTransaction',
            'defaultKeyIdentifier'
        ]);
        saved.applyShards       = database.applyShards;
        saved.derivePrivateKey  = walletUtils.derivePrivateKey;
        signed                  = null;
        wallet.defaultKeyIdentifier                         = KEY;
        wallet.processTransaction                           = run => run();
        wallet.updateTransactionOutputWithAddressInformation = list => Promise.resolve(list);
        wallet.getActiveWalletKey                           = () => 'key';
        wallet.getDefaultActiveWallet                       = () => 'wallet-1';
        wallet.signAndStoreTransaction                      = (srcInputs, dstOutputs, outputFee) => (signed = {
            srcInputs,
            dstOutputs,
            outputFee
        }, Promise.resolve([]));
        database.applyShards                                = func => Promise.all([func('shard')]).then(lists => [].concat(...lists));
        walletUtils.derivePrivateKey                        = () => Buffer.alloc(32);
    });
    afterEach(() => {
        restore && restore();
        restore = null;
        database.applyShards         = saved.applyShards;
        walletUtils.derivePrivateKey = saved.derivePrivateKey;
        delete saved.applyShards;
        delete saved.derivePrivateKey;
        Object.assign(wallet, saved);
    });

    test('spends the fewest outputs, of those the one that leaves the least: not the smallest first', async() => {
        // 49,000 and the 1,000 fee: 50,000 pays it exactly
        await send([1000, 2000, 3000, 50000, 99000].map(freeOutput), 49000);
        assert.deepEqual(signed.srcInputs.map(i => i.amount), [50000]);
        assert.equal(signed.dstOutputs.length, 1, 'no change output');
        assert.equal(signed.outputFee.amount, 1000);
    });

    test('one output and its change, though three smaller ones would pay it exactly', async() => {
        await send([1000, 2000, 47000, 60000].map(freeOutput), 49000);
        assert.deepEqual(signed.srcInputs.map(i => i.amount), [60000]);
        assert.equal(signed.dstOutputs[1].amount, 10000);
        assert.equal(signed.outputFee.amount, 1000);
    });

    test('a remainder under the floor is added to the fee, and no change output is made', async() => {
        await send([50300, 99000].map(freeOutput), 49000);
        assert.deepEqual(signed.srcInputs.map(i => i.amount), [50300]);
        assert.equal(signed.dstOutputs.length, 1);
        assert.equal(signed.outputFee.amount, 1300);
    });

    test('change at or over the floor comes back to the wallet', async() => {
        await send([60000].map(freeOutput), 49000);
        assert.equal(signed.dstOutputs.length, 2);
        assert.equal(signed.dstOutputs[1].amount, 10000);
        assert.equal(signed.dstOutputs[1].address_key_identifier, KEY);
        assert.equal(signed.outputFee.amount, 1000);
    });

    // a wallet of many small outputs: listFreeOutputPage over a list sorted
    // once, each page found by a binary search, and how many outputs were read
    const pager = (free, read = {count: 0}) => {
        const ascending  = free.slice().sort(compareOutput);
        const firstAfter = (order, list, after) => {
            let low  = 0;
            let high = list.length;
            while (low < high) {
                const middle = (low + high) >> 1;
                if (order(list[middle], after) > 0) {
                    high = middle;
                }
                else {
                    low = middle + 1;
                }
            }
            return low;
        };
        let descending;
        return (key, {descending: down, after, limit}) => {
            const list  = down ? (descending = descending || ascending.slice().reverse()) : ascending;
            const order = down ? (a, b) => compareOutput(b, a) : compareOutput;
            const start = after ? firstAfter(order, list, after) : 0;
            const page  = list.slice(start, start + limit);
            read.count += page.length;
            return Promise.resolve(page);
        };
    };
    const sendMany = (free, amount) => {
        const read = {count: 0};
        restore    = stubRepositories({
            transaction: {
                listFreeOutputPage            : pager(free, read),
                listCompetingTransactionInputs: async () => []
            }
        });
        return wallet.addTransaction([
            {
                address_base          : '1Payee',
                address_version       : '0a0',
                address_key_identifier: '1Payee',
                amount
            }
        ], {
            fee_type: 'transaction_fee_default',
            amount  : 1000
        }).then(() => read, e => Promise.reject({
            ...e,
            read
        }));
    };

    test('400,000 small outputs: a payment their 128 smallest cannot cover goes in one transaction, without aggregating', async() => {
        // 399,872 of 1,000 and 128 of 20,000: the 128 smallest hold 128,000,
        // the payment and its fee 1,001,000. 51 outputs pay it, 50 of 20,000
        // and one of 1,000 exactly
        const free = [];
        for (let i = 0; i < 400000; i++) {
            free.push(freeOutput(i < 128 ? 20000 : 1000, i));
        }
        const read = await sendMany(free, 1000000);
        assert.equal(signed.srcInputs.length, 51);
        assert.ok(signed.srcInputs.length <= config.TRANSACTION_INPUT_MAX);
        assert.equal(_.sum(signed.srcInputs.map(i => i.amount)), 1001000);
        assert.deepEqual(_.countBy(signed.srcInputs.map(i => i.amount)), {
            1000 : 1,
            20000: 50
        });
        assert.equal(signed.dstOutputs.length, 1, 'no change output');
        assert.equal(signed.outputFee.amount, 1000);
        // only the outputs the choice is made from are read, not 400,000
        assert.ok(read.count < 2000, `read ${read.count}`);
    });

    test('400,000 small outputs: a payment of millions spends one large output', async() => {
        // 399,990 of 1,000 and 10 of 5,000,000: 2,000,000 and its fee from one
        const free = [];
        for (let i = 0; i < 400000; i++) {
            free.push(freeOutput(i < 10 ? 5000000 : 1000, i));
        }
        await sendMany(free, 2000000);
        assert.deepEqual(signed.srcInputs.map(i => i.amount), [5000000]);
        assert.equal(signed.dstOutputs[1].amount, 2999000);
        assert.equal(signed.outputFee.amount, 1000);
    });

    test('400,000 small outputs: a payment no 128 of them cover is refused, with the most one transaction can send', async() => {
        // 400,000 of 1,000 hold 400,000,000, but 128 of them only 128,000
        const free = [];
        for (let i = 0; i < 400000; i++) {
            free.push(freeOutput(1000, i));
        }
        await assert.rejects(sendMany(free, 200000), e => {
            assert.equal(e.error, 'transaction_input_max_error');
            assert.equal(e.data.amount_max, config.TRANSACTION_INPUT_MAX * 1000);
            return true;
        });
        assert.equal(signed, null, 'nothing signed');
    });

    // get_unspent_output_summary: what the wallet page shows as the largest
    // single payment
    // spenders: the ids of the stored spends of an output, by
    // "transaction_id:output_position"
    const summary = (free, spenders = {}) => {
        restore = stubRepositories({
            transaction: {
                countWalletFreeOutput         : () => Promise.resolve(free.length),
                listFreeOutputPage            : pager(free),
                listCompetingTransactionInputs: async (excludeID, inputs) => inputs.flatMap(input => (spenders[`${input.output_transaction_id}:${input.output_position}`] || [])
                    .map(id => ({transaction_id: id, ...input})))
            }
        });
        return new Promise(resolve => unspentOutputSummary.handler(null, null, {send: resolve}));
    };

    test('the unspent output summary: the most one payment sends is the 128 largest free outputs, not the 128 smallest', async() => {
        const free = [];
        for (let i = 0; i < 400000; i++) {
            free.push(freeOutput(i < 128 ? 20000 : 1000, i));
        }
        assert.deepEqual(await summary(free), {
            transaction_output_count: 400000,
            transaction_max_amount  : 128 * 20000
        });
        // a payment of that, its fee included, goes in one transaction
        await sendMany(free, 128 * 20000 - 1000);
        assert.equal(signed.srcInputs.length, 128);
        // a millix more is refused, with the same amount
        await assert.rejects(sendMany(free, 128 * 20000 - 999), e => e.error === 'transaction_input_max_error' && e.data.amount_max === 128 * 20000);
    });

    test('the unspent output summary: fewer outputs than one transaction holds, all of them', async() => {
        assert.deepEqual(await summary([3000, 50300, 2000].map(freeOutput)), {
            transaction_output_count: 3,
            transaction_max_amount  : 55300
        });
        assert.deepEqual(await summary([]), {
            transaction_output_count: 0,
            transaction_max_amount  : 0
        });
    });

    test('the unspent output summary leaves out an output a stored spend still holds, as a payment does', async t => {
        t.mock.method(walletTransactionConsensus, '_validateTransaction', async () => {});
        // stored pending, seen in time
        t.mock.method(walletTransactionConsensus, '_readSpendStanding', async ids => new Map(ids.map(id => [id, {
            final: false, rejected: false, firstSeen: Math.floor(Date.now() / 1000), date: Math.floor(Date.now() / 1000)
        }])));
        t.mock.method(console, 'log', () => {});
        const free = [3000, 50300, 2000].map(freeOutput);
        assert.deepEqual(await summary(free, {[`${free[1].transaction_id}:${free[1].output_position}`]: ['valid-spend']}), {
            transaction_output_count: 3,
            transaction_max_amount  : 5000
        });
    });

    test('outputs the caller names are spent as before: smallest first until covered, change kept whatever its size', async() => {
        const named = [3000, 50300, 2000].map(freeOutput);
        await send([], 2000, named);
        assert.deepEqual(signed.srcInputs.map(i => i.amount), [2000, 3000]);
        assert.equal(signed.dstOutputs[1].amount, 2000);
        assert.equal(signed.outputFee.amount, 1000);
    });
});
