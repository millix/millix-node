import {test} from 'node:test';
import assert from 'node:assert/strict';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';

const source = {output_transaction_id: 'funding', output_position: 0};

function setup(t) {
    const consensus = new WalletTransactionConsensus();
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
    const visited = new Set(['target']);
    const doubleSpent = new Set();
    const load = t.mock.fn(async id => pairs[id]);
    const validate = t.mock.fn(async() => {});
    consensus._loadVerifiedTransaction = load;
    consensus._validateTransaction = validate;
    const resolve = () => consensus._getValidInputOnDoubleSpend('funding', 'target', inputs, 'node', visited, doubleSpent, 1, 2);
    return {pairs, inputs, load, validate, resolve, visited, doubleSpent};
}

test('spend priority uses the verified date and the verified copy of each spender', async t => {
    const {pairs, load, validate, resolve, visited, doubleSpent} = setup(t);
    const result = await resolve();
    assert.deepEqual(result, {response_type: 'transaction_valid', data: pairs.competitor.transaction});
    assert.deepEqual(load.mock.calls.map(call => call.arguments[0]), ['competitor', 'target']);
    assert.equal(validate.mock.callCount(), 1);
    assert.deepEqual(validate.mock.calls[0].arguments, [
        'competitor', 'node', 0, new Set(['target', 'funding']), doubleSpent, 1, 2, pairs.competitor
    ]);
    assert.deepEqual(visited, new Set(['target']));
});

test('equal verified dates use the smaller transaction ID even when a local status says invalid', async t => {
    const {pairs, inputs, validate, resolve} = setup(t);
    inputs.reverse();
    pairs.competitor.transaction.transaction_date = pairs.target.transaction.transaction_date;
    pairs.competitor.stored.status = 3;
    validate.mock.mockImplementation(async() => Promise.reject({cause: 'peer_error', transaction_id_fail: 'competitor'}));
    assert.deepEqual(await resolve(), {response_type: 'peer_error', data: {transaction_id: 'competitor'}});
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
    assert.deepEqual(validate.mock.calls.map(call => call.arguments[0]), ['competitor', 'target']);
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
    const {pairs, load, validate, resolve, doubleSpent} = setup(t);
    load.mock.mockImplementation(async id => id === 'target' ? Promise.reject({cause: 'peer_error', transaction_id_fail: id}) : pairs[id]);
    assert.deepEqual(await resolve(), {response_type: 'peer_error', data: {transaction_id: 'target'}});
    assert.equal(validate.mock.callCount(), 0);
    assert.equal(doubleSpent.size, 0);
});

test('a missing ancestor during competitor validation is a non-vote', async t => {
    const {validate, resolve, doubleSpent} = setup(t);
    validate.mock.mockImplementationOnce(async() => Promise.reject({cause: 'transaction_not_found', transaction_id_fail: 'ancestor'}));
    assert.deepEqual(await resolve(), {response_type: 'peer_error', data: {transaction_id: 'ancestor'}});
    assert.equal(doubleSpent.size, 0);
});

test('an unfinished ancestor cannot win through the visited transaction shortcut', async t => {
    const {visited, validate, resolve} = setup(t);
    visited.add('competitor');
    assert.deepEqual(await resolve(), {response_type: 'peer_error', data: {transaction_id: 'competitor'}});
    assert.equal(validate.mock.callCount(), 0);
});
