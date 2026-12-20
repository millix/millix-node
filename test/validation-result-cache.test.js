import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deserialize, serialize} from 'v8';
import ValidationResultCache, {
    consensusDecision, diskCandidate, rebasedRejection, recordsDecision, sameValidationRecord, validationPolicy
} from '../core/wallet/validation-result-cache';
import FundingProofCache from '../core/wallet/funding-proof-cache';
import database from '../database/database';

const MiB = 1024 * 1024;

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
    const large = 'a'.repeat(32 * MiB);
    cache.save(job('large', large), {valid: true});
    assert.ok(cache.get('large'));
    cache.save(job('next', large), {valid: true});
    assert.equal(cache.entries.size, 1);
    assert.equal(cache.bytes, cache.get('next').snapshot.length);
    const stats = {};
    cache.save(job('oversize', large + large), {valid: true}, undefined, undefined, stats);
    assert.equal(stats.cacheSkipReason, 'oversize');
    assert.ok(stats.cacheBytes > 64 * MiB);
    assert.equal(cache.get('oversize'), undefined);
    cache.delete('next');
    assert.equal(cache.bytes, 0);
});

test('a disputed history too large to cache is rejected before hashing any of its records', () => {
    const cache = new ValidationResultCache();
    const walk = job('dispute');
    const stats = {};
    let inspected = false;
    Object.defineProperty(walk.evidence.transactions.get('dispute'), 'transaction', {
        get() { inspected = true; return {transaction_id: 'dispute'}; }
    });
    const probe = {transactionID: 'dispute', input: {output_transaction_id: 'source', output_position: 0},
        spenders: Array(252).fill({transaction_id: 'competitor'})};
    walk.evidence.probes = Array(65536).fill(probe);
    cache.save(walk, {valid: false, cause: 'transaction_double_spend'}, undefined, undefined, stats);
    assert.equal(inspected, false);
    assert.equal(stats.cacheSkipReason, 'oversize');
    assert.ok(stats.cacheMinBytes > 64 * MiB);
    assert.equal(cache.bytes, 0);
    assert.equal(cache.get('dispute'), undefined);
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
    cache.save(job('base', 'x'.repeat(32 * MiB)), {valid: true});
    const child = job('child');
    child.evidence.funding = new Set([cache.get('base').group]);
    cache.save(child, {valid: true});
    const grandchild = job('grandchild');
    grandchild.evidence.funding = new Set([cache.get('child').group, ...child.evidence.funding]);
    cache.save(grandchild, {valid: true});
    cache.save(job('other', 'y'.repeat(32 * MiB)), {valid: true});
    assert.deepEqual([...cache.entries.keys()], ['other']);
    assert.equal(cache.bytes, cache.get('other').snapshot.length);
});

// A rejected payment proven together with one rejected and one valid ancestor.
function rejectedWalk(id = 'payment') {
    const walk = job(id, 'signed');
    walk.evidence.transactions.get(id).stable = false;
    Object.assign(walk.evidence, {
        disputed: true, maxDepth: 2, expandedDepth: 1,
        verdicts: new Map([['parent', {cause: 'transaction_invalid_amount', transaction_id_fail: 'parent'}], ['grandparent', null]])
    });
    for (const ancestor of ['parent', 'grandparent', 'winner']) {
        walk.evidence.transactions.set(ancestor, {transaction: {transaction_id: ancestor}, stable: false, disputed: ancestor === 'winner'});
    }
    return walk;
}

