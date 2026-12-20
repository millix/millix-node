import {createHash} from 'crypto';
import {deserialize, serialize} from 'v8';

const DIGEST_BYTES = 32;

// Each demanded ID appears once in the dictionary. Count only its code
// units, the fixed digests and the probe words. Additional IDs and V8
// framing can only increase the size. Avoid hashing an entire history
// synchronously when it cannot possibly fit in the cache.
export function minimumCompactBytes({transactions, probes}) {
    let bytes = transactions.size * DIGEST_BYTES;
    for (const id of transactions.keys()) {
        bytes += id.length;
    }
    for (const probe of probes) {
        bytes += (4 + (probe.spenders?.length || 0)) * Int32Array.BYTES_PER_ELEMENT;
    }
    return bytes;
}

function requireEvidence(condition) {
    if (!condition) {
        throw new TypeError('Unsupported validation evidence');
    }
}

// Tag containers so a single JSON encoding preserves array order, sorted
// object keys and explicit undefined (the only untagged empty array).
function canonical(value) {
    if (value === undefined) {
        return [];
    }
    if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) {
        return value;
    }
    requireEvidence(typeof value === 'object');
    const keys = Reflect.ownKeys(value);
    if (Array.isArray(value)) {
        requireEvidence(keys.length === value.length + 1 && keys[value.length] === 'length');
        return ['array', value.map(canonical)];
    }
    const prototype = Object.getPrototypeOf(value);
    requireEvidence((prototype === Object.prototype || prototype === null) && keys.every(key => typeof key === 'string'));
    const fields = ['object'];
    keys.sort().forEach(key => fields.push(key, canonical(value[key])));
    return fields;
}

// Include the complete normalized record. Older transaction IDs do not
// cover every output attribute, and local dispute/stability flags can change.
export function recordDigest(record) {
    requireEvidence(record?.transaction && typeof record.transaction === 'object' && !Array.isArray(record.transaction) &&
        typeof record.stable === 'boolean' && typeof record.disputed === 'boolean');
    return createHash('sha256').update(JSON.stringify(canonical(record))).digest();
}

export function compactSnapshot({transactions, probes, missing, unavailable, usedProxy}, describeRecord) {
    requireEvidence(transactions instanceof Map && transactions.size && Array.isArray(probes) &&
        !missing?.size && !unavailable && !usedProxy);
    const indexes = new Map();
    function index(id) {
        if (!indexes.has(id)) {
            requireEvidence(typeof id === 'string' && id.length > 0);
            indexes.set(id, indexes.size);
        }
        return indexes.get(id);
    }

    // The first IDs are the demanded records in digest order. Additional
    // references from probes share the same dictionary without adding reads.
    // A record restored from an earlier snapshot keeps its original digest.
    const digests = Buffer.alloc(transactions.size * DIGEST_BYTES);
    for (const [id, pair] of transactions) {
        let digest = pair.digest;
        if (!digest) {
            const record = describeRecord(pair);
            requireEvidence(record.transaction.transaction_id === id);
            digest = recordDigest(record);
        }
        requireEvidence(Buffer.isBuffer(digest) && digest.length === DIGEST_BYTES);
        digest.copy(digests, index(id) * DIGEST_BYTES);
    }

    // Each probe uses four words followed by its rival IDs. Positions are
    // signed because a fee output can have position -1.
    const words = probes.reduce((count, probe) => count + 4 + (probe.spenders?.length || 0), 0);
    const refs = new Int32Array(words);
    let offset = 0;
    for (const {input, transactionID, spenders = []} of probes) {
        requireEvidence((input.output_position | 0) === input.output_position && Array.isArray(spenders));
        refs[offset++] = index(transactionID);
        refs[offset++] = index(input.output_transaction_id);
        refs[offset++] = input.output_position;
        refs[offset++] = spenders.length;
        for (const spender of spenders) {
            refs[offset++] = index(spender.transaction_id);
        }
    }
    return serialize({ids: [...indexes.keys()], digests, refs});
}

export function restoreCompact(buffer) {
    const {ids, digests, refs} = deserialize(buffer);
    requireEvidence(Array.isArray(ids) && ids.every(id => typeof id === 'string' && id.length > 0) &&
        Buffer.isBuffer(digests) && digests.length > 0 && digests.length % DIGEST_BYTES === 0 && refs instanceof Int32Array);
    const transactions = new Map();
    const probes = [];
    for (let offset = 0; offset < digests.length; offset += DIGEST_BYTES) {
        const id = ids[offset / DIGEST_BYTES];
        requireEvidence(id && !transactions.has(id));
        transactions.set(id, {digest: digests.subarray(offset, offset + DIGEST_BYTES)});
    }
    let offset = 0;
    while (offset < refs.length) {
        const transactionID = ids[refs[offset++]];
        const output_transaction_id = ids[refs[offset++]];
        const output_position = refs[offset++];
        const count = refs[offset++];
        requireEvidence(transactionID && output_transaction_id && count >= 0 && count <= refs.length - offset);
        const spenders = [];
        for (let i = 0; i < count; i++) {
            const transaction_id = ids[refs[offset++]];
            requireEvidence(transaction_id);
            spenders.push({transaction_id});
        }
        probes.push({input: {output_transaction_id, output_position}, transactionID, spenders});
    }
    return {transactions, probes, missing: new Set()};
}
