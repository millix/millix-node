import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';

const source = {output_transaction_id: 'funding', output_position: 0};

function setup(t) {
    const consensus = new WalletTransactionConsensus();
    // Every spend seen in time and none final: under the spend rules too,
    // their dates decide. test/consensus-late-spend.test.js covers the rest.
    consensus._readSpendStanding = async ids => new Map(ids.map(id => [id, {final: false, firstSeen: 0}]));
    const pairs = {};
    for (const id of ['competitor', 'target']) {
        pairs[id] = {
            transaction: {
                transaction_id        : id,
                transaction_date      : id === 'competitor' ? 100 : 200,
                version               : '0a30',
                transaction_input_list: [{...source}]
            },
            stored: {status: 1}
        };
    }

    // A spender may appear in multiple shards. Neither duplicate rows
    // nor their dates should determine the winner.
    const inputs = [
        {...source, transaction_id: 'competitor', transaction_date: 300},
        {...source, transaction_id: 'competitor', transaction_date: 300},
        {...source, transaction_id: 'target', transaction_date: 200}
    ];
    const context = consensus._createValidationContext();
    context.active.add('target');
    const load = t.mock.fn(async id => pairs[id]);
    consensus._loadVerifiedTransaction = load;
    const validate = t.mock.method(consensus, '_validateSpend', async () => {});
    const resolve = () => consensus._getValidInputOnDoubleSpend('funding', 'target', inputs, context, 2);
    return {pairs, inputs, load, validate, resolve, context};
}

test('spend priority uses the verified date and the verified copy of each spender', async t => {
    const {pairs, inputs, load, validate, resolve, context} = setup(t);
    const result = await resolve();
    assert.deepEqual(result, {response_type: 'transaction_valid', data: pairs.competitor.transaction});
    assert.deepEqual(load.mock.calls.map(call => call.arguments[0]), ['competitor', 'target']);
    assert.equal(validate.mock.callCount(), 1);
    assert.deepEqual(validate.mock.calls[0].arguments, [
        'competitor', context, 3, inputs[2]
    ]);
    assert.equal(context.transactions.get('competitor'), pairs.competitor);
    assert.deepEqual(context.active, new Set(['target']));
});

test('equal verified dates use the smaller transaction ID even when a local status says invalid', async t => {
    const {pairs, inputs, validate, resolve} = setup(t);
    inputs.reverse();
    pairs.competitor.transaction.transaction_date = pairs.target.transaction.transaction_date;
    pairs.competitor.stored.status = 3;
    assert.deepEqual(await resolve(), {response_type: 'transaction_valid', data: pairs.competitor.transaction});
    assert.equal(validate.mock.calls[0].arguments[0], 'competitor');
});

test('an earlier target wins despite a backdated index row for a competitor', async t => {
    const {pairs, inputs, resolve} = setup(t);
    pairs.competitor.transaction.transaction_date = 300;
    inputs[0].transaction_date = 100;
    assert.deepEqual(await resolve(), {response_type: 'transaction_valid', data: pairs.target.transaction});
});

test('a verified competitor that fails validation does not displace the target', async t => {
    const {pairs, validate, resolve} = setup(t);
    validate.mock.mockImplementationOnce(async() => Promise.reject({cause: 'transaction_invalid'}));
    assert.deepEqual(await resolve(), {response_type: 'transaction_valid', data: pairs.target.transaction});
    assert.deepEqual(validate.mock.calls.map(call => call.arguments[0]), ['competitor']);
});

for (const [name, change] of [
    ['wrong output', pair => pair.transaction.transaction_input_list[0].output_position = 1],
    ['wrong funding transaction', pair => pair.transaction.transaction_input_list[0].output_transaction_id = 'other'],
    ['invalid date', pair => pair.transaction.transaction_date = NaN]
]) {
    test(`an inconsistent spend index cannot select a winner (${name})`, async t => {
        const {pairs, validate, resolve} = setup(t);
        change(pairs.competitor);
        assert.deepEqual(await resolve(), {response_type: 'peer_error', data: {transaction_id: 'competitor'}});
        assert.equal(validate.mock.callCount(), 0);
    });
}

test('a corrupt target copy prevents a double-spend verdict even if a competitor loaded first', async t => {
    const {pairs, load, validate, resolve, context} = setup(t);
    load.mock.mockImplementation(async id => id === 'target' ? Promise.reject({cause: 'peer_error', transaction_id_fail: id}) : pairs[id]);
    assert.deepEqual(await resolve(), {response_type: 'peer_error', data: {transaction_id: 'target'}});
    assert.equal(validate.mock.callCount(), 0);
    assert.equal(context.rejected.size, 0);
});

test('a missing ancestor during competitor validation is a non-vote', async t => {
    const {validate, resolve, context} = setup(t);
    validate.mock.mockImplementationOnce(async() => Promise.reject({cause: 'transaction_not_found', transaction_id_fail: 'ancestor'}));
    assert.deepEqual(await resolve(), {response_type: 'peer_error', data: {transaction_id: 'ancestor'}});
    assert.equal(context.rejected.size, 0);
});

test('an unfinished ancestor cannot win through the visited transaction shortcut', async t => {
    const {context, validate, resolve} = setup(t);
    validate.mock.restore();
    context.active.add('competitor');
    assert.deepEqual(await resolve(), {response_type: 'peer_error', data: {transaction_id: 'competitor'}});
    assert.equal(context.rejected.size, 0);
});

for (const cause of ['consensus_timeout', 'proxy_time_limit_exceed', 'transaction_validation_max_depth']) {
    test(`an earlier candidate reaching ${cause} preserves the limit without choosing a winner`, async t => {
        const {validate, resolve, context} = setup(t);
        validate.mock.mockImplementationOnce(async () => { throw {cause, transaction_id_fail: 'competitor'}; });
        await assert.rejects(resolve(), {cause, transaction_id_fail: 'competitor'});
        assert.equal(context.rejected.size, 0);
    });
}
