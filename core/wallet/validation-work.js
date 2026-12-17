import {performance} from 'perf_hooks';
import {validationEvidence} from '../../database/repositories/validation-metadata';
import walletUtils from './wallet-utils';

const MAX_SHARED_ROWS = 32768;

// Each validator request has its own timers. Only overlapping requests for the
// same payment on this node can share hash-verified bodies and signature checks.
export default class ValidationWork {
    constructor(shared, {shareReads = true} = {}) {
        this.shareReads = shareReads;
        this.shared = shared || {startedAt: Date.now(), reads: new Map(), bodies: new Map(), rows: 0};
        this.startedAt = performance.now();
        this.durations = {read: 0, lookup: 0, payload: 0};
        this.competitors = new Set();
        this.counts = {
            reads: 0, sharedReads: 0, joinedReads: 0, readBatches: 0, prefetchedAncestors: 0, pairedFundingReads: 0, reusedProofs: 0,
            lookups: 0, pairedLookups: 0, combinedFundingLookups: 0, inputs: 0, contestedInputs: 0,
            signatures: 0, sharedSignatures: 0, maxDepth: 0
        };
        this.signatureMs = 0;
    }

    // The validation walk is sequential. A watchdog snapshot can include time
    // spent waiting for the current operation even if it never resolves.
    async measure(stage, operation) {
        this.stage = stage;
        this.stageStart = performance.now();
        try {
            return await operation();
        }
        finally {
            this.durations[stage] += performance.now() - this.stageStart;
            this.stageStart = undefined;
        }
    }

    async read(ids, load) {
        const {reads, bodies} = this.shared;
        if (ids.length > 1) {
            this.counts.readBatches++;
        }
        this.counts.reads += ids.length;
        if (!this.shareReads) {
            return load(ids, bodies);
        }
        const waiting = new Set();
        const owned = [];
        for (const id of ids) {
            if (bodies.has(id)) {
                continue;
            }
            if (reads.has(id)) {
                this.counts.joinedReads++;
                waiting.add(reads.get(id));
            }
            else {
                owned.push(id);
            }
        }
        // Even when joining an in-flight load, refresh the local flags for
        // this request. A failed earlier read never becomes a cached miss.
        if (waiting.size) {
            await Promise.allSettled(waiting);
        }
        const pending = load(ids, bodies);
        for (const id of owned) {
            reads.set(id, pending);
        }
        try {
            const results = await pending;
            for (const [id, pair] of results) {
                if (pair.reusedBody) {
                    this.counts.sharedReads++;
                    this.counts.reads--;
                    continue;
                }
                // Keep only immutable, verified wire data, never a proxy
                // object, a local status, an index or a validation result.
                if (pair.stored?.transaction_id === id && this.shared.rows < MAX_SHARED_ROWS && !bodies.has(id)) {
                    // The metadata comparison rejects disputed and legacy
                    // copies. Skip that extra round trip and let the next
                    // request read and verify its own complete copy directly.
                    if (walletUtils.hasDisputedTransactionStatus(pair.stored) ||
                        pair.stored.transaction_signature_list.some(signer => signer.signer_data == null)) {
                        continue;
                    }
                    const evidence = validationEvidence(pair.stored);
                    if (this.shared.rows + evidence.size <= MAX_SHARED_ROWS) {
                        this.shared.rows += evidence.size;
                        bodies.set(id, {transaction: pair.transaction, evidence});
                    }
                }
            }
            return results;
        }
        finally {
            for (const id of owned) {
                if (reads.get(id) === pending) {
                    reads.delete(id);
                }
            }
        }
    }

    snapshot() {
        const now = performance.now();
        const durations = {...this.durations};
        if (this.stageStart !== undefined) {
            durations[this.stage] += now - this.stageStart;
        }
        return {
            elapsedMs: Math.round(now - this.startedAt),
            lastStage: this.stage,
            readMs: Math.round(durations.read),
            lookupMs: Math.round(durations.lookup),
            payloadMs: Math.round(durations.payload),
            signatureMs: Math.round(this.signatureMs * 100) / 100,
            competitors: this.competitors.size,
            ...this.counts
        };
    }
}
