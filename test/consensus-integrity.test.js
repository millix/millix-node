import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openLedger} from './transaction-ledger';
import cache from '../core/cache';
import config from '../core/config/config';
import wallet from '../core/wallet/wallet';
import walletSync from '../core/wallet/wallet-sync';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import walletUtils from '../core/wallet/wallet-utils';
import network from '../net/network';
import peer from '../net/peer';
import {buildTransaction, escrowInput, newKey, now, walletAddress, fullAddress} from './helper';

async function setup(t, {overspend = false, wrongSigner = false} = {}) {
    const {main, openShard, update: write} = await openLedger(t);

    const sender = newKey();
    const recipient = newKey();
    const amount = 2000 + config.TRANSACTION_FEE_PROXY;
    const funding = buildTransaction({
        inputList      : [escrowInput(walletAddress(recipient), amount + config.TRANSACTION_FEE_PROXY)],
        outputList     : [{...walletAddress(sender), amount}],
        signerList     : [recipient],
        transactionDate: now() - 30
    });
    const payment = buildTransaction({
        inputList : [{
            ...escrowInput(walletAddress(sender), amount, funding.transaction_date),
            output_transaction_id: funding.transaction_id
        }],
        outputList: [{...walletAddress(recipient), amount: overspend ? 2001 : 2000}],
        signerList: [wrongSigner ? recipient : sender]
    });
    const sourceID = funding.transaction_id;
    const id = payment.transaction_id;
    for (const transaction of [funding, payment]) {
        assert.equal(walletUtils.isValidTransactionHash(transaction), true);
        await main.addTransactionFromObject({
            ...structuredClone(transaction),
            transaction_date: new Date(transaction.transaction_date * 1000).toISOString()
        }, true);
    }
    await main.setTransactionAsStable(sourceID);
    await main.setOutputAsStable(sourceID);
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const clear = () => {
        main.clearTransactionObjectCache(id);
        main.clearTransactionObjectCache(sourceID);
    };
    clear();
    t.after(clear);
    t.after(() => cache.removeCacheItem('validation', id));
    const update = async (sql, transactionID) => {
        await write(sql, transactionID);
        clear();
    };

    const ws = {nodeID: 'peer', connectionID: 'test', features: {version: config.NODE_MILLIX_VERSION}};
    t.mock.method(network, 'getWebSocketByID', () => ws);
    const sync = t.mock.method(wallet, 'requestTransactionFromNetwork', async () => {});
    t.mock.method(peer, 'transactionSyncRequest', async () => {});
    t.mock.method(peer, 'transactionSyncByWebSocket', async () => {});
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    const notify = t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    const invalidate = t.mock.method(main, 'invalidateTransaction');
    const release = t.mock.method(consensus, 'resetInputsSpentByTransaction');
    const reset = t.mock.method(consensus, 'resetValidTransactionSpendingFromInvalidTransaction');
    let reply;
    t.mock.method(peer, 'transactionValidationResponse', (message, socket, final) => {
        if (final) {
            reply(message);
        }
    });
    const request = () => new Promise(resolve => {
        reply = resolve;
        consensus.processTransactionValidationRequest({transaction_id: id}, ws);
    });
    // Let local validation run until the point where it would ask peers to vote.
    t.mock.method(consensus, '_isNeedNodesInConsensusRound', round => {
        round.resolve();
        return false;
    });
    const startRound = async () => {
        consensus._consensusRoundState[id] = {active: true};
        await consensus._startConsensusRound(id).catch(error => assert.equal(error, undefined));
    };
    const assertNoInvalidation = () => {
        for (const method of [invalidate, release, reset]) {
            assert.equal(method.mock.callCount(), 0);
        }
        assert.ok(!notify.mock.calls.some(call => call.arguments[1] === 'transaction_validation:invalid'));
    };
    return {main, consensus, openShard, id, sourceID, payment, sender, recipient, update, sync, request, startRound, assertNoInvalidation};
}

