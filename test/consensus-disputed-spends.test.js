import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import secp256k1 from 'secp256k1';
import {isMysql} from './database';
import {failedFundingChildren, setup, setupTracked, useDiskProofs, validationTimings} from './consensus-fixture';
import {openLedger} from './transaction-ledger';
import {buildTransaction, escrowInput, newKey, spendRules, walletAddress} from './helper';
import cache from '../core/cache';
import config from '../core/config/config';
import console from '../core/console';
import ntp from '../core/ntp';
import objectHash from '../core/crypto/object-hash';
import signature, {validationVerifier} from '../core/crypto/signature';
import ValidationWork from '../core/wallet/validation-work';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';
import peer from '../net/peer';

test('a cold request verifies every signer, deduplicating only identical address checks inside each transaction', async t => {
    const {funding, input, refresh, request} = await setup(t);
    const target = await refresh([input(funding), input(funding, 1)]);
    const addresses = t.mock.method(walletUtils, 'isValidAddress');
    const keys = t.mock.method(signature, 'publicKeyVerify');
    const checks = t.mock.method(signature, 'verify');
    const log = t.mock.method(console, 'log', () => {});
    assert.equal((await request(target)).valid, true);
    const timing = JSON.parse(log.mock.calls.find(call => call.arguments[0].endsWith('] validation timing')).arguments[2]);
    assert.equal(timing.verifier, validationVerifier);
    assert.equal(timing.sharedSignatures, 0);
    assert.equal(timing.sharedReads, 0);
    assert.equal(timing.signatures, 2);
    assert.equal(addresses.mock.callCount(), 2);
    assert.deepEqual(keys.mock.calls.map(call => call.arguments[1]), [true, true]);
    assert.deepEqual(checks.mock.calls.map(call => call.arguments[1]), [target, funding].map(tx => tx.transaction_signature_list[0].signature));
});

test('the validation verifier agrees with the existing verifier on compact signatures and signer keys', () => {
    const {private_key: key} = newKey();
    const digest = objectHash.getHashBuffer({payment: 42});
    const signed = signature.sign(digest, key, 'buffer');
    const different = objectHash.getHashBuffer({payment: 43});
    const wrongKey = secp256k1.publicKeyCreate(newKey().private_key);
    for (const compressed of [true, false]) {
        const pub = secp256k1.publicKeyCreate(key, compressed);
        for (const forValidation of [false, true]) {
            assert.equal(signature.publicKeyVerify(pub, forValidation), true);
            assert.equal(signature.publicKeyVerify(Buffer.alloc(pub.length), forValidation), false);
            assert.equal(signature.verifyBuffer(digest, signed, pub, forValidation), true);
            assert.equal(signature.verifyBuffer(different, signed, pub, forValidation), false);
            assert.equal(signature.verifyBuffer(digest, signed, wrongKey, forValidation), false);
            assert.equal(signature.verifyBuffer(digest, Buffer.alloc(64), pub, forValidation), false);
            assert.equal(signature.verifyBuffer(digest, signed.subarray(1), pub, forValidation), false);
        }
    }
});

test('one validator shares a live walk and reuses the result until reset', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, request, consensus} = await setup(t);
    const target = await refresh([input(funding), input(funding, 1)]);
    const other = new WalletTransactionConsensus();
    other.clearState();
    const walks = t.mock.method(consensus, '_validateTransaction');
    const read = t.mock.method(wallet, 'readVerifiedTransaction');
    const verify = t.mock.method(signature, 'verify');
    const lookup = t.mock.method(main, 'listCompetingTransactionInputs');
    const log = t.mock.method(console, 'log', () => {});
    const replies = await Promise.all([request(target, 'a'), request(target, 'b'), request(target, 'c', other)]);
    assert.ok(replies.every(reply => reply.valid));
    assert.equal(walks.mock.callCount(), 1);
    const reads = () => read.mock.calls.filter(call => call.arguments[0] === target.transaction_id).length;
    const checks = () => verify.mock.calls.filter(call => call.arguments[1] === target.transaction_signature_list[0].signature).length;
    assert.equal(reads(), 2);
    assert.equal(checks(), 2);
    assert.equal(lookup.mock.callCount(), 2);
    assert.ok(lookup.mock.calls.every(call => call.arguments[1].length === 2));
    const timings = validationTimings(log);
    assert.deepEqual(timings.map(m => m.requesters).sort(), [1, 2]);
    assert.ok(timings.every(m => m.restarts === 0));
    assert.ok(timings.every(m => m.inputs === 2 && m.maxDepth === 1 && m.lookups === 1 && m.outcome === 'valid'));
    for (const timing of timings) {
        for (const key of ['elapsedMs', 'readMs', 'lookupMs', 'payloadMs', 'signatureMs']) {
            assert.ok(Number.isFinite(timing[key]) && timing[key] >= 0);
        }
    }

    assert.equal((await request(target, 'later')).valid, true);
    assert.equal(reads(), 2);
    assert.equal(checks(), 2);
    assert.equal(walks.mock.callCount(), 1);
    assert.equal(lookup.mock.callCount(), isMysql ? 2 : 3);
    assert.equal(validationTimings(log).at(-1).resultCache, isMysql ? 'hit' : 'rechecked');

    consensus.clearState();
    assert.equal((await request(target, 'after-reset')).valid, true);
    assert.equal(walks.mock.callCount(), 2);
    assert.equal(checks(), 3);
});

