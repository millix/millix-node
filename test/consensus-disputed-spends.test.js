import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openLedger} from './transaction-ledger';
import {buildTransaction, escrowInput, newKey, now, VERSION, walletAddress} from './helper';
import cache from '../core/cache';
import config from '../core/config/config';
import console from '../core/console';
import objectHash from '../core/crypto/object-hash';
import signature from '../core/crypto/signature';
import ValidationWork from '../core/wallet/validation-work';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';
import peer from '../net/peer';

// Two outputs of the same stable transaction can have different winning spends.
// Each later transaction is signed and stored before setting any local flags.
async function setup(t) {
    const {main, update} = await openLedger(t);
    const owner = newKey();
    const address = walletAddress(owner);
    const fee = config.TRANSACTION_FEE_PROXY;
    const amount = 2000 + 2 * fee;
    let date = now() - 45;
    const store = async (inputList, amounts, version = VERSION.transaction_signed, transactionDate = date++) => {
        const transaction = buildTransaction({
            inputList,
            outputList: amounts.map(amount => ({...address, amount})),
            signerList: [owner],
            transactionDate,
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
    const refresh = (inputs, extra = 0, transactionDate) => {
        const total = inputs.reduce((sum, item) => sum + item.amount, 0);
        return store(inputs, [total - fee + extra], VERSION.transaction_refresh, transactionDate);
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
    const sockets = new Map();
    t.mock.method(network, 'getWebSocketByID', id => sockets.get(id));
    t.mock.method(wallet, 'requestTransactionFromNetwork', async () => {});
    t.mock.method(peer, 'transactionSyncByWebSocket', async () => {});
    t.mock.method(peer, 'transactionValidationResponse', (message, socket, final) => {
        if (final || message.type === 'node_not_available') {
            socket.resolve(message);
        }
    });
    const request = (transaction, nodeID = 'peer', validator = consensus) => new Promise(resolve => {
        const ws = {nodeID, connectionID: nodeID, features: {version: config.NODE_MILLIX_VERSION}, resolve};
        sockets.set(nodeID, ws);
        validator.processTransactionValidationRequest({transaction_id: transaction.transaction_id}, ws);
    });
    return {main, funding, input, refresh, payment, markInvalid, request, consensus, update};
}

test('only concurrent requests on one validator share reads and signature checks', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, request} = await setup(t);
    const target = await refresh([input(funding), input(funding, 1)]);
    const other = new WalletTransactionConsensus();
    other.clearState();
    const read = t.mock.method(wallet, 'readVerifiedTransaction');
    const verify = t.mock.method(signature, 'verify');
    const lookup = t.mock.method(main, 'listCompetingTransactionInputs');
    const log = t.mock.method(console, 'log', () => {});
    const replies = await Promise.all([request(target, 'a'), request(target, 'b'), request(target, 'c', other)]);
    assert.ok(replies.every(reply => reply.valid));
    const reads = () => read.mock.calls.filter(call => call.arguments[0] === target.transaction_id).length;
    const checks = () => verify.mock.calls.filter(call => call.arguments[1] === target.transaction_signature_list[0].signature).length;
    assert.equal(reads(), 2);
    assert.equal(checks(), 2);
    assert.equal(lookup.mock.callCount(), 3);
    assert.ok(lookup.mock.calls.every(call => call.arguments[1].length === 2));
    const timings = log.mock.calls.filter(call => call.arguments[0].endsWith('] validation timing'))
        .map(call => JSON.parse(call.arguments[2]));
    assert.equal(timings.length, 3);
    assert.ok(timings.some(m => m.sharedReads >= 1 && m.sharedSignatures >= 1));
    assert.ok(timings.every(m => m.inputs === 2 && m.maxDepth === 1 && m.lookups === 1 && m.outcome === 'valid'));
    for (const timing of timings) {
        for (const key of ['elapsedMs', 'readMs', 'lookupMs', 'payloadMs', 'signatureMs']) {
            assert.ok(Number.isFinite(timing[key]) && timing[key] >= 0);
        }
    }

    assert.equal((await request(target, 'later')).valid, true);
    assert.equal(reads(), 3);
    assert.equal(checks(), 3);
    assert.equal(lookup.mock.callCount(), 4);
});

test('only successful checks of the identical message, key and signature can be reused', () => {
    const first = new ValidationWork();
    const next = new ValidationWork(first.shared);
    const owner = newKey();
    const other = newKey();
    const message = {amount: 10};
    const hash = objectHash.getHashBuffer(message);
    const signed = signature.sign(hash, owner.private_key);
    const wrongSignature = signature.sign(hash, other.private_key);
    assert.ok(walletUtils.verify(owner.public_key, signed, message, first));
    assert.ok(walletUtils.verify(owner.public_key, signed, message, next));
    assert.equal(walletUtils.verify(owner.public_key, signed, {amount: 11}, next), false);
    assert.equal(walletUtils.verify(other.public_key, signed, message, next), false);
    assert.equal(walletUtils.verify(owner.public_key, wrongSignature, message, next), false);
    assert.equal(walletUtils.verify(owner.public_key, wrongSignature, message, next), false);
    assert.equal(next.counts.signatures, 4);
    assert.equal(next.counts.sharedSignatures, 1);
});

test('a concurrent request sees a newly arrived earlier signed spend even when locally invalid', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, payment, markInvalid, request} = await setup(t);
    const target = await payment();
    const lookup = main.listCompetingTransactionInputs.bind(main);
    let captured, release;
    const snapshot = new Promise(resolve => captured = resolve);
    const gate = new Promise(resolve => release = resolve);
    t.mock.method(main, 'listCompetingTransactionInputs').mock.mockImplementationOnce(async (...args) => {
        const rows = await lookup(...args);
        captured();
        await gate;
        return rows;
    });
    const first = request(target, 'first');
    await snapshot;
    const earlier = await refresh([input(funding)], 0, target.transaction_date - 1);
    await markInvalid(earlier);
    const check = t.mock.method(signature, 'verify');
    const log = t.mock.method(console, 'log', () => {});
    const next = await request(target, 'next');
    release();
    await first;
    assert.equal(next.cause, 'transaction_double_spend');
    assert.equal(next.transaction_input_double_spend.output_transaction_id, funding.transaction_id);
    assert.ok(check.mock.calls.some(call => call.arguments[1] === earlier.transaction_signature_list[0].signature));
    const summary = log.mock.calls.find(call => call.arguments[0].endsWith('] validation timing') &&
        JSON.parse(call.arguments[2]).outcome === 'transaction_double_spend');
    const stats = JSON.parse(summary.arguments[2]);
    assert.equal(stats.contestedInputs, 1);
    assert.equal(stats.competitors, 1);
    assert.ok(stats.sharedReads >= 2);
    assert.ok(stats.sharedSignatures >= 1);
});