for (const [name, source, sql] of [
    ['payment amount', false, 'UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ? AND output_position = 0'],
    ['payment signature', false, "UPDATE transaction_signature SET signature = 'bad' WHERE transaction_id = ?"],
    ['payment signer data', false, "UPDATE transaction_signature SET signer_data = '{' WHERE transaction_id = ?"],
    ['payment date', false, 'UPDATE `transaction` SET transaction_date = transaction_date + 3600 WHERE transaction_id = ?'],
    ['payment attributes', false, "UPDATE transaction_output_attribute SET `value` = '{' WHERE transaction_id = ?"],
    ['missing input', false, 'DELETE FROM transaction_input WHERE transaction_id = ?'],
    ['missing funding output', true, 'DELETE FROM transaction_output WHERE transaction_id = ? AND output_position = 0'],
    ['stable funding amount', true, 'UPDATE transaction_output SET amount = amount - 1 WHERE transaction_id = ? AND output_position = 0'],
    ['stable funding address', true, `UPDATE transaction_output SET address = '${fullAddress(newKey())}' WHERE transaction_id = ? AND output_position = 0`]
]) {
    test(`corrupt ${name} cannot invalidate a valid payment or produce a negative vote`, {timeout: 30000}, async t => {
        const {main, consensus, id, sourceID, update, request, startRound, assertNoInvalidation} = await setup(t);
        await consensus._validateTransaction(id);
        await update(sql, source ? sourceID : id);
        await startRound();
        assertNoInvalidation();
        const response = await request();
        assert.equal(response.transaction_id, id);
        assert.equal(response.valid, false);
        assert.equal(response.cause, 'peer_error');
        assert.equal(cache.getCacheItem('validation', id), null);
        await wallet._transactionIntegrityRecoveries.get(source ? sourceID : id);
        assert.equal(response.transaction_id_fail, source ? sourceID : id);
        assert.ok(wallet.requestTransactionFromNetwork.mock.calls.some(call => call.arguments[0] === response.transaction_id_fail));
        assertNoInvalidation();
        if (source) {
            assert.equal((await main.getTransaction(id)).status, 1);
        }
    });
}

for (const [name, source, sql] of [
    ['payment status', false, 'UPDATE `transaction` SET status = 3 WHERE transaction_id = ?'],
    ['payment input status', false, 'UPDATE transaction_input SET status = 3 WHERE transaction_id = ?'],
    ['payment input double-spend flag', false, 'UPDATE transaction_input SET is_double_spend = 1 WHERE transaction_id = ?'],
    ['funding status', true, 'UPDATE `transaction` SET status = 3 WHERE transaction_id = ?'],
    ['referenced output status', true, 'UPDATE transaction_output SET status = 3 WHERE transaction_id = ? AND output_position = 0'],
    ['funding double-spend flag', true, 'UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?'],
    ['payment signer status', false, 'UPDATE transaction_signature SET status = 3 WHERE transaction_id = ?']
]) {
    test(`a local ${name} triggers verification using the signed history`, {timeout: 30000}, async t => {
        const {main, id, sourceID, update, request, startRound, assertNoInvalidation} = await setup(t);
        await update(sql, source ? sourceID : id);
        await startRound();
        const response = await request();
        assert.equal(response.transaction_id, id);
        if (source) {
            // The fixture stops at a stable funding transaction. A disputed
            // copy has to prove its own input, absent from this ledger.
            const [input] = await main.getTransactionInputs(sourceID);
            assert.equal(response.cause, 'peer_error');
            assert.equal(response.transaction_id_fail, input.output_transaction_id);
            assert.equal(cache.getCacheItem('validation', id), null);
            assert.equal((await main.getTransaction(id)).status, 1);
        }
        else {
            assert.equal(response.valid, true);
        }
        assertNoInvalidation();
    });
}

test('a different, intact transaction returned for the requested ID cannot become evidence', {timeout: 30000}, async t => {
    const {main, id, sourceID, request, assertNoInvalidation} = await setup(t);
    const other = await main.getTransactionObject(sourceID, {readOnly: true});
    t.mock.method(main, 'getTransactionObject').mock.mockImplementationOnce(async () => other);
    assert.equal((await request()).cause, 'peer_error');
    await wallet._transactionIntegrityRecoveries.get(id);
    assert.equal((await request()).valid, true);
    assertNoInvalidation();
});

test('a stale invalid vote and damaged proxy cache cannot override a verified copy', {timeout: 30000}, async t => {
    const {consensus, payment, id, request, assertNoInvalidation} = await setup(t);
    cache.setCacheItem('validation', id, {transaction_id: id, valid: false, cause: 'transaction_invalid'}, 90000);
    consensus.addTransactionToCache({...payment, payload_hash: 'bad'});
    assert.equal((await request()).valid, true);
    assert.equal(consensus._transactionObjectCache[id], undefined);
    assertNoInvalidation();
});

