import {afterEach, beforeEach, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import config from '../core/config/config';
import database from '../database/database';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import walletTransactionConsensus from '../core/wallet/wallet-transaction-consensus';
import console from '../core/console';
import {selectOutputs} from '../core/wallet/output-selection';
import {compareOutput, FreeOutputCursor, outputsForAggregation, outputsForSpend} from '../core/wallet/free-output';
import {spendRules, stubRepositories} from './helper';

// a spend and an aggregation read only the free outputs they can use, and
// choose from them exactly what they choose from every free output: on
// wallets of thousands of outputs, many of one amount, some kept back by the
// spend cache, for amounts from one output's worth to more than the wallet
// holds

const KEY      = '1WalletKeyAAAAAAAAAAAAAAAAAAAAAAAA';
const SELECTED = {
    inputMax : config.TRANSACTION_INPUT_MAX,
    changeMin: config.WALLET_TRANSACTION_CHANGE_MIN,
    tryMax   : config.WALLET_TRANSACTION_SELECTION_TRY_MAX
};

// a seeded random number in [0, 1)
function random(seed) {
    let state = seed;
    return () => {
        state = (state * 1103515245 + 12345) % 2147483648;
        return state / 2147483648;
    };
}

function freeOutput(amount, i) {
    return {
        transaction_id        : `tx${String(i % 977).padStart(4, '0')}${String(i).padStart(6, '0')}`,
        output_position       : i % 5,
        transaction_date      : 1700000000,
        shard_id              : 'shard',
        address               : `base${i % 50}0a0${KEY}`,
        address_base          : `base${i % 50}`,
        address_version       : '0a0',
        address_key_identifier: KEY,
        address_position      : i % 50,
        amount
    };
}

// the wallets: most of them dust, many of one amount, a few large ones
const WALLETS = {
    'random amounts'         : (() => {
        const next = random(1);
        return _.times(5000, i => freeOutput(1 + Math.floor(next() * 200000), i));
    })(),
    'dust of a few amounts'  : (() => {
        const next = random(2);
        return _.times(20000, i => freeOutput([1000, 2000, 2500, 5000][Math.floor(next() * 4)], i));
    })(),
    'dust and a few large'   : (() => {
        const next = random(3);
        return _.times(20000, i => freeOutput(i % 997 === 0 ? 10000000 + Math.floor(next() * 90000000) : 100 + Math.floor(next() * 900), i));
    })(),
    'one amount'             : _.times(3000, i => freeOutput(7000, i)),
    'tiny, some empty'       : _.times(400, i => freeOutput(i % 9 === 0 ? 0 : 1 + i % 4, i))
};

// listFreeOutputPage over a list
function page(list, {descending, after, limit}) {
    const order = descending ? (a, b) => compareOutput(b, a) : compareOutput;
    return list.slice().sort(order).filter(o => !after || order(o, after) > 0).slice(0, limit);
}

// the spend cache keeps back one output in seven
const spending = output => (output.amount * 31 + output.output_position) % 7 === 3;
const keep     = outputs => Promise.resolve(outputs.filter(o => !spending(o)));

function reader(list) {
    const counted = {rows: 0};
    const open    = (descending, start = null, first = undefined) => new FreeOutputCursor((descending, after, limit) => {
        const rows = page(list, {
            descending,
            after,
            limit
        });
        counted.rows += rows.length;
        return Promise.resolve(rows);
    }, keep, descending, start, first);
    return {
        open,
        counted
    };
}

function choose(outputs, amount) {
    try {
        const selection = selectOutputs(_.orderBy(outputs, ['amount'], ['asc']), amount, SELECTED);
        return {
            ...selection,
            output_list: selection.output_list.map(o => `${o.transaction_id}:${o.output_position}`)
        };
    }
    catch (e) {
        return e;
    }
}

describe('a spend reads only the outputs it can choose', () => {
    for (const [name, list] of Object.entries(WALLETS)) {
        test(`${name} (${list.length} outputs)`, async(t) => {
            const all     = list.filter(o => !spending(o)).sort(compareOutput);
            const total   = _.sum(all.map(o => o.amount));
            const largest = _.sortBy(all.map(o => o.amount)).reverse();
            const amounts = _.uniq([
                1, 1000, 2001, 7000, 20000, 49000, 100000, 250000, 1000001, 5000000,
                largest[0], largest[0] + 1, largest[1] + largest[2] - 1,
                _.sum(largest.slice(0, 3)), _.sum(largest.slice(0, 3)) + 1,
                _.sum(largest.slice(0, SELECTED.inputMax)), _.sum(largest.slice(0, SELECTED.inputMax)) + 1,
                total, total + 1
            ]).filter(amount => amount > 0);
            const read    = [];
            for (const amount of amounts) {
                const {open, counted} = reader(list);
                const bounded         = await outputsForSpend(open, amount, SELECTED.inputMax);
                assert.deepEqual(choose(bounded, amount), choose(all, amount), `the same choice for ${amount}`);
                read.push(`${amount}: ${bounded.length} (${counted.rows} rows)`);
                assert.ok(counted.rows <= list.length * 2 + 1024, `${counted.rows} rows read of ${list.length}`);
            }
            t.diagnostic(`${all.length} free; outputs handed to the selection by amount: ${read.join(', ')}`);
        });
    }

    test('a large payment from a wallet of dust and a few large outputs reads a few pages, not the wallet', async() => {
        const list            = WALLETS['dust and a few large'];
        const {open, counted} = reader(list);
        const bounded         = await outputsForSpend(open, 15000000, SELECTED.inputMax);
        assert.ok(bounded.length < 200, `${bounded.length} outputs`);
        assert.ok(counted.rows < 1000, `${counted.rows} rows read of ${list.length}`);
    });
});

describe('an aggregation reads only the outputs it can use', () => {
    const KEEP = Object.freeze({
        count     : config.WALLET_AGGREGATION_TRANSACTION_INPUT_COUNT,
        feeProxy  : config.TRANSACTION_FEE_PROXY,
        feeDefault: config.TRANSACTION_FEE_DEFAULT
    });

    // aggregateOutputs' choice (core/wallet/wallet.js), from a list
    function aggregate(outputs, {count, countMin, smallerFirst, feeProxy, feeDefault}) {
        if (!outputs.length) {
            return 'insufficient_balance';
        }
        if (outputs.length < countMin) {
            return 'aggregation_not_required';
        }
        outputs = _.orderBy(outputs, ['amount'], [smallerFirst ? 'asc' : 'desc']);
        const used = [];
        let total  = 0;
        let last   = 0;
        let i      = 0;
        for (; i < outputs.length && used.length < count; i++) {
            total += outputs[i].amount;
            last = outputs[i].amount;
            used.push(outputs[i]);
        }
        if (total <= feeProxy) {
            total -= last;
            const required = feeProxy - total + 1;
            for (; i < outputs.length; i++) {
                if (outputs[i].amount < required) {
                    continue;
                }
                total += outputs[i].amount;
                used[used.length - 1] = outputs[i];
            }
        }
        if (total <= feeDefault) {
            return 'aggregation_not_possible';
        }
        return used.map(o => `${o.transaction_id}:${o.output_position}`);
    }

    const wallets = {
        ...WALLETS,
        'dust under the fee, a few larger': _.times(5000, i => freeOutput(i % 1500 === 7 ? 900 + i : 1 + i % 3, i)),
        'fewer than the minimum'          : _.times(30, i => freeOutput(5000 + i, i))
    };
    for (const [name, list] of Object.entries(wallets)) {
        for (const smallerFirst of [true, false]) {
            test(`${name}, ${smallerFirst ? 'smaller' : 'larger'} first`, async(t) => {
                const all = list.filter(o => !spending(o)).sort(compareOutput);
                for (const countMin of [0, 50, 200]) {
                    const options         = {
                        ...KEEP,
                        countMin,
                        smallerFirst
                    };
                    const {open, counted} = reader(list);
                    const bounded         = await outputsForAggregation(open, options);
                    assert.deepEqual(aggregate(bounded, options), aggregate(all, options), `the same choice, at least ${countMin}`);
                    countMin === 50 && t.diagnostic(`${all.length} free, ${bounded.length} handed over, ${counted.rows} rows read`);
                }
            });
        }
    }
});

describe('the wallet\'s aggregation and send read by page', () => {
    let restore, saved, signed;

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
        wallet.updateTransactionOutputWithAddressInformation = list => keep(list);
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

    // spenders: the ids of the stored spends of an output, by
    // "transaction_id:output_position"
    const serve = (list, spenders = {}) => {
        restore = stubRepositories({
            transaction: {
                listFreeOutputPage            : (key, options) => Promise.resolve(page(list, options)),
                listCompetingTransactionInputs: (excludeID, inputs) => Promise.resolve(inputs.flatMap(input => (spenders[`${input.output_transaction_id}:${input.output_position}`] || [])
                    .map(id => ({
                        transaction_id       : id,
                        output_transaction_id: input.output_transaction_id,
                        output_position      : input.output_position
                    }))))
            }
        });
    };
    const run   = start => {
        signed = null;
        return start().then(() => signed, e => e && e.error);
    };
    // the node stored both spends as rejected, seen in time; the one that
    // validates goes to a peer vote
    const rejectedSpends = t => {
        spendRules(t);
        t.mock.method(walletTransactionConsensus, '_readSpendStanding', async ids => new Map(ids.map(id => [id, {
            final: false, rejected: true, firstSeen: Math.floor(Date.now() / 1000), date: Math.floor(Date.now() / 1000)
        }])));
        return t.mock.method(walletTransactionConsensus, 'redecideSpend', async () => 'started');
    };

    test('an aggregation signs what it signs from every free output', async() => {
        for (const list of [WALLETS['dust of a few amounts'], WALLETS['random amounts'], WALLETS['tiny, some empty']]) {
            serve(list);
            const bounded = await run(() => wallet.aggregateOutputs(undefined, 50));
            restore();
            serve([]);
            const whole = await run(() => wallet.aggregateOutputs(list.filter(o => !spending(o)).sort(compareOutput), 50));
            assert.deepEqual(bounded, whole);
        }
    });

    test('an aggregation leaves out an output a stored spend still holds', async t => {
        const list   = WALLETS['dust of a few amounts'];
        const key    = o => `${o.output_transaction_id}:${o.output_position}`;
        serve(list);
        const before = await run(() => wallet.aggregateOutputs());
        restore();
        // the node marked both spends invalid; one validates, one is a
        // double spend
        const [held, freed] = before.srcInputs.slice(3, 5).map(key);
        const validate      = t.mock.method(walletTransactionConsensus, '_validateTransaction', async id => {
            if (id === 'losing-spend') {
                throw {
                    cause              : 'transaction_double_spend',
                    transaction_id_fail: id
                };
            }
        });
        t.mock.method(console, 'log', () => {});
        const redecide = rejectedSpends(t);
        serve(list, {
            [held] : ['valid-spend'],
            [freed]: ['losing-spend']
        });
        const after = await run(() => wallet.aggregateOutputs());
        restore();
        assert.ok(!after.srcInputs.map(key).includes(held));
        assert.ok(after.srcInputs.map(key).includes(freed));
        // each once as this node ranks spends and once with finality set aside
        assert.deepEqual(validate.mock.calls.map(call => call.arguments[0]).sort(), ['losing-spend', 'losing-spend', 'valid-spend', 'valid-spend']);
        assert.deepEqual(redecide.mock.calls.map(call => call.arguments[0]), ['valid-spend']);
        // the same choice as from every free output but the one held
        serve([]);
        const whole = await run(() => wallet.aggregateOutputs(list.filter(o => !spending(o) && `${o.transaction_id}:${o.output_position}` !== held).sort(compareOutput)));
        assert.deepEqual(after, whole);
    });

    const payee = amount => [
        {
            address_base          : '1Payee',
            address_version       : '0a0',
            address_key_identifier: '1Payee',
            amount
        }
    ];
    const fee   = () => ({
        fee_type: 'transaction_fee_default',
        amount  : 1000
    });
    // the node marked both spends invalid; one validates, one is a double
    // spend
    const spends = t => {
        t.mock.method(console, 'log', () => {});
        rejectedSpends(t);
        return t.mock.method(walletTransactionConsensus, '_validateTransaction', async id => {
            if (id === 'losing-spend') {
                throw {
                    cause              : 'transaction_double_spend',
                    transaction_id_fail: id
                };
            }
        });
    };

    test('a send leaves out an output a stored spend still holds', async t => {
        const list   = WALLETS['dust and a few large'];
        const all    = list.filter(o => !spending(o)).sort(compareOutput);
        const key    = o => `${o.output_transaction_id}:${o.output_position}`;
        // more than the largest output: two or more inputs
        const amount = _.last(all).amount + 1;
        serve(list);
        const before = await run(() => wallet.addTransaction(payee(amount), fee()));
        restore();
        assert.ok(before.srcInputs.length >= 2);
        const [held, freed] = before.srcInputs.slice(0, 2).map(key);
        const validate      = spends(t);
        serve(list, {
            [held] : ['valid-spend'],
            [freed]: ['losing-spend']
        });
        const after = await run(() => wallet.addTransaction(payee(amount), fee()));
        restore();
        assert.ok(validate.mock.calls.some(call => call.arguments[0] === 'valid-spend'));
        assert.ok(!after.srcInputs.map(key).includes(held));
        // the same choice as from every free output but the one held
        const expected = choose(all.filter(o => `${o.transaction_id}:${o.output_position}` !== held), amount + 1000);
        assert.deepEqual(after.srcInputs.map(key), expected.output_list);
        assert.equal(after.outputFee.amount, 1000 + expected.fee_extra);
    });

    test('a payment of named outputs is refused before it is signed when a stored spend still holds one', async t => {
        const named = WALLETS['dust and a few large'].filter(o => !spending(o)).slice(0, 3);
        const key   = o => `${o.transaction_id}:${o.output_position}`;
        spends(t);
        serve([], {
            [key(named[0])]: ['valid-spend'],
            [key(named[1])]: ['losing-spend']
        });
        const small = {...fee(), amount: 1};
        await assert.rejects(wallet.addTransaction(payee(1), small, named), {
            error: 'transaction_output_held',
            data : {output_list: [key(named[0])]}
        });
        assert.equal(signed, null);
        // a spend proven invalid holds nothing
        await wallet.addTransaction(payee(1), small, named.slice(1));
        assert.ok(signed.srcInputs.length > 0);
    });

    test('a send signs what it signs from every free output', async() => {
        const list = WALLETS['dust and a few large'];
        const all  = list.filter(o => !spending(o)).sort(compareOutput);
        for (const amount of [5000, 49000, 15000000, 60000000]) {
            serve(list);
            const sent     = await run(() => wallet.addTransaction([
                {
                    address_base          : '1Payee',
                    address_version       : '0a0',
                    address_key_identifier: '1Payee',
                    amount
                }
            ], {
                fee_type: 'transaction_fee_default',
                amount  : 1000
            }));
            restore();
            const expected = choose(all, amount + 1000);
            assert.deepEqual(sent.srcInputs.map(i => `${i.output_transaction_id}:${i.output_position}`), expected.output_list);
            assert.equal(sent.outputFee.amount, 1000 + expected.fee_extra);
            assert.equal(sent.dstOutputs.length, expected.change > 0 ? 2 : 1);
            if (expected.change > 0) {
                // the change goes to the largest output's address
                assert.equal(sent.dstOutputs[1].address_base, _.last(all).address_base);
            }
        }
    });
});