for (const [field, sql] of [
    ['output flag', 'UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?'],
    ['output amount', 'UPDATE transaction_output SET amount = amount + 1 WHERE transaction_id = ?'],
    ['signature', "UPDATE transaction_signature SET signature = 'bad' WHERE transaction_id = ?"]
]) {
    test(`a late joiner rechecks a changed funding ${field} before using a shared body`, {timeout: 30000}, async t => {
        const {main, funding, payment, request, update} = await setup(t);
        const target = await payment();
        const lookup = main.listCompetingTransactionInputs.bind(main);
        let captured, release;
        const snapshot = new Promise(resolve => captured = resolve);
        const gate = new Promise(resolve => release = resolve);
        t.mock.method(main, 'listCompetingTransactionInputs').mock.mockImplementationOnce(async (...args) => {
            const rows = await lookup(...args);
            captured();
            await gate;
            return rows;
        });
        const first = request(target, 'first');
        await snapshot;
        try {
            // The flag requires proof of a missing ancestor. A same-size
            // mutation instead invalidates the stored funding copy itself.
            await update(sql, funding.transaction_id);
            const next = await request(target, 'next');
            assert.equal(next.cause, 'peer_error');
            assert.equal(next.transaction_id_fail, field === 'output flag' ?
                funding.transaction_input_list[0].output_transaction_id : funding.transaction_id);
        }
        finally {
            release();
            await first;
            await wallet._transactionIntegrityRecoveries.get(funding.transaction_id);
        }
    });
}

test('funding transactions and competing spenders load in separate batches and still prove the winner', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, request, markInvalid} = await setup(t);
    const left = await refresh([input(funding)]);
    const right = await refresh([input(funding, 1)]);
    const loser = await refresh([input(left)], 1);
    const winner = await refresh([input(left)]);
    await markInvalid(winner);
    const target = await refresh([input(left), input(right)]);
    const batch = t.mock.method(main, 'getTransactionObjectsForValidation');
    const verify = t.mock.method(signature, 'verify');
    const reply = await request(target);
    assert.equal(reply.cause, 'transaction_double_spend');
    assert.equal(reply.transaction_input_double_spend.output_transaction_id, left.transaction_id);
    const groups = batch.mock.calls.map(call => new Set(call.arguments[0]));
    assert.deepEqual(groups, [
        new Set([left.transaction_id, right.transaction_id]),
        new Set([loser.transaction_id, winner.transaction_id])
    ]);
    for (const candidate of [loser, winner]) {
        assert.ok(verify.mock.calls.some(call => call.arguments[1] === candidate.transaction_signature_list[0].signature));
    }
});

test('losing contenders prove a common invalid funding chain only once per request', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, payment, request} = await setup(t);
    const bad = await refresh([input(funding, 1)], 1);
    const branch = await refresh([input(bad)]);
    await refresh([input(funding), input(branch)]);
    await refresh([input(funding), input(branch)]);
    const target = await payment();
    const lookup = t.mock.method(main, 'listCompetingTransactionInputs');
    const log = t.mock.method(console, 'log', () => {});
    for (let attempt = 1; attempt <= 2; attempt++) {
        assert.equal((await request(target)).valid, true);
        for (const ancestor of [branch, bad]) {
            assert.equal(lookup.mock.calls.filter(call => call.arguments[0] === ancestor.transaction_id).length, attempt);
        }
    }
    const timings = log.mock.calls.filter(call => call.arguments[0].endsWith('] validation timing'));
    assert.equal(timings.length, 2);
    for (const timing of timings) {
        const stats = JSON.parse(timing.arguments[2]);
        assert.equal(stats.reusedProofs, 1);
        assert.equal(stats.readBatches, 1);
    }
});