test('a failed spend-index lookup is a non-vote even when another shard responds', {timeout: 30000}, async t => {
    const {openShard, request, assertNoInvalidation} = await setup(t);
    const shard = await openShard('second');
    t.mock.method(shard, 'listCompetingTransactionInputs', async () => { throw Error('failed local read'); });
    assert.equal((await request()).cause, 'peer_error');
    assertNoInvalidation();
});

test('an incomplete local address registry cannot invalidate a signed payment', {timeout: 30000}, async t => {
    const {main, payment, request, startRound, assertNoInvalidation} = await setup(t);
    main.addressRepository.supportedVersionSet.delete(payment.transaction_input_list[0].address_version);
    await startRound();
    assert.equal((await request()).cause, 'peer_error');
    assertNoInvalidation();
});

for (const overspend of [false, true]) {
    test(overspend ? 'a quorum rejecting a genuine overspend still persists invalidity' :
        'even a unanimous set of peer errors cannot invalidate a payment', {timeout: 30000}, async t => {
        const {main, id, consensus, payment, request, update, assertNoInvalidation} = await setup(t, {overspend});
        if (!overspend) {
            await update('UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?', id);
        }
        const response = await request();
        await wallet._transactionIntegrityRecoveries.get(id);
        assert.equal(response.cause, overspend ? 'transaction_invalid_amount' : 'peer_error');
        const round = consensus._consensusRoundState[id] = {
            transaction                       : payment,
            active                            : true,
            consensus_round_count             : 0,
            consensus_round_validation_count  : 0,
            consensus_round_invalid_count     : 0,
            consensus_round_double_spend_count: 0,
            consensus_round_not_found_count   : 0,
            consensus_round_response          : [{}],
            consensus_round_node_discard      : new Set(),
            requestPeerValidation             : t.mock.fn(),
            resolve                           : t.mock.fn()
        };
        consensus.resetInputsSpentByTransaction.mock.mockImplementation(async () => {});
        consensus.resetValidTransactionSpendingFromInvalidTransaction.mock.mockImplementation(async () => {});
        const count = config.CONSENSUS_ROUND_NODE_COUNT * config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX;
        for (let i = 0; i < count; i++) {
            await consensus.processTransactionValidationResponse(response, {nodeID: 'voter-' + i});
        }
        assert.equal((await main.getTransaction(id)).status, overspend ? 3 : 1);
        assert.equal(round.active, !overspend);
        assert.equal(round.consensus_round_invalid_count, overspend ? config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX : 0);
        if (!overspend) {
            assert.deepEqual(round.consensus_round_response, [{}]);
            assert.equal(round.consensus_round_node_discard.size, count);
            assertNoInvalidation();
        }
    });
}

test('a failed local read is an uncached error and the next request can succeed', {timeout: 30000}, async t => {
    const {main, id, request, assertNoInvalidation} = await setup(t);
    t.mock.method(main, 'getTransactionOutputs').mock.mockImplementationOnce(async () => {
        throw new Error('failed local read');
    });
    const response = await request();
    assert.equal(response.cause, 'peer_error');
    assert.equal(cache.getCacheItem('validation', id), null);
    assert.equal((await request()).valid, true);
    assertNoInvalidation();
});

test('a corrupt payment is kept pending until an intact copy arrives from a peer', {timeout: 30000}, async t => {
    const {main, id, sourceID, payment, update, sync, request, assertNoInvalidation} = await setup(t);
    await update('UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?', id);
    assert.equal((await request()).cause, 'peer_error');
    await wallet._transactionIntegrityRecoveries.get(id);
    assert.ok(sync.mock.calls.some(call => call.arguments[0] === id));
    assert.equal((await main.getTransaction(id)).status, 1);
    assert.equal(cache.getCacheItem('validation', id), null);

    t.mock.method(wallet, 'syncShardIfNotExists', async () => {});
    t.mock.method(wallet, '_shouldProcessTransaction', () => true);
    t.mock.method(wallet, 'transactionHasKeyIdentifier', () => false);
    t.mock.method(walletSync, 'syncTransactionSpendingOutputs', () => {});
    t.mock.method(walletSync, 'removeTransactionSync', () => {});
    t.after(() => cache.removeCacheItem('wallet', `is_spend_${sourceID}_0`));
    const malformed = structuredClone(payment);
    malformed.transaction_output_list[1].amount += 2;
    await wallet._onNewTransaction({transaction: {...payment, transaction_input_list: [null]}}, {node: 'peer'});
    await wallet._onNewTransaction({transaction: malformed}, {node: 'peer'});
    assert.equal((await main.getOutput(id, 0)).amount, 2001);
    await wallet._onNewTransaction({transaction: payment}, {node: 'peer'});
    const restored = await main.getTransactionObjectFromDB(id, {readOnly: true});
    assert.deepEqual(main.normalizeTransactionObject(restored), payment);
    assert.equal((await request()).valid, true);
    assertNoInvalidation();
});

