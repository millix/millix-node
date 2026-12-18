import {test} from 'node:test';
import assert from 'node:assert/strict';
import {deserialize, serialize} from 'v8';
import {compactSnapshot, recordDigest, restoreCompact} from '../core/wallet/compact-validation-evidence';

const describe = transaction => ({transaction, stable: false, disputed: false});

test('a digest covers the complete record independently of object field order', () => {
    const record = describe({
        transaction_id: 'payment',
        transaction_output_attribute: {note: 'fee', value: [1, null]},
        transaction_signature_list: [{signature: 'signed'}]
    });
    const digest = recordDigest(record);
    assert.ok(Buffer.isBuffer(digest));
    assert.equal(digest.length, 32);
    assert.deepEqual(recordDigest({
        disputed: false, stable: false,
        transaction: {
            transaction_signature_list: [{signature: 'signed'}],
            transaction_output_attribute: {value: [1, null], note: 'fee'},
            transaction_id: 'payment'
        }
    }), digest);
    for (const change of [
        {stable: true},
        {disputed: true},
        {transaction: {...record.transaction, node_id_proxy: undefined}},
        {transaction: {...record.transaction, transaction_signature_list: [{signature: 'changed'}]}},
        {transaction: {...record.transaction, transaction_output_attribute: {note: 'fee', value: [null, 1]}}}
    ]) {
        assert.notDeepEqual(recordDigest({...record, ...change}), digest);
    }
});

test('compact evidence preserves every outpoint, omitted spender and rival without retaining live rows', () => {
    const transactions = new Map(['first', 'second', 'source'].map(id => [id, {transaction_id: id}]));
    const input = {output_transaction_id: 'source', output_position: -1, address_base: 'irrelevant'};
    const probes = [
        {input, transactionID: 'first', spenders: [{transaction_id: 'second'}, {transaction_id: 'third'}]},
        {input, transactionID: 'second', spenders: [{transaction_id: 'first'}]},
        {input: {...input, output_position: 0}, transactionID: 'first'}
    ];
    const snapshot = compactSnapshot({transactions, probes}, describe);
    input.output_position = 3;
    probes[0].spenders.pop();
    const restored = restoreCompact(snapshot);
    assert.deepEqual(restored.missing, new Set());
    assert.deepEqual(restored.transactions, new Map([...transactions].map(([id, row]) => [id, {digest: recordDigest(describe(row))}])));
    const fee = {output_transaction_id: 'source', output_position: -1};
    assert.deepEqual(restored.probes, [
        {input: fee, transactionID: 'first', spenders: [{transaction_id: 'second'}, {transaction_id: 'third'}]},
        {input: fee, transactionID: 'second', spenders: [{transaction_id: 'first'}]},
        {input: {...fee, output_position: 0}, transactionID: 'first', spenders: []}
    ]);
});

test('unsupported or incomplete evidence cannot silently match a different record or probe', () => {
    for (const value of [Infinity, NaN, new Date(), new Map(), new Array(1), () => null]) {
        assert.throws(() => recordDigest(describe({value})), TypeError);
    }
    const transactions = new Map([['payment', {transaction_id: 'payment'}]]);
    const pack = output_position => compactSnapshot({
        transactions, probes: [{transactionID: 'payment', input: {output_transaction_id: 'source', output_position}}]
    }, describe);
    for (const position of [0.5, 2 ** 32, '0', undefined]) {
        assert.throws(() => pack(position), TypeError);
    }
    assert.throws(() => compactSnapshot({transactions, probes: [], missing: new Set(['source'])}, describe), TypeError);
    const data = deserialize(pack(0));
    data.refs[3] = 1; // An extra rival is claimed without an ID.
    assert.throws(() => restoreCompact(serialize(data)), TypeError);
});

test('a large decision fits the eight MiB budget even with 30,000 additional rival IDs', () => {
    const id = i => String(i).padStart(50, '0');
    const ids = Array.from({length: 46000}, (_, i) => id(i));
    const transactions = new Map(ids.map(transaction_id => [transaction_id, {transaction_id}]));
    const probes = Array.from({length: 130000}, (_, i) => ({
        transactionID: ids[i % ids.length],
        input: {output_transaction_id: ids[(i + 1) % ids.length], output_position: i % 3},
        spenders: i < 30000 ? [{transaction_id: id(ids.length + i)}] : undefined
    }));
    const snapshot = compactSnapshot({transactions, probes}, describe);
    assert.ok(snapshot.length <= 8 * 1024 * 1024, `snapshot used ${snapshot.length} bytes`);
    const restored = restoreCompact(snapshot);
    assert.equal(restored.transactions.size, transactions.size);
    assert.equal(restored.probes.length, probes.length);
    assert.deepEqual(restored.probes[29999], probes[29999]);
    assert.deepEqual(restored.probes.at(-1), {...probes.at(-1), spenders: []});
});

test('a restored digest can be packed again without the record and keeps its exact bytes', () => {
    const transactions = new Map(['payment', 'source'].map(id => [id, {transaction_id: id}]));
    const probes = [{transactionID: 'payment', input: {output_transaction_id: 'source', output_position: 0}, spenders: []}];
    const snapshot = compactSnapshot({transactions, probes}, describe);
    const restored = restoreCompact(snapshot);
    const rebased = new Map(restored.transactions);
    rebased.set('payment', {digest: recordDigest({...describe({transaction_id: 'payment'}), disputed: true})});
    const packed = restoreCompact(compactSnapshot({transactions: rebased, probes: restored.probes}, () => assert.fail('described a digest')));
    assert.deepEqual(packed.transactions, rebased);
    assert.deepEqual(packed.probes, restored.probes);
    for (const digest of [Buffer.alloc(31), 'digest']) {
        assert.throws(() => compactSnapshot({transactions: new Map([['payment', {digest}]]), probes: []}, describe), TypeError);
    }
});