test('only successful checks of the identical message, key and signature can be reused', () => {
    const signatureScope = {};
    const first = new ValidationWork(null, {signatureScope});
    const next = new ValidationWork(null, {signatureScope});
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

test('signature hits never extend the verification window or allow unbounded growth', t => {
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    const verify = t.mock.method(signature, 'verify', () => true);
    const work = new ValidationWork();
    const check = i => walletUtils.verify('key', 'signature', {i}, work);
    assert.ok(check(0));
    time += 89000;
    assert.ok(check(0));
    assert.equal(verify.mock.callCount(), 1);
    time += 1000;
    assert.ok(check(0));
    assert.equal(verify.mock.callCount(), 2);
    for (let i = 1; i <= 4096; i++) {
        check(i);
    }
    assert.ok(check(1));
    assert.equal(verify.mock.callCount(), 4098);
    assert.ok(check(0));
    assert.equal(verify.mock.callCount(), 4099);
});

test('all signers verify the same digest, and a bad second signature still fails', async t => {
    await openLedger(t);
    const signerList = [newKey(), newKey()];
    const transaction = buildTransaction({
        signerList,
        inputList: signerList.map((owner, i) => escrowInput(walletAddress(owner), 5000, undefined, i)),
        outputList: [{...walletAddress(signerList[0]), amount: 9000}]
    });
    const hash = t.mock.method(objectHash, 'getHashBuffer');
    const verify = t.mock.method(signature, 'verify');
    const work = new ValidationWork();
    assert.equal(walletUtils.isValidTransactionObject(transaction, work), true);
    assert.equal(hash.mock.callCount(), 1);
    assert.equal(verify.mock.callCount(), 2);
    transaction.transaction_signature_list[1].signature = transaction.transaction_signature_list[0].signature;
    assert.equal(walletUtils.isValidTransactionObject(transaction, work), false);
    assert.equal(verify.mock.callCount(), 3);
    assert.equal(verify.mock.calls.at(-1).result, false);
});

test('a quiet validator can answer a repeat at capacity after checking the peer version', {timeout: 30000}, async t => {
    const {payment, request, consensus, main} = await setupTracked(t);
    const target = await payment();
    const log = t.mock.method(console, 'log', () => {});
    const read = t.mock.method(wallet, 'readVerifiedTransaction');
    const batch = t.mock.method(wallet, 'readVerifiedTransactions');
    const lookup = t.mock.method(main, 'listCompetingTransactionInputs');
    const valid = await request(target);
    assert.equal(valid.valid, true);
    const reads = () => [read, batch, lookup].map(method => method.mock.callCount());
    const cold = reads();

    let release;
    const gate = new Promise(resolve => release = resolve);
    const walks = t.mock.method(consensus, '_validateTransaction', () => gate);
    const busy = Array.from({length: config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX}, (_, i) =>
        request({transaction_id: 'busy-' + i}, 'busy-' + i));
    try {
        assert.equal((await request({transaction_id: 'other'})).reason, 'capacity');
        assert.equal((await request(target, 'legacy', consensus, '1.22.0')).reason, 'incompatible_version');
        assert.deepEqual(await request(target, 'later'), valid);
        assert.equal(walks.mock.callCount(), busy.length);
        assert.deepEqual(reads(), cold);
        assert.deepEqual(validationTimings(log).map(stats => stats.resultCache), ['miss', 'hit']);
    }
    finally {
        release();
        await Promise.all(busy);
    }
});

test('a clock correction invalidates an accepted payment and future-date rejection is never cached', async t => {
    const {payment, request, consensus} = await setupTracked(t);
    const target = await payment();
    const walks = t.mock.method(consensus, '_validateTransaction');
    let time = target.transaction_date * 1000;
    t.mock.method(ntp, 'now', () => new Date(time));
    assert.ok((await request(target)).valid);
    time -= config.TRANSACTION_CLOCK_SKEW_TOLERANCE * 1000;
    assert.equal((await request(target)).message, 'transaction_date_invalid');
    assert.equal(consensus._validationResults.get(target.transaction_id), undefined);
    time++;
    assert.ok((await request(target)).valid);
    assert.equal(walks.mock.callCount(), 3);
});

test('a short missing-payment response expires on access or as soon as the payment arrives', async t => {
    const {main, payment, request, consensus} = await setupTracked(t);
    const insert = t.mock.method(main, 'addTransactionFromObject');
    insert.mock.mockImplementationOnce(async () => {});
    const target = await payment();
    const walks = t.mock.method(consensus, '_validateTransaction');
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    assert.equal((await request(target)).cause, 'transaction_not_found');
    time += 1999;
    assert.equal((await request(target)).cause, 'transaction_not_found');
    assert.equal(walks.mock.callCount(), 1);
    time++;
    assert.equal((await request(target)).cause, 'transaction_not_found');
    assert.equal(walks.mock.callCount(), 2);
    await main.addTransactionFromObject(...insert.mock.calls[0].arguments);
    assert.ok((await request(target)).valid);
    assert.equal(walks.mock.callCount(), 3);
});

test('a proxy or explicit invalidation prevents a completed vote from being replayed', async t => {
    const {payment, request, consensus} = await setupTracked(t);
    const target = await payment();
    const walks = t.mock.method(consensus, '_validateTransaction');
    assert.ok((await request(target)).valid);
    consensus.invalidateValidationResult(target.transaction_id);
    assert.ok((await request(target)).valid);
    consensus.addTransactionToCache(target);
    assert.ok((await request(target)).valid);
    assert.equal(consensus._validationResults.get(target.transaction_id), undefined);
    assert.equal(walks.mock.callCount(), 3);
});

test('a write between the first lookup and completion cannot stamp stale evidence as current', async t => {
    const {main, payment, request, funding, input, refresh} = await setupTracked(t);
    const target = await payment();
    const {snapshot, release} = holdRead(t, main, 'listCompetingTransactionInputs');
    const first = request(target);
    await snapshot;
    await refresh([input(funding)], 0, target.transaction_date - 1);
    release();
    assert.ok((await first).valid);
    assert.equal((await request(target)).cause, 'transaction_double_spend');
});

test('a burst of repeats shares one cached comparison and rechecks the winning spender', async t => {
    const {payment, request, funding, input, refresh, consensus, update} = await setupTracked(t);
    const winner = await refresh([input(funding)]);
    const target = await payment();
    const walks = t.mock.method(consensus, '_validateTransaction');
    const checks = t.mock.method(consensus, '_validationEvidenceMatches');
    assert.equal((await request(target)).cause, 'transaction_double_spend');
    await update('DELETE FROM transaction_input WHERE transaction_id = ?', winner.transaction_id);
    const {snapshot, release} = holdRead(t, wallet, 'readVerifiedTransactions');
    const second = request(target, 'second');
    await snapshot;
    const third = request(target, 'third');
    release();
    assert.ok((await Promise.all([second, third])).every(reply => reply.valid));
    assert.equal(checks.mock.callCount(), 1);
    assert.equal(walks.mock.callCount(), 2);
});

test('a cached result survives an unrelated write but a damaged funding signature invalidates it', {timeout: 30000}, async t => {
    const {payment, request, consensus, refresh, funding, input, update} = await setupTracked(t);
    const target = await payment();
    const unrelated = await refresh([input(funding, 1)]);
    const walks = t.mock.method(consensus, '_validateTransaction');
    const compare = t.mock.method(consensus, '_validationEvidenceMatches');
    const log = t.mock.method(console, 'log', () => {});
    const damage = id => update("UPDATE transaction_signature SET signature = 'bad' WHERE transaction_id = ?", id);
    assert.equal((await request(target)).valid, true);
    await damage(unrelated.transaction_id);
    assert.equal((await request(target)).valid, true);
    assert.equal((await request(target)).valid, true);
    assert.equal(walks.mock.callCount(), 1);
    assert.equal(compare.mock.callCount(), 1);

    await damage(funding.transaction_id);
    const result = await request(target);
    assert.equal(result.cause, 'peer_error');
    assert.equal(result.transaction_id_fail, funding.transaction_id);
    await wallet._transactionIntegrityRecoveries.get(funding.transaction_id);
    assert.equal(walks.mock.callCount(), 2);
    assert.deepEqual(validationTimings(log).map(stats => stats.resultCache), ['miss', 'rechecked', 'hit', 'invalidated']);
});

test('a result belongs to one validator and neither rechecks nor hits extend its 90-second lifetime', {timeout: 30000}, async t => {
    const {payment, request, consensus, update} = await setupTracked(t);
    const target = await payment();
    const other = new WalletTransactionConsensus();
    other.clearState();
    const walks = t.mock.method(consensus, '_validateTransaction');
    const log = t.mock.method(console, 'log', () => {});
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    assert.equal((await request(target)).valid, true);
    assert.equal((await request(target, 'other', other)).valid, true);
    time += 45000;
    await update('UPDATE transaction_output SET is_spent = 1 WHERE transaction_id = ?', target.transaction_id);
    assert.equal((await request(target)).valid, true);
    time += 44999;
    assert.equal((await request(target)).valid, true);
    assert.equal(walks.mock.callCount(), 1);
    time++;
    assert.equal((await request(target)).valid, true);
    assert.equal(walks.mock.callCount(), 2);
    assert.deepEqual(validationTimings(log).map(stats => stats.resultCache), ['miss', 'miss', 'rechecked', 'hit', 'miss']);
});

test('a later request reuses signatures but sees a newly arrived earlier spender', {timeout: 30000}, async t => {
    const {funding, input, refresh, payment, markInvalid, request} = await setupTracked(t);
    const target = await payment();
    const log = t.mock.method(console, 'log', () => {});
    assert.equal((await request(target)).valid, true);
    const earlier = await refresh([input(funding)], 0, target.transaction_date - 1);
    await markInvalid(earlier);
    const verify = t.mock.method(signature, 'verify');
    const loss = await request(target);
    assert.equal(loss.cause, 'transaction_double_spend');
    assert.equal(loss.transaction_input_double_spend.output_transaction_id, funding.transaction_id);
    assert.deepEqual(await request(target, 'later'), loss);
    assert.deepEqual(verify.mock.calls.map(call => call.arguments[1]), [earlier.transaction_signature_list[0].signature]);
    assert.deepEqual(validationTimings(log).map(stats => stats.resultCache), ['miss', 'invalidated', 'hit']);
});

test('a late peer shares a pending read across unrelated writes but rechecks a changed payment', {timeout: 30000}, async t => {
    const {payment, request, consensus, refresh, funding, input, update} = await setupTracked(t);
    const target = await payment();
    const id = target.transaction_id;
    const unrelated = await refresh([input(funding, 1)]);

    const load = consensus._loadVerifiedTransaction.bind(consensus);
    const reads = t.mock.method(consensus, '_loadVerifiedTransaction');
    const walks = t.mock.method(consensus, '_validateTransaction');
    const matches = t.mock.method(consensus, '_validationEvidenceMatches');
    for (const changedID of [null, unrelated.transaction_id, id]) {
        consensus.clearState();
        const change = changedID === id;
        walks.mock.resetCalls();
        matches.mock.resetCalls();
        let captured, release;
        const snapshot = new Promise(resolve => captured = resolve);
        const gate = new Promise(resolve => release = resolve);
        reads.mock.mockImplementationOnce(async (...args) => {
            const pair = await load(...args);
            captured();
            await gate;
            return pair;
        });
        const first = request(target, 'first');
        await snapshot;
        if (changedID) {
            await update("UPDATE transaction_signature SET signature = 'bad' WHERE transaction_id = ?", changedID);
        }
        const second = request(target, 'second');
        release();
        const [a, b] = await Promise.all([first, second]);
        assert.deepEqual(a, b);
        assert.equal(a.valid, !change);
        assert.equal(matches.mock.callCount(), changedID ? 1 : 0);
        assert.equal(walks.mock.callCount(), change ? 2 : 1);
        if (change) {
            assert.equal(a.cause, 'peer_error');
            assert.equal(a.transaction_id_fail, id);
            await wallet._transactionIntegrityRecoveries.get(id);
        }
    }
});

// Suspend a read after its snapshot is taken but before the validator gets it.
function holdRead(t, object, method) {
    const read = object[method].bind(object);
    let captured, release;
    const snapshot = new Promise(resolve => captured = resolve);
    const gate = new Promise(resolve => release = resolve);
    t.mock.method(object, method).mock.mockImplementationOnce(async (...args) => {
        try {
            return await read(...args);
        }
        finally {
            captured();
            await gate;
        }
    });
    t.after(release);
    return {snapshot, release};
}

test('a spend of a sibling output leaves a shared funding chain intact', {timeout: 30000}, async t => {
    const {main, payment, request, consensus, refresh, funding, input} = await setup(t);
    const parent = await payment();
    const target = await payment(parent);
    const walks = t.mock.method(consensus, '_validateTransaction');
    const checks = t.mock.method(consensus, '_verifyTransactionPayload');
    const log = t.mock.method(console, 'log', () => {});
    const lookup = holdRead(t, main, 'listCompetingTransactionInputs');
    const first = request(target, 'first');
    await lookup.snapshot;
    await refresh([input(funding, 1)], 0, parent.transaction_date - 1);
    const others = [request(target, 'second'), request(target, 'third')];
    lookup.release();
    assert.ok((await Promise.all([first, ...others])).every(reply => reply.valid));
    assert.equal(walks.mock.callCount(), 1);
    assert.equal(checks.mock.callCount(), 3);
    const stats = JSON.parse(log.mock.calls.find(call => call.arguments[0].endsWith('] validation timing')).arguments[2]);
    assert.equal(stats.requesters, 3);
    assert.equal(stats.restarts, 0);
    assert.equal(stats.rechecks, 1);
    assert.ok(stats.recheckMs >= 0);
    const probes = main.listCompetingTransactionInputs.mock.calls.filter(call => call.arguments[0] === null);
    assert.equal(probes.length, 1);
    assert.deepEqual(probes[0].arguments[1].map(output => output.output_transaction_id), [parent.transaction_id, funding.transaction_id]);
});

test('a join after another write during the comparison covers the new evidence before replying', {timeout: 30000}, async t => {
    const {main, payment, request, consensus, refresh, funding, input, update} = await setup(t);
    const target = await payment();
    const lookup = holdRead(t, main, 'listCompetingTransactionInputs');
    const compare = holdRead(t, wallet, 'readVerifiedTransactions');
    const walks = t.mock.method(consensus, '_validateTransaction');
    const matches = t.mock.method(consensus, '_validationEvidenceMatches');
    const first = request(target, 'first');
    await lookup.snapshot;
    await refresh([input(funding, 1)]);
    const second = request(target, 'second');
    lookup.release();
    await compare.snapshot;
    await update('UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?', funding.transaction_id);
    const third = request(target, 'third');
    compare.release();
    const replies = await Promise.all([first, second, third]);
    assert.ok(replies.every(reply => reply.cause === 'peer_error' && reply.transaction_id_fail === funding.transaction_input_list[0].output_transaction_id));
    assert.equal(matches.mock.callCount(), 2);
    assert.equal(walks.mock.callCount(), 2);
});

test('a late peer discovers a previously missing transaction before a miss can be cached', {timeout: 30000}, async t => {
    const {main, payment, request, consensus} = await setup(t);
    // Generate the signed payment and defer its insertion until the miss.
    const insert = t.mock.method(main, 'addTransactionFromObject');
    insert.mock.mockImplementationOnce(async () => {});
    const target = await payment();
    const {snapshot, release} = holdRead(t, consensus, '_loadVerifiedTransaction');
    const first = request(target, 'first');
    await snapshot;
    await main.addTransactionFromObject(...insert.mock.calls[0].arguments);
    const second = request(target, 'second');
    release();
    const replies = await Promise.all([first, second]);
    assert.ok(replies.every(reply => reply.valid));
    assert.equal(cache.getCacheItem('validation', target.transaction_id), null);
    assert.equal(wallet.requestTransactionFromNetwork.mock.callCount(), 0);
});

test('a failed spend comparison cannot confirm a stale valid vote', {timeout: 30000}, async t => {
    const {main, payment, request, consensus, funding, input, refresh} = await setup(t);
    const target = await payment();
    const {snapshot, release} = holdRead(t, main, 'listCompetingTransactionInputs');
    const walks = t.mock.method(consensus, '_validateTransaction');
    const first = request(target, 'first');
    await snapshot;
    await refresh([input(funding)], 0, target.transaction_date - 1);
    main.listCompetingTransactionInputs.mock.mockImplementationOnce(async () => {
        throw new Error('spend index unavailable');
    });
    const second = request(target, 'second');
    release();
    const replies = await Promise.all([first, second]);
    assert.ok(replies.every(reply => reply.cause === 'transaction_double_spend'));
    assert.equal(walks.mock.callCount(), 2);
});

test('all waiting peers see a newly arrived earlier signed spend even when locally invalid', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, payment, markInvalid, request} = await setup(t);
    const target = await payment();
    const {snapshot, release} = holdRead(t, main, 'listCompetingTransactionInputs');
    const first = request(target, 'first');
    await snapshot;
    const earlier = await refresh([input(funding)], 0, target.transaction_date - 1);
    await markInvalid(earlier);
    const check = t.mock.method(signature, 'verify');
    const log = t.mock.method(console, 'log', () => {});
    const second = request(target, 'next');
    const third = request(target, 'third');
    release();
    const [original, next, last] = await Promise.all([first, second, third]);
    assert.deepEqual(original, next);
    assert.deepEqual(last, next);
    assert.equal(next.cause, 'transaction_double_spend');
    assert.equal(next.transaction_input_double_spend.output_transaction_id, funding.transaction_id);
    assert.ok(check.mock.calls.some(call => call.arguments[1] === earlier.transaction_signature_list[0].signature));
    const summary = log.mock.calls.find(call => call.arguments[0].endsWith('] validation timing') &&
        JSON.parse(call.arguments[2]).outcome === 'transaction_double_spend');
    const stats = JSON.parse(summary.arguments[2]);
    assert.equal(stats.requesters, 3);
    assert.equal(stats.rechecks, 1);
    assert.equal(stats.restarts, 1);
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
        const {snapshot, release} = holdRead(t, main, 'listCompetingTransactionInputs');
        const first = request(target, 'first');
        await snapshot;
        try {
            // The flag requires proof of a missing ancestor. A same-size
            // mutation instead invalidates the stored funding copy itself.
            await update(sql, funding.transaction_id);
            const second = request(target, 'next');
            release();
            const [original, next] = await Promise.all([first, second]);
            assert.deepEqual(original, next);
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

test('losing contenders prove a common invalid funding chain once across repeat requests', {timeout: 30000}, async t => {
    const {main, funding, input, refresh, payment, request} = await setup(t);
    const bad = await refresh([input(funding, 1)], 1);
    const branch = await refresh([input(bad)]);
    await refresh([input(funding), input(branch)]);
    await refresh([input(funding), input(branch)]);
    const target = await payment();
    const lookup = t.mock.method(main, 'listCompetingTransactionInputs');
    const log = t.mock.method(console, 'log', () => {});
    assert.equal((await request(target)).valid, true);
    assert.equal((await request(target)).valid, true);
    for (const ancestor of [branch, bad]) {
        assert.equal(lookup.mock.calls.filter(call => call.arguments[0] === ancestor.transaction_id).length, 1);
    }
    const [first, later] = validationTimings(log);
    assert.equal(first.reusedProofs, 1);
    assert.equal(first.readBatches, 1);
    assert.equal(later.resultCache, isMysql ? 'hit' : 'rechecked');
});

test('a watchdog timeout during a shared read leaves the other peer free to finish', {timeout: 30000}, async t => {
    const {payment, request, consensus} = await setup(t);
    const target = await payment();
    const load = consensus._loadVerifiedTransaction.bind(consensus);
    let release, entered;
    const reading = new Promise(resolve => entered = resolve);
    const gate = new Promise(resolve => release = resolve);
    const log = t.mock.method(console, 'log', () => {});
    t.mock.method(consensus, '_loadVerifiedTransaction').mock.mockImplementationOnce(async id => {
        entered();
        await gate;
        return load(id);
    });
    const first = request(target, 'a');
    const second = request(target, 'b');
    await reading;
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

// Before the spend rules. With them, the finalized spend wins: see
// test/consensus-late-spend.test.js.
test('a verified stable write cannot hide an earlier competing spend from a new validator request', {timeout: 30000}, async t => {
    spendRules(t, null);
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

for (const parentFirst of [true, false]) {
    test(`a sibling disproves the stable ancestor of a cached ${parentFirst ? 'first' : 'last'} input`, {timeout: 30000}, async t => {
        const {main, funding, input, refresh, payment, request} = await setupTracked(t);
        const overspend = await refresh([input(funding)], 1);
        const winner = await refresh([input(funding)]);
        await main.setTransactionAsStable(overspend.transaction_id);
        await main.setOutputAsStable(overspend.transaction_id);
        const parent = await payment(overspend);
        const inputs = [input(parent), input(winner)];
        const child = await refresh(parentFirst ? inputs : inputs.reverse());
        const log = t.mock.method(console, 'log', () => {});

        // The parent alone can stop at the stable ancestor. Checking the
        // winner forces that same ancestor to prove the amount it spent.
        assert.ok((await request(parent)).valid);
        const reply = await request(child);
        assert.equal(reply.valid, false);
        assert.equal(reply.cause, 'transaction_invalid_amount');
        assert.equal(reply.transaction_id_fail, overspend.transaction_id);
        if (parentFirst) {
            assert.ok(validationTimings(log).at(-1).fundingHits > 0);
        }
    });
}

test('a new earlier spend defeats a previously empty probe deep in a cached funding chain', {timeout: 30000}, async t => {
    const {funding, input, refresh, payment, request, markInvalid} = await setupTracked(t);
    const ancestor = await payment();
    const parent = await payment(ancestor);
    const child = await payment(parent);
    assert.ok((await request(parent)).valid);

    const earlier = await refresh([input(funding)], 0, ancestor.transaction_date - 1);
    await markInvalid(earlier);
    const checks = t.mock.method(signature, 'verify');
    const reply = await request(child);
    assert.equal(reply.valid, false);
    assert.equal(reply.cause, 'transaction_double_spend');
    assert.equal(reply.transaction_id_fail, ancestor.transaction_id);
    assert.equal(reply.transaction_input_double_spend.output_transaction_id, funding.transaction_id);
    assert.ok(checks.mock.calls.some(call => call.arguments[1] === earlier.transaction_signature_list[0].signature));
});

test('a child above a cached parent still counts the entire funding depth', {timeout: 30000}, async t => {
    const {payment, request} = await setupTracked(t);
    const ancestor = await payment();
    const parent = await payment(ancestor);
    const child = await payment(parent);
    const limit = config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX;
    t.after(() => config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = limit);
    config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = 2;

    // At depth two the parent reaches stable funding. The child reaches
    // the still-unstable ancestor and cannot go another step.
    assert.ok((await request(parent)).valid);
    const reply = await request(child);
    assert.equal(reply.valid, false);
    assert.equal(reply.cause, 'transaction_validation_max_depth');
    assert.equal(reply.transaction_id_fail, ancestor.transaction_id);
});

test('distinct children reuse funding without rereading it and retain the original proof expiry', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request, update} = await setupTracked(t);
    const first = await refresh([input(funding), input(funding, 1)]);
    const second = await payment(first);
    const third = await payment(second);
    const fourth = await payment(third);
    const log = t.mock.method(console, 'log', () => {});
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    assert.ok((await request(first)).valid);
    time += 45000;
    const verify = t.mock.method(consensus, '_verifyTransactionPayload');
    assert.ok((await request(second)).valid);
    const quiet = validationTimings(log).at(-1);
    assert.equal(quiet.resultCache, 'miss');
    assert.equal(quiet.fundingHits, 2);
    assert.equal(quiet.fundingRechecks, 0);
    assert.equal(quiet.reads, 1);
    assert.equal(quiet.lookups, 1);
    assert.equal(verify.mock.callCount(), 1);

    await update('UPDATE transaction_output SET spent_date = 100 WHERE transaction_id = ?', fourth.transaction_id);
    time += 44999;
    const batch = t.mock.method(wallet, 'readVerifiedTransactions');
    assert.ok((await request(third)).valid);
    const compared = validationTimings(log).at(-1);
    assert.equal(compared.fundingRechecks, 3);
    assert.equal(compared.fundingInvalidations, 0);
    assert.equal(compared.fundingHits, 3);
    assert.equal(batch.mock.callCount(), 1);
    assert.equal(verify.mock.callCount(), 2);

    time++;
    // The full decision depends on all three steps. Only two of their
    // independent payloads were originally verified 90 seconds ago.
    assert.equal(consensus._validationResults.get(third.transaction_id), undefined);
    assert.ok((await request(fourth)).valid);
    const expired = validationTimings(log).at(-1);
    assert.equal(expired.fundingHits, 2);
    assert.equal(expired.reads, 3);
});

test('only the changed funding step needs fresh verification when two branches merge', {timeout: 30000}, async t => {
    const {consensus, funding, input, payment, refresh, request, update} = await setupTracked(t);
    const left = await payment();
    const right = await refresh([input(funding, 1)]);
    const first = await payment(left);
    const second = await payment(right);
    const child = await refresh([input(first), input(second)]);
    assert.ok((await request(first)).valid);
    assert.ok((await request(second)).valid);

    await update('UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?', left.transaction_id);
    const verify = t.mock.method(consensus, '_verifyTransactionPayload');
    const log = t.mock.method(console, 'log', () => {});
    assert.ok((await request(child)).valid);
    const stats = validationTimings(log).at(-1);
    assert.equal(stats.fundingRechecks, 5);
    assert.equal(stats.fundingInvalidations, 1);
    assert.equal(stats.fundingHits, 4);
    assert.deepEqual(verify.mock.calls.map(call => call.arguments[0].transaction_id), [child.transaction_id, left.transaction_id]);

    // Explicit recovery invalidates only the dependent full votes. The
    // other signed steps are still useful, even above the changed link.
    consensus.invalidateValidationResult(right.transaction_id);
    assert.equal(consensus._validationResults.get(second.transaction_id), undefined);
    assert.equal(consensus._validationResults.get(child.transaction_id), undefined);
    assert.ok(consensus._validationResults.get(first.transaction_id));
    assert.ok((await request(child)).valid);
    assert.equal(validationTimings(log).at(-1).fundingHits, 3);
});

test('a cached chain replays its deep probes into the child decision', {timeout: 30000}, async t => {
    const {funding, input, refresh, payment, request} = await setupTracked(t);
    const ancestor = await payment();
    const parent = await payment(ancestor);
    const child = await payment(parent);
    const log = t.mock.method(console, 'log', () => {});
    assert.ok((await request(parent)).valid);
    assert.ok((await request(child)).valid);
    assert.equal(validationTimings(log).at(-1).fundingHits, 3);
    await refresh([input(funding)], 0, ancestor.transaction_date - 1);
    const loss = await request(child);
    assert.equal(loss.cause, 'transaction_double_spend');
    assert.equal(loss.transaction_id_fail, ancestor.transaction_id);
    assert.equal(validationTimings(log).at(-1).resultCache, 'invalidated');
});

test('a write during a funding comparison cannot promote stale records', {timeout: 30000}, async t => {
    const {funding, input, refresh, payment, request, update} = await setupTracked(t);
    const ancestor = await payment();
    const parent = await payment(ancestor);
    const child = await payment(parent);
    await request(parent);
    await update('UPDATE transaction_output SET spent_date = 100 WHERE transaction_id = ?', child.transaction_id);
    const {snapshot, release} = holdRead(t, wallet, 'readVerifiedTransactions');
    const pending = request(child);
    await snapshot;
    await refresh([input(funding)], 0, ancestor.transaction_date - 1);
    release();
    const reply = await pending;
    assert.equal(reply.cause, 'transaction_double_spend');
    assert.equal(reply.transaction_id_fail, ancestor.transaction_id);
});

function timeoutTimings(log) {
    return log.mock.calls.filter(call => call.arguments[0].endsWith('] validator timeout'))
        .map(call => JSON.parse(call.arguments.at(-1)));
}

// Expire a live requester at a known step without moving the cache clock.
function expireAt(t, consensus, ...transactions) {
    const validate = consensus._validateSpend.bind(consensus);
    t.mock.method(consensus, '_validateSpend', (id, context, ...args) => {
        if (id === transactions[0]?.transaction_id) {
            transactions.shift();
            context.validationSlot.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
        }
        return validate(id, context, ...args);
    });
}

for (const change of ['no write', 'an unrelated write', 'a new competitor']) {
    test(`a timeout preserves local checks on a linear chain for a retry with ${change}`, {timeout: 30000}, async t => {
        const {consensus, funding, input, refresh, payment, request, update} = await setupTracked(t);
        const ancestor = await payment();
        const parent = await payment(ancestor);
        const target = await payment(parent);
        const log = t.mock.method(console, 'log', () => {});
        expireAt(t, consensus, funding);
        assert.equal((await request(target)).cause, 'consensus_timeout');
        assert.equal(timeoutTimings(log)[0].fundingSaved, 2);
        assert.equal(consensus._validationResults.get(target.transaction_id), undefined);
        assert.equal(cache.getCacheItem('validation', target.transaction_id), null);
        assert.deepEqual([...consensus._fundingProofs.entries.keys()], [parent.transaction_id, ancestor.transaction_id]);

        if (change === 'a new competitor') {
            await refresh([input(funding)], 0, ancestor.transaction_date - 1);
        }
        else if (change === 'an unrelated write') {
            await update('UPDATE transaction_output SET spent_date = 100 WHERE transaction_id = ?', target.transaction_id);
        }
        const verify = t.mock.method(consensus, '_verifyTransactionPayload');
        const result = await request(target);
        const retry = validationTimings(log).at(-1);
        assert.equal(retry.resultCache, 'miss');
        assert.equal(retry.fundingRechecks, change === 'no write' ? 0 : 2);
        if (change === 'a new competitor') {
            assert.equal(result.cause, 'transaction_double_spend');
            assert.equal(result.transaction_id_fail, ancestor.transaction_id);
            assert.equal(retry.fundingInvalidations, 1);
            assert.equal(retry.fundingHits, 1);
        }
        else {
            assert.ok(result.valid);
            assert.equal(retry.fundingHits, 2);
            assert.equal(retry.maxDepth, 3);
            assert.equal(retry.lookups, 1);
            assert.deepEqual(verify.mock.calls.map(call => call.arguments[0].transaction_id), [target.transaction_id, funding.transaction_id]);
        }
    });
}

test('repeated timeouts add new steps without extending the first ones', {timeout: 30000}, async t => {
    const {consensus, funding, payment, request} = await setupTracked(t);
    const ancestor = await payment();
    const parent = await payment(ancestor);
    const target = await payment(parent);
    const log = t.mock.method(console, 'log', () => {});
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    expireAt(t, consensus, ancestor, funding);
    assert.equal((await request(target)).cause, 'consensus_timeout');
    time += 45000;
    assert.equal((await request(target)).cause, 'consensus_timeout');
    assert.deepEqual(timeoutTimings(log).map(row => [row.fundingHits, row.fundingSaved]), [[0, 1], [1, 1]]);
    time += 45000;
    const verify = t.mock.method(consensus, '_verifyTransactionPayload');
    assert.ok((await request(target)).valid);
    assert.equal(validationTimings(log).at(-1).fundingHits, 1);
    assert.deepEqual(verify.mock.calls.map(call => call.arguments[0].transaction_id),
        [target.transaction_id, parent.transaction_id, funding.transaction_id]);
});

test('a timeout keeps completed sibling work but never an unverified prefetched source', {timeout: 30000}, async t => {
    const {consensus, funding, input, payment, refresh, request} = await setupTracked(t);
    const first = await payment();
    const second = await refresh([input(funding, 1)], 1);
    const target = await refresh([input(first), input(second)]);
    expireAt(t, consensus, second);
    assert.equal((await request(target)).cause, 'consensus_timeout');
    assert.deepEqual(new Set(consensus._fundingProofs.entries.keys()), new Set([first.transaction_id, funding.transaction_id]));
    const retry = await request(target);
    assert.equal(retry.cause, 'transaction_invalid_amount');
    assert.equal(retry.transaction_id_fail, second.transaction_id);
});

test('only the final watchdog timeout saves steps and a suspended probe is excluded', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    const bad = await refresh([input(funding)], 1);
    const parent = await payment(bad);
    const target = await payment(parent);
    const log = t.mock.method(console, 'log', () => {});
    const lookup = consensus._loadCompetingInputs.bind(consensus);
    let entered, release;
    const blocked = new Promise(resolve => entered = resolve);
    const gate = new Promise(resolve => release = resolve);
    t.after(release);
    t.mock.method(consensus, '_loadCompetingInputs', async (transaction, ...args) => {
        if (transaction.transaction_id === bad.transaction_id && entered) {
            entered();
            entered = null;
            await gate;
        }
        return lookup(transaction, ...args);
    });
    const first = request(target, 'a');
    const second = request(target, 'b');
    await blocked;
    consensus._transactionValidationState.a.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal((await first).cause, 'consensus_timeout');
    assert.equal(consensus._fundingProofs.entries.size, 0);
    consensus._transactionValidationState.b.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal((await second).cause, 'consensus_timeout');
    assert.deepEqual(timeoutTimings(log).map(timing => timing.fundingSaved), [0, 1]);
    assert.deepEqual([...consensus._fundingProofs.entries.keys()], [parent.transaction_id]);

    const retry = await request(target, 'a');
    assert.equal(retry.cause, 'transaction_invalid_amount');
    assert.equal(retry.transaction_id_fail, bad.transaction_id);
    assert.equal(validationTimings(log).at(-1).fundingHits, 1);
    release();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(validationTimings(log).length, 1);
    assert.equal(peer.transactionValidationResponse.mock.calls.filter(call => call.arguments[2]).length, 3);
});

test('timeout during a late join comparison keeps the revision from before the walk', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    const parent = await payment();
    const target = await payment(parent);
    const log = t.mock.method(console, 'log', () => {});
    const comparison = holdRead(t, consensus, '_validationEvidenceMatches');
    const validate = consensus._validateSpend.bind(consensus);
    let second;
    t.mock.method(consensus, '_validateSpend', async (id, ...args) => {
        if (!second && id === funding.transaction_id) {
            await refresh([input(funding)], 0, parent.transaction_date - 1);
            second = request(target, 'b');
        }
        return validate(id, ...args);
    });
    const first = request(target, 'a');
    await comparison.snapshot;
    for (const slot of Object.values(consensus._transactionValidationState)) {
        slot.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    }
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.ok((await Promise.all([first, second])).every(reply => reply.cause === 'consensus_timeout'));
    assert.equal(consensus._fundingProofs.entries.get(parent.transaction_id).canShare(), false);
    const retry = await request(target);
    assert.equal(retry.cause, 'transaction_double_spend');
    assert.equal(retry.transaction_id_fail, parent.transaction_id);
    assert.equal(validationTimings(log).at(-1).fundingInvalidations, 1);
    comparison.release();
});

for (const cause of ['transaction_invalid_amount', 'transaction_double_spend']) {
    test(`one walk answers later requests for each independently rejected ancestor (${cause})`, {timeout: 30000}, async t => {
        const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
        const disputed = cause === 'transaction_double_spend';
        if (disputed) {
            await refresh([input(funding, 1)]);
        }
        const failed = await refresh([input(funding, 1)], disputed ? 0 : 1);
        const parent = await payment(failed);
        const target = await payment(parent);
        const walks = t.mock.method(consensus, '_validateTransaction');
        const start = Date.now();
        let time = start;
        t.mock.method(Date, 'now', () => time);

        const result = await request(target);
        assert.equal(result.valid, false);
        assert.equal(result.cause, cause);
        assert.equal(result.transaction_id_fail, failed.transaction_id);
        if (disputed) {
            assert.deepEqual(result.transaction_input_double_spend, {
                output_transaction_id: funding.transaction_id,
                output_position: 1,
                output_shard_id: input(funding, 1).output_shard_id
            });
        }
        for (const elapsed of [91000, 3600000]) {
            time = start + elapsed;
            for (const transaction of [failed, parent, target]) {
                assert.deepEqual(await request(transaction), {...result, transaction_id: transaction.transaction_id});
            }
            assert.equal(walks.mock.callCount(), 1);
        }
    });
}

test('a cached ancestor rejection survives an unrelated write but changes when the winner loses another input', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    const winner = await refresh([input(funding, 1), input(funding)]);
    const loser = await refresh([input(funding, 1)]);
    const parent = await payment(loser);
    const target = await payment(parent);
    const walks = t.mock.method(consensus, '_validateTransaction');
    const result = await request(target);
    assert.equal(result.cause, 'transaction_double_spend');
    assert.equal(result.transaction_id_fail, loser.transaction_id);

    await payment(target);
    assert.deepEqual(await request(parent), {...result, transaction_id: parent.transaction_id});
    assert.equal(walks.mock.callCount(), 1);

    // The original output still has the same two spenders. Only the
    // competition for the winner's other input changes.
    await refresh([input(funding)], 0, winner.transaction_date - 1);
    for (const transaction of [parent, loser, target]) {
        assert.ok((await request(transaction)).valid);
    }
});

async function stableOverspendWithWinner(t) {
    const fixture = await setupTracked(t);
    const {main, funding, input, refresh} = fixture;
    const overspend = await refresh([input(funding)], 1);
    const winner = await refresh([input(funding)]);
    await main.setTransactionAsStable(overspend.transaction_id);
    await main.setOutputAsStable(overspend.transaction_id);
    return {...fixture, overspend, winner};
}

for (const winnerFirst of [true, false]) {
    test(`a cached double-spend loser can fund a child whose ${winnerFirst ? 'first' : 'last'} input defeats its rival`, {timeout: 30000}, async t => {
        const {funding, input, refresh, request, overspend, winner} = await stableOverspendWithWinner(t);
        await refresh([input(funding, 1), input(overspend)]);
        const loser = await refresh([input(funding, 1)]);
        const inputs = [input(winner), input(loser)];
        const child = await refresh(winnerFirst ? inputs : inputs.reverse());

        // Alone, the earlier rival can rely on the stable overspend. In
        // the child, the other input forces that overspend to prove its value.
        const loss = await request(loser);
        assert.equal(loss.cause, 'transaction_double_spend');
        assert.equal(loss.transaction_id_fail, loser.transaction_id);
        assert.ok((await request(child)).valid);
        assert.deepEqual(await request(loser), loss);
    });

    test(`a sibling rejection with the winner ${winnerFirst ? 'first' : 'last'} leaves the parent valid on its own`, {timeout: 30000}, async t => {
        const {input, refresh, payment, request, overspend, winner} = await stableOverspendWithWinner(t);
        const parent = await payment(overspend);
        const inputs = [input(winner), input(parent)];
        const child = await refresh(winnerFirst ? inputs : inputs.reverse());
        const loss = await request(child);
        assert.equal(loss.cause, 'transaction_invalid_amount');
        assert.equal(loss.transaction_id_fail, overspend.transaction_id);

        // Even a direct rejection of the stable transaction cannot replace
        // the stability check when the parent is requested without its sibling.
        assert.equal((await request(overspend)).cause, 'transaction_invalid_amount');
        assert.ok((await request(parent)).valid);
        assert.deepEqual(await request(child), loss);
    });
}

test('a retained dispute shares its slot across the deadline while the foreground slot serves another payment', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    const winner = await refresh([input(funding)]);
    const target = await payment();
    const unrelated = await refresh([input(funding, 1)]);
    const walks = t.mock.method(consensus, '_validateTransaction');
    const lookup = holdRead(t, consensus, '_getValidInputOnDoubleSpend');
    const available = t.mock.method(peer, 'transactionValidationAvailable', () => {});
    const timers = t.mock.method(global, 'setTimeout');
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    const first = request(target, 'a');
    await lookup.snapshot;
    const job = consensus._validationJobs.get(target.transaction_id);
    const deadline = timers.mock.calls.find(call => call.result === job.timer);
    assert.equal(deadline.arguments[1], config.CONSENSUS_VALIDATION_WAIT_TIME_MAX);
    clearTimeout(job.timer);
    time += config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    deadline.arguments[0]();
    assert.equal((await first).cause, 'consensus_timeout');
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(job.nodes.size, 0);
    assert.equal(consensus._validationJobs.size, 1);
    assert.equal(consensus._validationResults.get(target.transaction_id), undefined);

    const foreground = holdRead(t, consensus, '_loadVerifiedTransaction');
    const other = request(unrelated, 'live');
    await foreground.snapshot;
    assert.deepEqual(consensus.getBacklogStats().validator, {limit: 2, active: 2, background: 1, waiting: 0});
    assert.equal((await request(winner, 'b')).reason, 'capacity');
    const waiting = network.getWebSocketByID('b');
    waiting.nodeConnectionReady = true;
    consensus.processTransactionValidationRequest({
        transaction_id: winner.transaction_id, request_id: 'ticket', notify_available: true
    }, waiting);
    assert.equal(available.mock.callCount(), 0);
    const retry = request(target, 'a');
    assert.equal(consensus._transactionValidationState.a.job, job);
    lookup.release();
    assert.equal((await retry).cause, 'transaction_double_spend');
    assert.equal(walks.mock.callCount(), 2);
    assert.equal(consensus._validationJobs.size, 1);
    assert.equal(available.mock.callCount(), 1);
    assert.equal(available.mock.calls[0].arguments[0], 'ticket');
    assert.deepEqual(peer.transactionValidationResponse.mock.calls.filter(call => call.arguments[2])
        .map(call => call.arguments[0].cause), ['consensus_timeout', 'transaction_double_spend']);
    foreground.release();
    assert.ok((await other).valid);
    assert.equal(consensus._validationJobs.size, 0);
    assert.deepEqual(consensus._transactionValidationState, {});
});

test('a late join that leaves defers its comparison but the next requester must still prove the winning spend', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request, update} = await setupTracked(t);
    const winner = await refresh([input(funding)]);
    const target = await payment();
    const log = t.mock.method(console, 'log', () => {});
    const lookup = holdRead(t, consensus, '_getValidInputOnDoubleSpend');
    const jobs = t.mock.method(consensus, '_validateTransactionInConsensusRound');
    const compare = t.mock.method(consensus, '_validationEvidenceMatches');
    const first = request(target, 'first');
    await lookup.snapshot;
    consensus._transactionValidationState.first.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal((await first).cause, 'consensus_timeout');
    await update("UPDATE transaction_signature SET signature = 'bad' WHERE transaction_id = ?", winner.transaction_id);
    request(target, 'late');
    consensus.removeValidationRequester({nodeID: 'late', connectionID: 'late'});
    lookup.release();
    await jobs.mock.calls[0].result;
    assert.equal(compare.mock.callCount(), 0);
    assert.equal(validationTimings(log)[0].deferredRechecks, 1);
    assert.equal(consensus._validationResults.get(target.transaction_id).group.canShare(), false);
    const next = await request(target, 'next');
    assert.equal(compare.mock.callCount(), 1);
    assert.equal(next.cause, 'peer_error');
    await wallet._transactionIntegrityRecoveries.get(winner.transaction_id);
});

