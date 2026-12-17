import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openLedger} from './transaction-ledger';
import {buildTransaction, escrowInput, newKey, now, VERSION, walletAddress} from './helper';
import cache from '../core/cache';
import config from '../core/config/config';
import wallet from '../core/wallet/wallet';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';
import peer from '../net/peer';

// Two outputs of the same stable transaction can have different winning spends.
// Each later transaction is signed and stored before setting any local flags.
async function setup(t) {
    const {main} = await openLedger(t);
    const owner = newKey();
    const address = walletAddress(owner);
    const fee = config.TRANSACTION_FEE_PROXY;
    const amount = 2000 + 2 * fee;
    let date = now() - 45;
    const store = async (inputList, amounts, version = VERSION.transaction_signed) => {
        const transaction = buildTransaction({
            inputList,
            outputList: amounts.map(amount => ({...address, amount})),
            signerList: [owner],
            transactionDate: date++,
            version
        });
        await main.addTransactionFromObject({
            ...structuredClone(transaction),
            transaction_date: new Date(transaction.transaction_date * 1000).toISOString()
        }, true);
        t.after(() => {
            main.clearTransactionObjectCache(transaction.transaction_id);
            cache.removeCacheItem('validation', transaction.transaction_id);
        });
        return transaction;
    };
    const funding = await store([escrowInput(address, 2 * amount + fee)], [amount, amount]);
    await main.setTransactionAsStable(funding.transaction_id);
    await main.setOutputAsStable(funding.transaction_id);
    const input = (source, position = 0) => {
        const output = source.transaction_output_list.find(item => item.output_position === position);
        return {
            ...escrowInput(address, output.amount, source.transaction_date, position),
            output_transaction_id: source.transaction_id
        };
    };
    const refresh = (inputs, extra = 0) => {
        const total = inputs.reduce((sum, item) => sum + item.amount, 0);
        return store(inputs, [total - fee + extra], VERSION.transaction_refresh);
    };
    const payment = (source = funding) => {
        const spend = input(source);
        return store([spend], [spend.amount - fee]);
    };
    const markInvalid = async transaction => {
        await main.invalidateTransaction(transaction.transaction_id);
        main.clearTransactionObjectCache(transaction.transaction_id);
    };

    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const ws = {nodeID: 'peer', connectionID: 'test', features: {version: config.NODE_MILLIX_VERSION}};
    t.mock.method(network, 'getWebSocketByID', () => ws);
    t.mock.method(wallet, 'requestTransactionFromNetwork', async () => {});
    t.mock.method(peer, 'transactionSyncByWebSocket', async () => {});
    const request = transaction => new Promise(resolve => {
        t.mock.method(peer, 'transactionValidationResponse', (message, socket, final) => {
            if (final) {
                resolve(message);
            }
        });
        consensus.processTransactionValidationRequest({transaction_id: transaction.transaction_id}, ws);
    });
    return {main, funding, input, refresh, payment, markInvalid, request};
}

test('a locally invalid earlier refresh wins when the signed inputs prove its claim', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, payment, markInvalid, request} = await setup(t);
    const earlier = await refresh([input(funding)]);
    const target = await payment();
    await markInvalid(earlier);

    const reply = await request(target);
    assert.equal(reply.cause, 'transaction_double_spend');
    assert.equal(reply.transaction_input_double_spend.output_transaction_id, funding.transaction_id);
    assert.equal(reply.transaction_input_double_spend.output_position, 0);
    assert.equal((await main.getTransaction(earlier.transaction_id)).status, 3);
    assert.equal((await main.getTransaction(target.transaction_id)).status, 1);
});

test('a prior positive reply cannot hide a recently discovered earlier spend', {timeout: 30000}, async t => {
    const {funding, input, refresh, payment, markInvalid, request} = await setup(t);
    const earlier = await refresh([input(funding)]);
    const target = await payment();
    await markInvalid(earlier);
    cache.setCacheItem('validation', target.transaction_id, {
        transaction_id: target.transaction_id, valid: true, type: 'validation_response'
    }, 90000);

    assert.equal((await request(target)).cause, 'transaction_double_spend');
    assert.equal(cache.getCacheItem('validation', target.transaction_id), null);
});

test('a flagged competitor overspending two shared inputs is checked once and loses both', {timeout: 30000}, async t => {
    const {funding, input, refresh, markInvalid, request} = await setup(t);
    const inputs = [input(funding), input(funding, 1)];
    const overspend = await refresh(inputs, 1);
    const target = await refresh(inputs);
    await markInvalid(overspend);
    const read = t.mock.method(wallet, 'readVerifiedTransaction');

    assert.equal((await request(target)).valid, true);
    assert.equal(read.mock.calls.filter(call => call.arguments[0] === overspend.transaction_id).length, 1);
});

