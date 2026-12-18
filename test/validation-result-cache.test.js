import {test} from 'node:test';
import assert from 'node:assert/strict';
import ValidationResultCache, {validationPolicy} from '../core/wallet/validation-result-cache';
import FundingProofCache from '../core/wallet/funding-proof-cache';
import database from '../database/database';

function job(id, payload = '') {
    return {
        id, policy: validationPolicy(), canShare: () => true, work: {},
        evidence: {
            transactions: new Map([[id, {transaction: {transaction_id: id, payload}, stable: true}]]),
            probes: [], missing: new Set()
        }
    };
}

test('completed results are bounded by count and snapshot bytes, including large payments', () => {
    const cache = new ValidationResultCache();
    for (let i = 0; i <= 256; i++) {
        cache.save(job(String(i)), {valid: true});
    }
    assert.equal(cache.entries.size, 256);
    assert.equal(cache.get('0'), undefined);
    assert.ok(cache.get('1'));
    const large = 'a'.repeat(5 * 1024 * 1024);
    cache.save(job('large', large), {valid: true});
    cache.save(job('next', large), {valid: true});
    assert.equal(cache.entries.size, 1);
    assert.equal(cache.bytes, cache.get('next').snapshot.length);
    cache.save(job('oversize', large + large), {valid: true});
    assert.equal(cache.get('oversize'), undefined);
    cache.delete('next');
    assert.equal(cache.bytes, 0);
});

test('the result and evidence are detached and a rule change invalidates both', t => {
    const addresses = {supportedVersionSet: new Set(['v1']), addressVersionList: [{version: 'v1', regex_pattern: 'a'}]};
    t.mock.method(database, 'getRepository', () => addresses);
    const cache = new ValidationResultCache();
    const original = job('payment');
    const reply = {valid: false, cause: 'transaction_double_spend', transaction_input_double_spend: {output_position: 1}};
    cache.save(original, reply);
    reply.transaction_input_double_spend.output_position = 2;
    original.evidence.transactions.clear();
    const entry = cache.get('payment');
    assert.equal(entry.result.transaction_input_double_spend.output_position, 1);
    assert.equal(cache.restore(entry).transactions.size, 1);
    addresses.supportedVersionSet.delete('v1');
    assert.equal(cache.get('payment'), undefined);
    assert.equal(cache.bytes, 0);
});

test('funding steps have independent bounded storage and cannot be mutated by a consumer', () => {
    const cache = new FundingProofCache();
    const save = (id, payload) => {
        const validation = job(id, payload);
        validation.evidence.steps = new Set([id]);
        cache.save(validation);
    };
    const policy = validationPolicy();
    const large = 'a'.repeat(5 * 1024 * 1024);
    save('first', large);
    save('next', large);
    save('oversize', large + large);
    assert.equal(cache.entries.size, 1);
    assert.equal(cache.bytes, cache.get('next', policy).snapshot.length);
    save('small', 'original');
    cache.restore(cache.get('small', policy)).transaction.payload = 'changed';
    assert.equal(cache.restore(cache.get('small', policy)).transaction.payload, 'original');
    assert.equal(cache.get('small', 'changed policy'), undefined);
    cache.delete('next');
    assert.equal(cache.bytes, 0);
});

test('proxy, incomplete, untrusted or time-dependent evidence cannot create a funding proof', () => {
    const cache = new FundingProofCache();
    for (const change of [
        validation => validation.evidence.usedProxy = true,
        validation => validation.evidence.missing.add('missing'),
        validation => validation.evidence.unavailable = true,
        validation => validation.work.uncacheable = true,
        validation => validation.evidence.transactions.get('candidate').stored = {transaction_signature_list: [{signer_data: null}]}
    ]) {
        const validation = job('candidate');
        validation.evidence.steps = new Set(['candidate']);
        change(validation);
        cache.save(validation);
        assert.equal(cache.entries.size, 0);
    }
});