test('a broken chain finishes without a waiter and expires two hours from completion', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, markInvalid, request} = await setupTracked(t);
    const bad = await refresh([input(funding)], 1);
    await markInvalid(bad);
    const parent = await payment(bad);
    const target = await payment(parent);
    const log = t.mock.method(console, 'log', () => {});
    const walks = t.mock.method(consensus, '_validateTransactionInConsensusRound');
    const start = Date.now();
    let time = start;
    t.mock.method(Date, 'now', () => time);
    expireAt(t, consensus, bad);
    assert.equal((await request(target)).cause, 'consensus_timeout');
    assert.ok(timeoutTimings(log)[0].background);
    await walks.mock.calls[0].result;
    assert.equal(consensus._validationJobs.size, 0);
    assert.equal(peer.transactionValidationResponse.mock.calls.filter(call => call.arguments[2]).length, 1);
    assert.equal(validationTimings(log)[0].cachedVerdicts, 3);

    time = start + 2 * 3600000 - 1;
    for (const transaction of [parent, bad, target]) {
        const reply = await request(transaction);
        assert.equal(reply.transaction_id, transaction.transaction_id);
        assert.equal(reply.cause, 'transaction_invalid_amount');
        assert.equal(reply.transaction_id_fail, bad.transaction_id);
    }
    assert.equal(walks.mock.callCount(), 1);
    time++;
    assert.equal((await request(target)).cause, 'transaction_invalid_amount');
    assert.equal(walks.mock.callCount(), 2);
});