test('a finalized verdict rebases only the decided payment\'s flags and stays unshared until verified', () => {
    const cache = new ValidationResultCache();
    const loss = {valid: false, cause: 'transaction_invalid_amount', transaction_id_fail: 'parent', transaction_id: 'payment', type: 'validation_response'};
    cache.save(rejectedWalk(), loss);
    // A later child walk also proved the payment, as one of its ancestors.
    const child = job('child');
    Object.assign(child.evidence, {disputed: true, maxDepth: 3, expandedDepth: 2, verdicts: new Map([['payment', loss]])});
    child.evidence.transactions.set('payment', {transaction: {transaction_id: 'payment', payload: 'signed'}, stable: false});
    cache.save(child, {...loss, transaction_id: 'child'});
    assert.equal(cache.get('payment').group.root, 'child');
    assert.deepEqual([...cache.capture('parent').results.keys()], ['parent'], 'the root depends on its ancestor');
    const captured = cache.capture('payment');
    assert.deepEqual([...captured.results.keys()], ['payment', 'parent', 'grandparent']);
    const decision = {outcome: 'invalid', decided_at: Date.now()};
    const after = {transaction: {transaction_id: 'payment', payload: 'signed'}, stable: true, disputed: true};
    assert.equal(!rebasedRejection('payment', captured, {...after, disputed: false}, decision), true);
    assert.equal(!rebasedRejection('payment', captured, {...after, transaction: {transaction_id: 'payment', payload: 'other'}}, decision), true);
    assert.equal(!rebasedRejection('payment', captured, {...after, unreliable: true}, decision), true);

    const candidate = rebasedRejection('payment', captured, after, decision);
    cache.invalidate('payment');
    assert.equal(cache.get('parent'), undefined);
    const entry = cache.reinstate('payment', candidate, validationPolicy());
    assert.equal(entry.group.canShare(), false);
    assert.deepEqual(entry.result, loss);
    assert.equal(cache.get('parent').group, entry.group);
    const evidence = cache.restore(entry);
    assert.ok(sameValidationRecord(evidence.transactions.get('payment'), after));
    assert.equal(sameValidationRecord(evidence.transactions.get('payment'), {...after, stable: false, disputed: false}), false);
    assert.ok(sameValidationRecord(evidence.transactions.get('winner'), {transaction: {transaction_id: 'winner'}, stable: false, disputed: true}));
    assert.deepEqual([...entry.group.consensus], [['payment', decision]]);

    const rows = [];
    const store = {save: row => rows.push(row)};
    cache.verified(entry.group, () => true, store);
    cache.verified(entry.group, () => true, store);
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].ids, ['payment', 'parent']);
    assert.deepEqual([...diskCandidate('parent', {...rows[0], key: 1}).group.consensus], [['payment', decision]]);
    // A newer proof took over the payment's alias. Its mark stays with it.
    assert.deepEqual([...diskCandidate('parent', {...rows[0], key: 1, ids: ['parent']}).group.consensus], []);
});

test('only a well-formed decision for a stored verdict can mark a proof on disk', () => {
    const cache = new ValidationResultCache();
    const decision = {outcome: 'double_spend', decided_at: 1, transaction_input_double_spend: {output_transaction_id: 'source', output_position: 0, output_shard_id: 'shard'}};
    const marks = [];
    let row;
    cache.save(rejectedWalk(), {valid: false, cause: 'transaction_double_spend', transaction_id_fail: 'payment', transaction_id: 'payment', type: 'validation_response'},
        {save: data => row = data},
        (id, pair) => (marks.push([id, !!pair]), id === 'grandparent' || decision));
    assert.deepEqual(marks, [['payment', true], ['parent', true]], 'a valid ancestor is never marked');
    const metadata = deserialize(row.metadata);
    assert.deepEqual([...metadata.consensus.keys()], ['payment', 'parent']);
    for (const consensus of [
        new Map([['payment', {...decision, outcome: 'valid'}]]), new Map([['payment', {...decision, extra: true}]]),
        new Map([['payment', {outcome: 'invalid', decided_at: 1, transaction_input_double_spend: decision.transaction_input_double_spend}]]),
        new Map([['winner', decision]]), {payment: decision}
    ]) {
        assert.equal(diskCandidate('payment', {...row, key: 1, metadata: serialize({...metadata, consensus})}), undefined);
    }
    assert.ok(consensusDecision({outcome: 'invalid', decided_at: 1}));
    const stored = (status, flag) => ({status, is_stable: 1, transaction_output_list: [{is_stable: 1, is_double_spend: flag}]});
    assert.ok(recordsDecision(stored(3, 0), {outcome: 'invalid'}));
    assert.ok(recordsDecision(stored(1, 1), decision));
    assert.equal(recordsDecision(stored(3, 0), decision), false, 'a manual invalidation replaces a double-spend verdict');
    assert.equal(recordsDecision({...stored(3, 0), is_stable: 0}, {outcome: 'invalid'}), false);
    assert.equal(recordsDecision(null, {outcome: 'invalid'}), false);
});

test('under pressure the cache evicts unconfirmed disputes before a finalized consensus rejection', () => {
    const cache = new ValidationResultCache();
    const reject = (id, confirmed) => cache.save({...job(id), evidence: {...job(id).evidence, disputed: true}},
        {valid: false, cause: 'transaction_invalid', transaction_id_fail: id}, undefined,
        confirmed ? () => ({outcome: 'invalid', decided_at: 1}) : undefined);
    reject('decided', true);
    for (let i = 0; i < 256; i++) {
        reject(String(i), false);
    }
    assert.ok(cache.get('decided'));
    assert.equal(cache.get('0'), undefined);
    assert.ok(cache.get('1'));
});