for (const sourceFirst of [true, false]) {
    test(`a rival's stable ancestor competes for the ${sourceFirst ? 'first' : 'last'} input of the target`, {timeout: 30000}, async t => {
        const {main, funding, input, refresh, request, markInvalid} = await setup(t);
        const overspend = await refresh([input(funding)], 1);
        const rival = await refresh([input(funding, 1), input(overspend)]);
        const inputs = [input(funding), input(funding, 1)];
        const target = await refresh(sourceFirst ? inputs : inputs.reverse());
        await main.setTransactionAsStable(overspend.transaction_id);
        await main.setOutputAsStable(overspend.transaction_id);
        await markInvalid(rival);

        assert.equal((await request(target)).valid, true);
    });

    test(`an overspending competitor cannot also supply the ${sourceFirst ? 'first' : 'last'} input of a payment`, {timeout: 30000}, async t => {
        const {main, funding, input, refresh, request} = await setup(t);
        const overspend = await refresh([input(funding)], 1);
        const winner = await refresh([input(funding)]);
        // Checking the winner reveals that the other source overspent.
        // A stability shortcut taken before that discovery cannot stand.
        const inputs = [input(overspend), input(winner)];
        const target = await refresh(sourceFirst ? inputs : inputs.reverse());
        await main.setTransactionAsStable(overspend.transaction_id);
        await main.setOutputAsStable(overspend.transaction_id);
        main.clearTransactionObjectCache(overspend.transaction_id);

        const reply = await request(target);
        assert.equal(reply.valid, false);
        assert.equal(reply.cause, 'transaction_invalid_amount');
        assert.equal(reply.transaction_id_fail, overspend.transaction_id);
    });
}

test('two stable funding transactions cannot both supply a payment from the same signed input', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, request, markInvalid} = await setup(t);
    const earlier = await refresh([input(funding)]);
    const later = await refresh([input(funding)]);
    const target = await refresh([input(earlier), input(later)]);
    await markInvalid(target);
    for (const source of [earlier, later]) {
        await main.setTransactionAsStable(source.transaction_id);
        await main.setOutputAsStable(source.transaction_id);
    }

    const reply = await request(target);
    assert.equal(reply.cause, 'transaction_double_spend');
    assert.equal(reply.transaction_id_fail, later.transaction_id);
});

test('an earlier contender that lost a sibling output cannot block the requested spend', {timeout: 30000}, async t => {
    const {funding, input, refresh, payment, markInvalid, request} = await setup(t);
    const winner = await refresh([input(funding, 1)]);
    const contender = await refresh([input(funding, 0), input(funding, 1)]);
    const target = await payment();
    await markInvalid(winner);
    await markInvalid(contender);

    assert.equal((await request(target)).valid, true);
});

test('a missing input of a locally invalid competitor leaves the contest unresolved', {timeout: 30000}, async t => {
    const {funding, input, refresh, payment, markInvalid, request} = await setup(t);
    const fullSync = config.MODE_NODE_SYNC_FULL;
    t.after(() => config.MODE_NODE_SYNC_FULL = fullSync);
    config.MODE_NODE_SYNC_FULL = true;
    const missing = {...input(funding), output_transaction_id: 'C'.repeat(50)};
    const contender = await refresh([input(funding), missing]);
    const target = await payment();
    await markInvalid(contender);

    const reply = await request(target);
    assert.equal(reply.cause, 'peer_error');
    assert.equal(reply.transaction_id_fail, missing.output_transaction_id);
    assert.equal(cache.getCacheItem('validation', target.transaction_id), null);
    assert.deepEqual(wallet.requestTransactionFromNetwork.mock.calls.map(call => call.arguments[0]), [missing.output_transaction_id]);
});

for (const spendsWinner of [true, false]) {
    test(`a flagged payment spends the ${spendsWinner ? 'winning' : 'losing'} flagged refresh`, {timeout: 30000}, async t => {
        const {funding, input, refresh, payment, markInvalid, request} = await setup(t);
        const earlier = await refresh([input(funding)]);
        const later = await refresh([input(funding)]);
        const target = await payment(spendsWinner ? earlier : later);
        await markInvalid(earlier);
        await markInvalid(later);
        await markInvalid(target);

        const reply = await request(target);
        assert.equal(reply.valid, spendsWinner);
        if (!spendsWinner) {
            assert.equal(reply.cause, 'transaction_double_spend');
        }
    });
}