test('a disputed winner and its fully checked funding survive an hour, a stable shortcut does not', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    const winner = await refresh([input(funding)]);
    await payment();
    const target = await payment(winner);
    const walks = t.mock.method(consensus, '_validateTransaction');
    assert.ok((await request(target)).valid);
    const later = Date.now() + 3600000;
    t.mock.method(Date, 'now', () => later);
    assert.ok((await request(winner)).valid);
    assert.ok((await request(target)).valid);
    assert.equal(walks.mock.callCount(), 1);
    assert.equal(consensus._validationResults.get(funding.transaction_id), undefined);
});

test('a disputed walk that ends with missing evidence frees capacity without caching an abstention', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, markInvalid, request} = await setupTracked(t);
    const contender = await refresh([input(funding), {...input(funding), output_transaction_id: 'C'.repeat(50)}]);
    const target = await payment();
    await markInvalid(contender);
    const walks = t.mock.method(consensus, '_validateTransactionInConsensusRound');
    expireAt(t, consensus, contender);
    assert.equal((await request(target)).cause, 'consensus_timeout');
    await walks.mock.calls[0].result;
    assert.equal(consensus._validationJobs.size, 0);
    assert.equal(consensus._validationResults.entries.size, 0);
    assert.equal((await request(target)).cause, 'peer_error');
    assert.equal(walks.mock.callCount(), 2);
});