test('a valid shard copy can supply a payment when the first copy fails its hash check', {timeout: 30000}, async t => {
    const {main, openShard, id, update, request, startRound, assertNoInvalidation} = await setup(t);
    const shard = await openShard('second');
    await shard.addTransactionFromShardObject(await main.getTransactionObjectFromDB(id, {readOnly: true}), true);
    shard.clearTransactionObjectCache(id);
    await update('UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?', id);
    assert.equal((await request()).valid, true);
    await wallet._transactionIntegrityRecoveries.get(id);
    assert.equal(await main.hasTransaction(id), false);
    await startRound();
    assertNoInvalidation();
    assert.equal((await shard.getTransaction(id)).status, 1);
});

test('a signed payment that spends more than the verified source provides is still rejected', {timeout: 30000}, async t => {
    const {request} = await setup(t, {overspend: true});
    const response = await request();
    assert.equal(response.valid, false);
    assert.equal(response.cause, 'transaction_invalid_amount');
});

for (const scenario of ['earlier', 'later', 'corrupt', 'overspending']) {
    test(`validation of a signed payment with a competing spend (${scenario})`, {timeout: 30000}, async t => {
        const {main, id, payment, sender, recipient, request, update, sync, assertNoInvalidation} = await setup(t);
        const competitor = buildTransaction({
            inputList      : [structuredClone(payment.transaction_input_list[0])],
            outputList     : [{...walletAddress(recipient), amount: scenario === 'overspending' ? 2001 : 1999}],
            signerList     : [sender],
            transactionDate: payment.transaction_date + (scenario === 'later' ? 1 : -1)
        });
        const competingID = competitor.transaction_id;
        assert.equal(walletUtils.isValidTransactionHash(competitor), true);
        await main.addTransactionFromObject({
            ...structuredClone(competitor),
            transaction_date: new Date(competitor.transaction_date * 1000).toISOString()
        }, true);
        if (scenario === 'corrupt') {
            await update('UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ? AND output_position = 0', competingID);
        }
        if (scenario === 'overspending') {
            // A stable flag cannot let a competitor skip the amount check.
            await main.setTransactionAsStable(competingID);
            await main.setOutputAsStable(competingID);
        }
        main.clearTransactionObjectCache(competingID);
        t.after(() => main.clearTransactionObjectCache(competingID));

        const response = await request();
        await wallet._transactionIntegrityRecoveries.get(competingID);
        assert.equal(response.transaction_id, id);
        if (scenario === 'earlier') {
            assert.equal(response.cause, 'transaction_double_spend');
        }
        else if (scenario === 'corrupt') {
            assert.equal(response.cause, 'peer_error');
            assert.equal(response.transaction_id_fail, competingID);
            assert.ok(sync.mock.calls.some(call => call.arguments[0] === competingID));
            assert.equal(cache.getCacheItem('validation', id), null);
        }
        else {
            assert.equal(response.valid, true);
        }
        assertNoInvalidation();
    });
}

for (const stable of [false, true]) {
    test(`a ${stable ? 'stable' : 'pending'} payment signed by the wrong owner is invalid even with matching hashes`, {timeout: 30000}, async t => {
        const {main, id, request, startRound} = await setup(t, {wrongSigner: true});
        if (stable) {
            await main.setTransactionAsStable(id);
            await main.setOutputAsStable(id);
        }
        const response = await request();
        assert.equal(response.valid, false);
        assert.equal(response.cause, 'transaction_invalid');
        await startRound();
        assert.equal((await main.getTransaction(id)).status, 3);
    });
}
