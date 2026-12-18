import {test} from 'node:test';
import assert from 'node:assert/strict';
import ValidationResultCache, {diskCandidate, sameValidationRecord, validationPolicy} from '../core/wallet/validation-result-cache';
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

test('a large dispute shares one compact proof across verdicts and evicts them together', () => {
    const cache = new ValidationResultCache();
    const walk = job('dispute');
    walk.evidence.disputed = true;
    walk.evidence.verdicts = new Map();
    for (let i = 0; i < 128; i++) {
        const id = 'ancestor-' + i;
        walk.evidence.transactions.set(id, {transaction: {transaction_id: id}, stable: false});
        walk.evidence.verdicts.set(id, null);
    }
    const failure = {cause: 'transaction_invalid_amount', transaction_id_fail: 'ancestor-0'};
    walk.evidence.verdicts.set('ancestor-0', failure);
    assert.equal(cache.save(walk, {valid: true}), 129);
    const parent = cache.get('ancestor-0');
    const root = cache.get('dispute');
    assert.equal(parent.snapshot, root.snapshot);
    assert.equal(cache.bytes, root.snapshot.length);
    assert.equal(parent.result.cause, failure.cause);
    const records = cache.restore(parent).transactions;
    assert.equal(records.size, 129);
    const current = walk.evidence.transactions.get('ancestor-0');
    assert.ok(records.get('ancestor-0').digest);
    assert.ok(sameValidationRecord(records.get('ancestor-0'), current));
    assert.ok(!sameValidationRecord(records.get('ancestor-0'), {...current, stable: true}));
    for (let i = 0; i < 300; i++) {
        cache.save(job('ordinary-' + i), {valid: true});
    }
    assert.equal(cache.get('ancestor-0'), parent);
    assert.equal(cache.get('dispute'), root);
    assert.equal(cache.groups.size, 256);
    cache.invalidate('ancestor-127');
    assert.equal(cache.get('ancestor-0'), undefined);
    assert.equal(cache.get('dispute'), undefined);
    assert.equal(cache.entries.size, 255);
});

test('superseding an ancestor verdict preserves separate snapshots and their accounting', () => {
    const cache = new ValidationResultCache();
    for (const id of ['one', 'two']) {
        const walk = job(id);
        walk.evidence.disputed = true;
        walk.evidence.transactions.set('parent', {transaction: {transaction_id: 'parent'}, stable: false});
        walk.evidence.verdicts = new Map([['parent', null]]);
        cache.save(walk, {valid: true});
    }
    assert.equal(cache.bytes, cache.get('one').snapshot.length + cache.get('two').snapshot.length);
    cache.invalidate('one');
    assert.equal(cache.get('one'), undefined);
    assert.equal(cache.get('parent').group, cache.get('two').group);
    assert.equal(cache.bytes, cache.get('two').snapshot.length);
    cache.invalidate('parent');
    assert.equal(cache.entries.size, 0);
    assert.equal(cache.bytes, 0);
});

test('only independent negative verdicts go to disk, even inside a valid payment with ordinary funding', () => {
    const cache = new ValidationResultCache();
    const parent = job('parent', 'large'.repeat(10000));
    parent.evidence.probes.push({transactionID: 'parent', input: {output_transaction_id: 'source', output_position: -1}});
    cache.save(parent, {valid: true});
    const walk = job('winner');
    const failure = {cause: 'transaction_invalid_amount', transaction_id_fail: 'failed'};
    Object.assign(walk.evidence, {
        disputed: true, maxDepth: 3, expandedDepth: 2, funding: new Set([cache.get('parent').group]),
        verdicts: new Map([['failed', failure], ['ancestor', null]])
    });
    for (const id of ['ancestor', 'failed']) {
        walk.evidence.transactions.set(id, {transaction: {transaction_id: id}, stable: false});
    }
    let row;
    cache.save(walk, {valid: true}, {save(data) { row = data; }});
    assert.deepEqual(row.ids, ['failed']);
    assert.deepEqual(new Set(row.dependencies), new Set(['winner', 'ancestor', 'failed', 'parent']));
    assert.equal(row.snapshots.length, 2);
    assert.ok(row.snapshots.every(chunk => chunk.length < 1024));
    const proof = diskCandidate('failed', row);
    assert.ok(sameValidationRecord(proof.evidence.transactions.get('parent'), parent.evidence.transactions.get('parent')));
    assert.equal(proof.evidence.probes[0].input.output_position, -1);
    assert.equal(proof.results.get('failed').cause, failure.cause);
    assert.equal(diskCandidate('winner', {...row, ids: ['winner']}), undefined);
    assert.equal(diskCandidate('failed', {...row, ids: ['failed', 'ancestor']}), undefined);
    const restored = new ValidationResultCache();
    restored.promote('failed', proof, validationPolicy(), () => true);
    assert.equal(restored.bytes, row.snapshots.reduce((size, chunk) => size + chunk.length, 0));
    restored.invalidate('parent');
    assert.equal(restored.bytes, 0);
    assert.equal(restored.get('failed'), undefined);
});

test('linked proofs share the byte budget, carry deep probes and expire with the earliest decision', t => {
    const cache = new ValidationResultCache();
    let time = Date.now();
    t.mock.method(Date, 'now', () => time);
    const parent = job('parent', 'large'.repeat(10000));
    parent.evidence.probes.push({transactionID: 'parent', input: {output_transaction_id: 'source', output_position: 0}});
    cache.save(parent, {valid: true});
    const bytes = cache.bytes;
    time += 80000;
    const child = job('child');
    child.evidence.disputed = true;
    child.evidence.funding = new Set([cache.get('parent').group]);
    cache.save(child, {valid: true});
    const entry = cache.get('child');
    assert.equal(cache.bytes, bytes + entry.snapshot.length);
    assert.ok(entry.snapshot.length < bytes);
    const comparison = cache.comparison(cache.restore(entry));
    assert.deepEqual([...comparison.transactions.keys()], ['child', 'parent']);
    assert.deepEqual(comparison.probes, parent.evidence.probes);
    time += 10000;
    assert.equal(cache.get('child'), undefined);
    assert.equal(cache.get('parent'), undefined);
    assert.equal(cache.bytes, 0);
});

test('evicting a shared snapshot retires every dependent decision without retaining the evicted bytes', () => {
    const cache = new ValidationResultCache();
    cache.save(job('base', 'x'.repeat(5 * 1024 * 1024)), {valid: true});
    const child = job('child');
    child.evidence.funding = new Set([cache.get('base').group]);
    cache.save(child, {valid: true});
    const grandchild = job('grandchild');
    grandchild.evidence.funding = new Set([cache.get('child').group, ...child.evidence.funding]);
    cache.save(grandchild, {valid: true});
    cache.save(job('other', 'y'.repeat(5 * 1024 * 1024)), {valid: true});
    assert.deepEqual([...cache.entries.keys()], ['other']);
    assert.equal(cache.bytes, cache.get('other').snapshot.length);
});