test('a fresh disputed walk replaces an expired ancestor entry and a clean restart gets the ordinary expiry', {timeout: 30000}, async t => {
    const {consensus, payment, request, update} = await setupTracked(t);
    const parent = await payment();
    const target = await payment(parent);
    const setFlag = flag => update('UPDATE transaction_output SET is_double_spend = ' + flag + ' WHERE transaction_id = ?', target.transaction_id);
    await setFlag(1);
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    const walks = t.mock.method(consensus, '_validateTransaction');
    assert.ok((await request(parent)).valid);
    time += 91000;
    assert.ok((await request(target)).valid);
    time += 3600000;
    assert.ok((await request(parent)).valid);
    assert.equal(walks.mock.callCount(), 2);

    await setFlag(0);
    assert.ok((await request(target)).valid);
    assert.equal(walks.mock.callCount(), 3);
    time += 90000;
    assert.ok((await request(target)).valid);
    assert.equal(walks.mock.callCount(), 4);
});

test('a changed decision can restart with no peers and save the corrected verdict', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    const winner = await refresh([input(funding), input(funding, 1)]);
    const target = await payment();
    assert.equal((await request(target)).cause, 'transaction_double_spend');
    await refresh([input(funding, 1)], 0, winner.transaction_date - 1);
    const comparison = holdRead(t, consensus, '_validationEvidenceMatches');
    const jobs = t.mock.method(consensus, '_validateTransactionInConsensusRound');
    const first = request(target);
    await comparison.snapshot;
    consensus._transactionValidationState.peer.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal((await first).cause, 'consensus_timeout');
    assert.equal(consensus._validationJobs.size, 1);
    comparison.release();
    await jobs.mock.calls[0].result;
    assert.equal(consensus._validationJobs.size, 0);
    assert.ok((await request(target)).valid);
    assert.equal(jobs.mock.callCount(), 1);
    assert.equal(consensus._validationResults.get(winner.transaction_id), undefined);
});

test('reset cancels a detached disputed walk without publishing a result or releasing its replacement', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    await refresh([input(funding)]);
    const target = await payment();
    const lookup = holdRead(t, consensus, '_getValidInputOnDoubleSpend');
    const jobs = t.mock.method(consensus, '_validateTransactionInConsensusRound');
    request(target, 'a');
    await lookup.snapshot;
    consensus.removeValidationRequester({nodeID: 'a', connectionID: 'a'});
    assert.equal(consensus._validationJobs.size, 1);
    consensus.clearState();
    const next = holdRead(t, consensus, '_loadVerifiedTransaction');
    const replacement = request(target, 'b');
    await next.snapshot;
    lookup.release();
    await jobs.mock.calls[0].result;
    assert.equal(consensus._validationResults.entries.size, 0);
    assert.equal(consensus._validationJobs.size, 1);
    assert.equal(peer.transactionValidationResponse.mock.calls.filter(call => call.arguments[2]).length, 0);
    next.release();
    assert.equal((await replacement).cause, 'transaction_double_spend');
    assert.equal(consensus._validationJobs.size, 0);
});