test('a watchdog timeout during a shared read leaves the other peer free to finish', {timeout: 30000}, async t => {
    const {payment, request, consensus} = await setup(t);
    const target = await payment();
    const load = consensus._loadVerifiedTransaction.bind(consensus);
    let release;
    const gate = new Promise(resolve => release = resolve);
    const log = t.mock.method(console, 'log', () => {});
    t.mock.method(consensus, '_loadVerifiedTransaction').mock.mockImplementationOnce(async id => {
        await gate;
        return load(id);
    });
    const first = request(target, 'a');
    const second = request(target, 'b');
    consensus._transactionValidationState.a.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal((await first).cause, 'consensus_timeout');
    const summary = log.mock.calls.find(call => call.arguments[0].endsWith('] validator timeout'));
    const stats = JSON.parse(summary.arguments.at(-1));
    assert.equal(stats.lastStage, 'read');
    assert.equal(stats.reads, 1);
    release();
    assert.equal((await second).valid, true);
    assert.equal(peer.transactionValidationResponse.mock.calls.filter(call => call.arguments[2]).length, 2);
    assert.deepEqual(consensus._transactionValidationState, {});
});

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

test('a finalized double spend still needs independent evidence on the next validator request', {timeout: 30000}, async t => {
    const {main, consensus, funding, input, refresh, payment, markInvalid, request} = await setup(t);
    const earlier = await refresh([input(funding)]);
    const target = await payment();
    await markInvalid(earlier);
    const id = target.transaction_id;
    const log = t.mock.method(console, 'log', () => {});
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    const notify = t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    const round = consensus._consensusRoundState[id] = {
        transaction: target, active: true, consensus_round_count: 0, consensus_round_double_spend_count: 0,
        consensus_round_response: [{}], requestPeerValidation: () => {}, resolve: t.mock.fn()
    };
    const voters = config.CONSENSUS_ROUND_NODE_COUNT;
    const required = config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX;
    for (let i = 0; i < voters * required; i++) {
        await consensus.processTransactionValidationResponse({
            transaction_id: id, valid: false, cause: 'transaction_double_spend',
            transaction_input_double_spend: target.transaction_input_list[0]
        }, {nodeID: 'voter-' + i});
        if (i === voters * required - 2) {
            assert.equal((await main.getTransaction(id)).is_stable, 0);
            assert.equal(notify.mock.callCount(), 0);
        }
    }

    assert.equal(round.resolve.mock.callCount(), 1);
    assert.equal(round.consensus_round_double_spend_count, required);
    assert.equal(consensus.getRetryTransactionList()[id], undefined);
    assert.equal(consensus.getRejectedTransactionList().has(id), false);
    const persisted = log.mock.calls.find(call => call.arguments[0].endsWith('] double spend persisted'));
    const [{outputs}] = JSON.parse(persisted.arguments[2]).shards;
    assert.equal(outputs.length, target.transaction_output_list.length);
    assert.ok(outputs.every(row => row.status === 1 && row.is_stable === 1 && row.is_double_spend === 1 && row.is_spent === 1));
    assert.equal(notify.mock.calls[0].arguments[1], 'transaction_validation:double_spend');

    // Neither the target's persisted verdict nor a local invalid marker on
    // the earlier spender is proof for a new validator request.
    const lookups = t.mock.method(main, 'listCompetingTransactionInputs');
    const checks = t.mock.method(signature, 'verify');
    const reply = await request(target);
    assert.equal(reply.cause, 'transaction_double_spend');
    assert.ok(lookups.mock.calls.some(call => call.arguments[0] === id));
    for (const tx of [target, earlier]) {
        assert.ok(checks.mock.calls.some(call => call.arguments[1] === tx.transaction_signature_list[0].signature));
    }
});

test('a verified stable write cannot hide an earlier competing spend from a new validator request', {timeout: 30000}, async t => {
    const {main, consensus, funding, input, refresh, payment, markInvalid, request} = await setup(t);
    const target = await payment();
    await consensus._persistValid(target.transaction_id, target);
    assert.equal((await main.getTransaction(target.transaction_id)).is_stable, 1);
    const earlier = await refresh([input(funding)], 0, target.transaction_date - 1);
    await markInvalid(earlier);
    const checks = t.mock.method(signature, 'verify');
    assert.equal((await request(target)).cause, 'transaction_double_spend');
    for (const tx of [target, earlier]) {
        assert.ok(checks.mock.calls.some(call => call.arguments[1] === tx.transaction_signature_list[0].signature));
    }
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