for (const scenario of ['on a quiet ledger', 'after an unrelated write', 'after storing a new child']) {
    test(`a verified parent stops recursion into its funding history ${scenario}`, {timeout: 30000}, async t => {
        const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
        const ancestor = await payment();
        const parent = await payment(ancestor);
        const existingChild = scenario === 'after storing a new child' ? null : await payment(parent);
        assert.ok((await request(parent)).valid);
        if (scenario === 'after an unrelated write') {
            // The common source changes its bookkeeping for the other output.
            await refresh([input(funding, 1)]);
        }

        const child = existingChild ?? await payment(parent);
        const spend = t.mock.method(consensus, '_validateSpend');
        assert.ok((await request(child)).valid);
        const visited = spend.mock.calls.map(call => call.arguments[0]);
        assert.equal(visited[0], child.transaction_id);
        assert.ok(!visited.includes(ancestor.transaction_id));
        assert.ok(!visited.includes(funding.transaction_id));
    });
}

test('a disputed input at a cached funding boundary forces a fresh walk', {timeout: 30000}, async t => {
    const {consensus, funding, payment, request, update} = await setupTracked(t);
    const ancestor = await payment();
    const parent = await payment(ancestor);
    assert.ok((await request(parent)).valid);
    const child = await payment(parent);

    // The existing signature is intact. The stable source must now prove
    // its own input, which lies outside the fixture's recorded history.
    await update('UPDATE transaction_input SET is_double_spend = 1 WHERE transaction_id = ?', funding.transaction_id);
    const spend = t.mock.method(consensus, '_validateSpend');
    const reply = await request(child);
    assert.equal(reply.cause, 'peer_error');
    assert.equal(reply.transaction_id_fail, funding.transaction_input_list[0].output_transaction_id);
    assert.ok(spend.mock.calls.some(call => call.arguments[0] === funding.transaction_id));
});

test('a child that stopped at a verified parent preserves the full depth for its own child', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    const ancestor = await refresh([input(funding), input(funding, 1)]);
    const parent = await payment(ancestor);
    const child = await payment(parent);
    const grandchild = await payment(child);
    const limit = config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX;
    t.after(() => config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = limit);
    config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = 3;

    assert.ok((await request(parent)).valid);
    const spend = t.mock.method(consensus, '_validateSpend');
    assert.ok((await request(child)).valid);
    assert.ok(!spend.mock.calls.some(call => call.arguments[0] === ancestor.transaction_id));
    const reply = await request(grandchild);
    assert.equal(reply.cause, 'transaction_validation_max_depth');
    assert.equal(reply.transaction_id_fail, ancestor.transaction_id);
});

test('a later sibling exposes a stable overspend behind a funding shortcut', {timeout: 30000}, async t => {
    const {overspend, winner, payment, input, refresh, request} = await stableOverspendWithWinner(t);
    const parent = await payment(overspend);
    // Hide the rival one level below the sibling so the first branch can
    // take its shortcut before the shared input comes into view.
    const sibling = await payment(winner);
    const child = await refresh([input(parent), input(sibling)]);
    assert.ok((await request(parent)).valid);

    const log = t.mock.method(console, 'log', () => {});
    const reply = await request(child);
    assert.equal(reply.cause, 'transaction_invalid_amount');
    assert.equal(reply.transaction_id_fail, overspend.transaction_id);
    const [timing] = validationTimings(log);
    assert.equal(timing.fundingShortcuts, 1);
    assert.equal(timing.restarts, 1);
});

test('a late peer rechecks a funding shortcut after a deeper competing spend arrives', {timeout: 30000}, async t => {
    const {consensus, payment, request, funding, input, refresh} = await setupTracked(t);
    const ancestor = await payment();
    const parent = await payment(ancestor);
    const child = await payment(parent);
    assert.ok((await request(parent)).valid);

    const log = t.mock.method(console, 'log', () => {});
    const {snapshot, release} = holdRead(t, consensus, '_validateTransaction');
    const first = request(child, 'first');
    await snapshot;
    await refresh([input(funding)], 0, ancestor.transaction_date - 1);
    const second = request(child, 'second');
    release();
    const [a, b] = await Promise.all([first, second]);
    assert.deepEqual(a, b);
    assert.equal(a.cause, 'transaction_double_spend');
    assert.equal(a.transaction_id_fail, ancestor.transaction_id);
    const [timing] = validationTimings(log);
    assert.equal(timing.requesters, 2);
    assert.equal(timing.fundingShortcuts, 1);
    assert.equal(timing.restarts, 1);
});

test('a winning disputed parent funds a child only while its rival remains verifiable', {timeout: 30000}, async t => {
    const {payment, request, update} = await setupTracked(t);
    const winner = await payment();
    const rival = await payment();
    const child = await payment(winner);
    assert.ok((await request(winner)).valid);
    const log = t.mock.method(console, 'log', () => {});
    assert.ok((await request(child)).valid);
    assert.equal(validationTimings(log)[0].fundingShortcuts, 1);

    await update("UPDATE transaction_signature SET signature = 'bad' WHERE transaction_id = ?", rival.transaction_id);
    const reply = await request(child);
    await wallet._transactionIntegrityRecoveries.get(rival.transaction_id);
    assert.equal(reply.cause, 'peer_error');
    assert.equal(reply.transaction_id_fail, rival.transaction_id);
    assert.equal(validationTimings(log).at(-1).fundingShortcuts, 0);
});

test('a write after a funding shortcut reopens the skipped branch without a late peer', {timeout: 30000}, async t => {
    const {consensus, main, funding, input, refresh, payment, request} = await setupTracked(t);
    const ancestor = await payment();
    const parent = await payment(ancestor);
    const right = await refresh([input(funding, 1)]);
    const sibling = await payment(right);
    await main.setTransactionAsStable(sibling.transaction_id);
    await main.setOutputAsStable(sibling.transaction_id);
    const child = await refresh([input(parent), input(sibling)]);
    assert.ok((await request(parent)).valid);

    let inserted = false;
    const validate = consensus._validateSpend.bind(consensus);
    t.mock.method(consensus, '_validateSpend', async (id, context, ...args) => {
        if (!inserted && id === sibling.transaction_id && context.work.counts.fundingShortcuts === 1) {
            await refresh([input(funding)], 0, ancestor.transaction_date - 1);
            inserted = true;
        }
        return validate(id, context, ...args);
    });
    const reply = await request(child);
    assert.ok(inserted);
    assert.equal(reply.cause, 'transaction_double_spend');
    assert.equal(reply.transaction_id_fail, ancestor.transaction_id);
});

test('a different payment can stop at an independently proven shared ancestor', {timeout: 30000}, async t => {
    const {consensus, funding, input, store, refresh, payment, request} = await setupTracked(t);
    const source = await refresh([input(funding), input(funding, 1)]);
    const shared = await store([input(source)], [3000, 3000]);
    const one = await payment(shared);
    const two = await refresh([input(shared, 1)]);
    assert.ok((await request(one)).valid);
    assert.equal(consensus._validationResults.get(shared.transaction_id), undefined);

    const visit = t.mock.method(consensus, '_validateSpend');
    const log = t.mock.method(console, 'log', () => {});
    assert.ok((await request(two)).valid);
    assert.equal(validationTimings(log)[0].fundingShortcuts, 1);
    assert.deepEqual(visit.mock.calls.map(call => call.arguments[0]), [two.transaction_id, shared.transaction_id]);
    consensus.invalidateValidationResult(source.transaction_id);
    assert.equal(consensus._validationResults.get(two.transaction_id), undefined);
    assert.equal(consensus._validationResults.get(one.transaction_id), undefined);
});

test('an expired or explicitly invalidated parent cannot supply a pending shortcut', {timeout: 30000}, async t => {
    const {consensus, payment, request} = await setupTracked(t);
    const parent = await payment();
    const child = await payment(parent);
    assert.ok((await request(parent)).valid);
    const log = t.mock.method(console, 'log', () => {});
    const {snapshot, release} = holdRead(t, consensus, '_validateTransaction');
    const pending = request(child);
    await snapshot;
    consensus.invalidateValidationResult(parent.transaction_id);
    release();
    assert.ok((await pending).valid);
    const [timing] = validationTimings(log);
    assert.equal(timing.fundingShortcuts, 1);
    assert.equal(timing.restarts, 1);
});

for (const cause of ['transaction_invalid_amount', 'transaction_double_spend']) {
    test(`two children reuse one ${cause} proof without renewing it`, {timeout: 30000}, async t => {
        const {consensus, funding, failed, first, second, request} = await failedFundingChildren(t, cause);
        const start = Date.now();
        let time = start;
        t.mock.method(Date, 'now', () => time);
        const log = t.mock.method(console, 'log', () => {});
        const expand = t.mock.method(consensus, '_validateSpendInputs');
        const expansions = () => expand.mock.calls.filter(call => call.arguments[0].transaction.transaction_id === failed.transaction_id).length;
        const loss = await request(first);
        assert.equal(loss.valid, false);
        assert.equal(loss.cause, cause);
        assert.equal(loss.transaction_id_fail, failed.transaction_id);
        assert.deepEqual(loss.transaction_input_double_spend, cause === 'transaction_double_spend' ? {
            output_transaction_id: funding.transaction_id, output_position: 0, output_shard_id: funding.shard_id
        } : undefined);
        const original = consensus._validationResults.get(failed.transaction_id);
        assert.equal(original.group.created, start);

        time += 3600000;
        assert.deepEqual(await request(second), {...loss, transaction_id: second.transaction_id});
        assert.equal(validationTimings(log).at(-1).negativeFundingShortcuts, 1);
        assert.equal(consensus._validationResults.get(failed.transaction_id), original);
        assert.equal(original.group.created, start);
        time = start + 2 * 3600000 - 1;
        assert.deepEqual(await request(failed), {...loss, transaction_id: failed.transaction_id});
        assert.equal(expansions(), 1);
        time++;
        assert.equal(consensus._validationResults.get(failed.transaction_id), undefined);
        assert.equal(consensus._validationResults.get(second.transaction_id), undefined);
        assert.equal((await request(failed)).cause, cause);
        assert.equal(expansions(), 2);
    });
}

test('an unrelated spend preserves a cached negative funding proof', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, failed, first, second, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const loss = await request(first);
    assert.equal(loss.cause, 'transaction_invalid_amount');
    const original = consensus._validationResults.get(failed.transaction_id);
    await refresh([input(funding, 1)]);
    const log = t.mock.method(console, 'log', () => {});
    assert.deepEqual(await request(second), {...loss, transaction_id: second.transaction_id});
    assert.equal(validationTimings(log)[0].negativeFundingShortcuts, 1);
    assert.equal(consensus._validationResults.get(failed.transaction_id), original);
});

for (const during of [false, true]) {
    test(`a rival loses its other input ${during ? 'during a negative funding shortcut without a late peer' : 'before a second child requests validation'}`, {timeout: 30000}, async t => {
        const {consensus, funding, input, refresh, winner, failed, first, second, request} = await failedFundingChildren(t, 'transaction_double_spend');
        assert.equal((await request(first)).cause, 'transaction_double_spend');
        const log = t.mock.method(console, 'log', () => {});
        const gate = during && holdRead(t, consensus, '_validateTransaction');
        const pending = during && request(second);
        if (during) {
            await gate.snapshot;
        }
        // The earlier winner needs both outputs. Losing the second frees
        // the first for the previously rejected parent and both children.
        await refresh([input(funding, 1)], 0, winner.transaction_date - 1);
        if (during) {
            gate.release();
        }
        assert.ok((await (pending || request(second))).valid);
        const [timing] = validationTimings(log);
        assert.equal(timing.negativeFundingShortcuts, during ? 1 : 0);
        assert.equal(timing.restarts, during ? 1 : 0);
        assert.ok((await request(failed)).valid);
        assert.ok((await request(first)).valid);
    });
}

test('a proven invalid input address preserves the original message across descendants', {timeout: 30000}, async t => {
    const {consensus, funding, input, store, payment, request} = await setupTracked(t);
    const wrong = {...input(funding), address_key_identifier: walletAddress(newKey()).address_key_identifier};
    const failed = await store([wrong], [wrong.amount - config.TRANSACTION_FEE_PROXY]);
    const parent = await payment(failed);
    const target = await payment(parent);
    const loss = await request(failed);
    assert.equal(loss.cause, 'transaction_invalid');
    assert.equal(loss.message, 'invalid input address');
    const original = consensus._validationResults.get(failed.transaction_id);
    const log = t.mock.method(console, 'log', () => {});
    assert.deepEqual(await request(target), {...loss, transaction_id: target.transaction_id});
    assert.equal(validationTimings(log)[0].negativeFundingShortcuts, 1);
    assert.deepEqual(await request(parent), {...loss, transaction_id: parent.transaction_id});
    consensus.invalidateValidationResult(target.transaction_id);
    assert.equal(consensus._validationResults.get(failed.transaction_id), original);
    assert.deepEqual(await request(failed), loss);
});

test('a stored invalid flag still requires a proven rejection and a current snapshot', {timeout: 30000}, async t => {
    const {consensus, first, second, failed, request, markInvalid} = await failedFundingChildren(t, 'transaction_invalid_amount');
    await markInvalid(failed);
    const log = t.mock.method(console, 'log', () => {});
    const loss = await request(first);
    assert.equal(loss.cause, 'transaction_invalid_amount');
    assert.deepEqual(await request(second), {...loss, transaction_id: second.transaction_id});
    assert.deepEqual(validationTimings(log).map(row => row.negativeFundingShortcuts), [0, 1]);
    consensus.invalidateValidationResult(failed.transaction_id);
    assert.equal(consensus._validationResults.get(second.transaction_id), undefined);
    assert.deepEqual(await request(second), {...loss, transaction_id: second.transaction_id});
    assert.equal(validationTimings(log).at(-1).negativeFundingShortcuts, 0);
});

test('a cached rejection cannot skip a funding depth limit', {timeout: 30000}, async t => {
    const {failed, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const limit = config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX;
    config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = 1;
    t.after(() => config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = limit);
    assert.equal((await request(failed)).cause, 'transaction_invalid_amount');
    const log = t.mock.method(console, 'log', () => {});
    const reply = await request(first);
    assert.equal(reply.cause, 'transaction_validation_max_depth');
    assert.equal(reply.transaction_id_fail, failed.transaction_id);
    assert.equal(validationTimings(log)[0].negativeFundingShortcuts, 0);
});

test('a rejected proof comparison retains its slot when the peer times out', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, failed, first, second, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const loss = await request(first);
    await refresh([input(funding, 1)]);
    const jobs = t.mock.method(consensus, '_validateTransactionInConsensusRound');
    const gate = holdRead(t, consensus, '_checkFundingResult');
    const pending = request(second);
    await gate.snapshot;
    consensus._transactionValidationState.peer.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal((await pending).cause, 'consensus_timeout');
    assert.ok(consensus._validationJobs.has(second.transaction_id));
    gate.release();
    await jobs.mock.calls[0].result;
    assert.equal(consensus._validationJobs.size, 0);
    assert.deepEqual(await request(second), {...loss, transaction_id: second.transaction_id});
    assert.equal(jobs.mock.callCount(), 1);
    assert.equal(consensus._validationResults.get(failed.transaction_id).result.cause, 'transaction_invalid_amount');
});

test('a proven payload rejection stops a new child without rechecking the invalid signer', {timeout: 30000}, async t => {
    const {consensus, funding, input, store, payment, request} = await setupTracked(t);
    const wrongOwner = {...input(funding), ...walletAddress(newKey())};
    const failed = await store([wrongOwner], [wrongOwner.amount - config.TRANSACTION_FEE_PROXY]);
    const child = await payment(failed);
    const loss = await request(failed);
    assert.equal(loss.cause, 'transaction_invalid');
    assert.equal(loss.message, 'transaction_object_invalid');
    const verify = t.mock.method(consensus, '_verifyTransactionPayload');
    const log = t.mock.method(console, 'log', () => {});
    assert.deepEqual(await request(child), {...loss, transaction_id: child.transaction_id});
    assert.equal(validationTimings(log)[0].negativeFundingShortcuts, 1);
    assert.deepEqual(verify.mock.calls.map(call => call.arguments[0].transaction_id), [child.transaction_id]);
});

test('a change to the winning spend reopens every linked negative decision', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, payment, request} = await setupTracked(t);
    const winner = await refresh([input(funding), input(funding, 1)]);
    const loser = await payment();
    const parent = await payment(loser);
    const child = await payment(parent);
    const loss = await request(loser);
    assert.equal(loss.cause, 'transaction_double_spend');
    const original = consensus._validationResults.get(loser.transaction_id);
    const log = t.mock.method(console, 'log', () => {});
    for (const transaction of [parent, child]) {
        assert.deepEqual(await request(transaction), {...loss, transaction_id: transaction.transaction_id});
        assert.equal(validationTimings(log).at(-1).negativeFundingShortcuts, 1);
    }
    assert.equal(consensus._validationResults.get(loser.transaction_id), original);
    await refresh([input(funding, 1)], 0, winner.transaction_date - 1);
    assert.ok((await request(child)).valid);
    assert.equal(validationTimings(log).at(-1).resultCache, 'invalidated');
    assert.ok((await request(parent)).valid);
    assert.ok((await request(loser)).valid);
});

for (const cause of ['transaction_invalid_amount', 'transaction_double_spend']) {
    test(`disk proof for ${cause} preserves the failed ancestor across an unrelated write and restart`, {timeout: 30000}, async t => {
        const {consensus, payment, failed, first, second, request} = await failedFundingChildren(t, cause);
        const restart = await useDiskProofs(t, consensus);
        const loss = await request(first);
        assert.equal(loss.cause, cause);
        assert.equal(loss.transaction_id_fail, failed.transaction_id);
        const validator = await restart(() => payment(first));
        const expand = t.mock.method(validator, '_validateSpendInputs');
        const log = t.mock.method(console, 'log', () => {});
        const expected = {...loss, transaction_id: second.transaction_id};
        assert.deepEqual(await request(second, 'peer', validator), expected);
        assert.deepEqual(expand.mock.calls.map(call => call.arguments[0].transaction.transaction_id), [second.transaction_id]);
        const [timing] = validationTimings(log);
        assert.equal(timing.diskProofHits, 1);
        assert.equal(timing.negativeFundingShortcuts, 1);
        assert.ok(timing.diskProofMs >= 0);

        // Saving the child must leave the ledger's quiet revision unchanged.
        await validator._proofStore.drain();
        assert.deepEqual(await request(second, 'peer', validator), expected);
        assert.equal(validationTimings(log).at(-1).resultCache, 'hit');
        assert.equal(validationTimings(log).at(-1).diskProofReads, 0);
    });
}

test('a disk proof with too many funding sources still checks its spenders and answers direct requests', {timeout: 30000}, async t => {
    const {consensus, failed, request} = await failedFundingChildren(t, 'transaction_double_spend');
    const restart = await useDiskProofs(t, consensus);
    const loss = await request(failed);
    assert.equal(loss.cause, 'transaction_double_spend');
    const validator = await restart();
    const check = validator._checkValidationEvidence.bind(validator);
    t.mock.method(validator, '_checkValidationEvidence', (job, evidence) => {
        // Fill just the optional overlap index, keeping the real proof and ledger small.
        for (let i = 0; i < 65536; i++) {
            evidence.sources.set(String(i), 0);
        }
        return check(job, evidence);
    });
    const probes = t.mock.method(validator, '_lookupSpenders');
    const walks = t.mock.method(validator, '_validateTransaction');
    assert.deepEqual(await request(failed, 'direct', validator), loss);
    assert.ok(probes.mock.callCount() > 0);
    assert.equal(walks.mock.callCount(), 0);
    assert.equal(validator._validationResults.get(failed.transaction_id).group.sources, undefined);
});

test('a linked disk proof preserves the original invalid address message through two children', {timeout: 30000}, async t => {
    const {consensus, funding, input, store, payment, request} = await setupTracked(t);
    const restart = await useDiskProofs(t, consensus);
    const wrong = {...input(funding), address_key_identifier: walletAddress(newKey()).address_key_identifier};
    const failed = await store([wrong], [wrong.amount - config.TRANSACTION_FEE_PROXY]);
    const parent = await payment(failed);
    const child = await payment(parent);
    const loss = await request(failed);
    assert.equal(loss.cause, 'transaction_invalid');
    assert.equal(loss.message, 'invalid input address');
    await request(parent);
    const expected = {...loss, transaction_id: child.transaction_id};
    assert.deepEqual(await request(child), expected);

    const validator = await restart();
    const walks = t.mock.method(validator, '_validateTransaction');
    const log = t.mock.method(console, 'log', () => {});
    assert.deepEqual(await request(child, 'peer', validator), expected);
    assert.equal(validationTimings(log)[0].diskProofHits, 1);
    assert.equal(walks.mock.callCount(), 0);
});

test('a disk proof survives RAM expiry but needs a new evidence check before another quiet hit', {timeout: 30000}, async t => {
    const {consensus, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    await useDiskProofs(t, consensus);
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    t.mock.method(ntp, 'now', () => new Date(time));
    const loss = await request(first);
    await consensus._proofStore.drain();
    const log = t.mock.method(console, 'log', () => {});
    const checks = t.mock.method(consensus, '_checkValidationEvidence');
    const walks = t.mock.method(consensus, '_validateTransaction');
    time += 2 * 3600000;
    assert.equal(consensus._validationResults.get(first.transaction_id), undefined);
    assert.deepEqual(await request(first), loss);
    assert.deepEqual(await request(first), loss);
    assert.equal(checks.mock.callCount(), 1);
    assert.equal(walks.mock.callCount(), 0);
    const [cold, hot] = validationTimings(log);
    assert.equal(cold.diskProofHits, 1);
    assert.equal(hot.resultCache, 'hit');
    assert.equal(hot.diskProofReads, 0);
});

for (const during of [false, true]) {
    test(`a rival loses its other input ${during ? 'during a disk proof comparison' : 'while the proof store is closed'}`, {timeout: 30000}, async t => {
        const {consensus, funding, input, refresh, failed, winner, first, request} = await failedFundingChildren(t, 'transaction_double_spend');
        const restart = await useDiskProofs(t, consensus);
        assert.equal((await request(failed)).cause, 'transaction_double_spend');
        assert.equal((await request(first)).cause, 'transaction_double_spend');
        const change = () => refresh([input(funding, 1)], 0, winner.transaction_date - 1);
        const validator = await restart(during ? undefined : change);
        assert.ok(validator._proofStore.has(first.transaction_id));
        const log = t.mock.method(console, 'log', () => {});
        const gate = during && holdRead(t, validator, '_checkValidationEvidence');
        const pending = request(first, 'peer', validator);
        if (during) {
            await gate.snapshot;
            await change();
            gate.release();
        }
        assert.ok((await pending).valid);
        const [timing] = validationTimings(log);
        assert.ok(timing.diskProofReads > 0);
        assert.equal(timing.diskProofHits, 0);
        if (!during) {
            assert.ok(timing.diskProofInvalidations > 0);
        }
        assert.ok((await request(failed, 'peer', validator)).valid);
    });
}

test('a promoted disk proof detects a write at the end of a later RAM recheck', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, failed, winner, first, payment, request} = await failedFundingChildren(t, 'transaction_double_spend');
    const restart = await useDiskProofs(t, consensus);
    await request(failed);
    const loss = await request(first);
    const validator = await restart();
    assert.deepEqual(await request(first, 'peer', validator), loss);
    assert.ok(validator._validationResults.get(first.transaction_id).group.diskKey);
    await payment(first);
    const gate = holdRead(t, validator, '_checkValidationEvidence');
    const pending = request(first, 'peer', validator);
    await gate.snapshot;
    await refresh([input(funding, 1)], 0, winner.transaction_date - 1);
    gate.release();
    assert.ok((await pending).valid);
});

test('a different clock offset after restart permits a disk proof when corrected time advanced', {timeout: 30000}, async t => {
    const {consensus, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const restart = await useDiskProofs(t, consensus);
    const loss = await request(first);
    const previous = ntp.offset;
    t.after(() => ntp.offset = previous);
    const validator = await restart(() => {
        ntp.offset = previous + 125;
        t.mock.method(ntp, 'now', () => new Date(Date.now() + ntp.offset));
    });
    const log = t.mock.method(console, 'log', () => {});
    assert.deepEqual(await request(first, 'peer', validator), loss);
    assert.equal(validationTimings(log)[0].diskProofHits, 1);
});

test('a configuration without a disk budget uses 5 GiB and honors smaller or disabled overrides', async t => {
    const validator = new WalletTransactionConsensus();
    validator.clearState();
    const folder = await mkdtemp(path.join(os.tmpdir(), 'millix-cache-budget-'));
    const previous = config.CONSENSUS_VALIDATION_PROOF_CACHE_MIB;
    t.after(async () => {
        config.CONSENSUS_VALIDATION_PROOF_CACHE_MIB = previous;
        await validator.stop();
        await rm(folder, {recursive: true, force: true});
    });
    delete config.CONSENSUS_VALIDATION_PROOF_CACHE_MIB;
    await validator._openValidationProofStore(folder);
    assert.equal(validator._proofStore._maxBytes, 5 * 1024 ** 3);
    config.CONSENSUS_VALIDATION_PROOF_CACHE_MIB = 32;
    await validator._openValidationProofStore(folder);
    assert.equal(validator._proofStore._maxBytes, 32 * 1024 ** 2);
    config.CONSENSUS_VALIDATION_PROOF_CACHE_MIB = 0;
    await validator._openValidationProofStore(folder);
    assert.ok(!validator._proofStore);
});

test('disabled and unavailable disk proof storage leave memory validation operational', {timeout: 30000}, async t => {
    const {consensus, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const folder = await mkdtemp(path.join(os.tmpdir(), 'millix-disabled-'));
    t.after(async () => {
        await consensus.stop();
        await rm(folder, {recursive: true, force: true});
    });
    const errors = t.mock.method(console, 'error', () => {});
    await consensus._openValidationProofStore(folder, 0);
    assert.ok(!consensus._proofStore);
    assert.equal(errors.mock.callCount(), 0);
    const loss = await request(first);
    assert.equal(loss.cause, 'transaction_invalid_amount');
    consensus.clearState();
    await consensus._openValidationProofStore(path.join(folder, 'absent'));
    assert.ok(!consensus._proofStore);
    assert.equal(errors.mock.callCount(), 1);
    assert.deepEqual(await request(first), loss);
    assert.equal(consensus._validationResults.get(first.transaction_id).result.cause, loss.cause);
});

test('a disk proof cannot override a new stable funding boundary', {timeout: 30000}, async t => {
    const {consensus, main, failed, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const restart = await useDiskProofs(t, consensus);
    assert.equal((await request(first)).cause, 'transaction_invalid_amount');
    const validator = await restart(async () => {
        await main.setTransactionAsStable(failed.transaction_id);
        await main.setOutputAsStable(failed.transaction_id);
    });
    const log = t.mock.method(console, 'log', () => {});
    assert.ok((await request(first, 'peer', validator)).valid);
    assert.equal(validationTimings(log)[0].diskProofHits, 0);
    // A direct request must still prove the stable transaction's inputs.
    assert.equal((await request(failed, 'peer', validator)).cause, 'transaction_invalid_amount');
});

test('a disk proof cannot reject a child whose other input defeats the earlier spender', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, request, overspend, winner} = await stableOverspendWithWinner(t);
    const restart = await useDiskProofs(t, consensus);
    await refresh([input(funding, 1), input(overspend)]);
    const loser = await refresh([input(funding, 1)]);
    const child = await refresh([input(loser), input(winner)]);
    const loss = await request(loser);
    assert.equal(loss.cause, 'transaction_double_spend');
    const validator = await restart();
    assert.ok(validator._proofStore.has(loser.transaction_id));
    assert.ok((await request(child, 'peer', validator)).valid);
    assert.deepEqual(await request(loser, 'peer', validator), loss);
});

test('a local invalid flag and a proxy rejection cannot create disk proofs', {timeout: 30000}, async t => {
    const {consensus, funding, input, refresh, markInvalid, request} = await setupTracked(t);
    const restart = await useDiskProofs(t, consensus);
    const valid = await refresh([input(funding)]);
    await markInvalid(valid);
    const proxy = await refresh([input(funding, 1)], 1);
    consensus.addTransactionToCache(proxy);
    assert.ok((await request(valid)).valid);
    assert.equal((await request(proxy)).cause, 'transaction_invalid_amount');
    const validator = await restart();
    assert.equal(validator._proofStore.has(valid.transaction_id), false);
    assert.equal(validator._proofStore.has(proxy.transaction_id), false);
});

for (const change of ['depth policy', 'clock rollback']) {
    test(`a disk proof cannot override a ${change}`, {timeout: 30000}, async t => {
        const {consensus, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
        const restart = await useDiskProofs(t, consensus);
        assert.equal((await request(first)).cause, 'transaction_invalid_amount');
        const validator = await restart(() => {
            if (change === 'depth policy') {
                const limit = config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX;
                t.after(() => config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = limit);
                config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX = 1;
            }
            else {
                t.mock.method(ntp, 'now', () => new Date((first.transaction_date - config.TRANSACTION_CLOCK_SKEW_TOLERANCE) * 1000));
            }
        });
        const log = t.mock.method(console, 'log', () => {});
        const result = await request(first, 'peer', validator);
        assert.equal(result.message || result.cause, change === 'depth policy' ? 'transaction_validation_max_depth' : 'transaction_date_invalid');
        assert.equal(validationTimings(log)[0].diskProofHits, 0);
    });
}

test('explicit invalidation removes a disk proof and every child depending on it before restart', {timeout: 30000}, async t => {
    const {consensus, funding, failed, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const restart = await useDiskProofs(t, consensus);
    await request(failed);
    const loss = await request(first);
    // Invalidation can arrive before the child write has finished.
    consensus.invalidateValidationResult(funding.transaction_id);
    const validator = await restart();
    assert.equal(validator._proofStore.has(failed.transaction_id), false);
    assert.equal(validator._proofStore.has(first.transaction_id), false);
    const log = t.mock.method(console, 'log', () => {});
    assert.deepEqual(await request(first, 'peer', validator), loss);
    assert.equal(validationTimings(log)[0].diskProofReads, 0);
});

test('a disk proof invalidated during its read cannot be promoted or bypass a fresh walk', {timeout: 30000}, async t => {
    const {consensus, failed, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const restart = await useDiskProofs(t, consensus);
    const loss = await request(first);
    const validator = await restart();
    assert.ok(validator._proofStore.has(first.transaction_id));
    const log = t.mock.method(console, 'log', () => {});
    const expand = t.mock.method(validator, '_validateSpendInputs');
    const gate = holdRead(t, validator._proofStore, 'get');
    const pending = request(first, 'peer', validator);
    await gate.snapshot;
    validator.invalidateValidationResult(failed.transaction_id);
    gate.release();
    assert.deepEqual(await pending, loss);
    assert.ok(expand.mock.calls.some(call => call.arguments[0].transaction.transaction_id === failed.transaction_id));
    assert.equal(validationTimings(log)[0].diskProofHits, 0);
});

test('a disk proof comparison retains one slot through timeout and serves a late peer', {timeout: 30000}, async t => {
    const {consensus, first, request} = await failedFundingChildren(t, 'transaction_double_spend');
    const restart = await useDiskProofs(t, consensus);
    const loss = await request(first);
    const validator = await restart();
    assert.ok(validator._proofStore.has(first.transaction_id));
    const log = t.mock.method(console, 'log', () => {});
    const gate = holdRead(t, validator, '_checkValidationEvidence');
    const pending = request(first, 'early', validator);
    await gate.snapshot;
    validator._transactionValidationState.early.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    await validator.doConsensusTransactionValidationWatchDog();
    assert.equal((await pending).cause, 'consensus_timeout');
    assert.ok(validator._validationJobs.has(first.transaction_id));
    const late = request(first, 'late', validator);
    gate.release();
    assert.deepEqual(await late, loss);
    assert.equal(validator._validationJobs.size, 0);
    assert.equal(validator._checkValidationEvidence.mock.callCount(), 1);
    const [timing] = validationTimings(log);
    assert.equal(timing.requesters, 2);
    assert.equal(timing.background, true);
    assert.equal(timing.diskProofHits, 1);
});

test('reset during a disk proof read prevents the old job from publishing its verdict', {timeout: 30000}, async t => {
    const {consensus, first, request} = await failedFundingChildren(t, 'transaction_invalid_amount');
    const restart = await useDiskProofs(t, consensus);
    await request(first);
    const validator = await restart();
    assert.ok(validator._proofStore.has(first.transaction_id));
    const jobs = t.mock.method(validator, '_validateTransactionInConsensusRound');
    const gate = holdRead(t, validator._proofStore, 'get');
    peer.transactionValidationResponse.mock.resetCalls();
    request(first, 'peer', validator);
    await gate.snapshot;
    validator.clearState();
    gate.release();
    await jobs.mock.calls[0].result;
    assert.equal(validator._validationJobs.size, 0);
    assert.equal(validator._validationResults.get(first.transaction_id), undefined);
    assert.equal(peer.transactionValidationResponse.mock.calls.filter(call => call.arguments[2]).length, 0);
});
