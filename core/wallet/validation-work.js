import {performance} from 'perf_hooks';
import {validationEvidence} from '../../database/repositories/validation-metadata';
import {validationVerifier} from '../crypto/signature';
import walletUtils from './wallet-utils';

const MAX_SHARED_ROWS = 32768;

// One live validation can reuse verified bodies if it needs to restart.
// Successful signature checks can have a separate, validator-wide lifetime.
export default class ValidationWork {
    constructor(shared, {shareReads = true, signatureScope} = {}) {
        this.shareReads = shareReads;
        this.shared = shared || {bodies: new Map(), rows: 0};
        this.signatureScope = signatureScope || this.shared;
        this.startedAt = performance.now();
        this.durations = {read: 0, lookup: 0, payload: 0, recheck: 0, diskProof: 0};
        this.competitors = new Set();
        this.counts = {
            reads: 0, sharedReads: 0, readBatches: 0, prefetchedAncestors: 0, pairedFundingReads: 0, reusedProofs: 0,
            lookups: 0, pairedLookups: 0, combinedFundingLookups: 0, inputs: 0, contestedInputs: 0,
            signatures: 0, sharedSignatures: 0, maxDepth: 0, rechecks: 0,
            fundingHits: 0, fundingRechecks: 0, fundingInvalidations: 0, fundingShortcuts: 0, negativeFundingShortcuts: 0,
            diskProofReads: 0, diskProofHits: 0, diskProofInvalidations: 0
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
        const {bodies} = this.shared;
        if (ids.length > 1) {
            this.counts.readBatches++;
        }
        this.counts.reads += ids.length;
        if (!this.shareReads) {
            return load(ids, bodies);
        }
        // Walks run sequentially. On a restart the loader rechecks the
        // evidence and reads current flags before reusing a signed body.
        const results = await load(ids, bodies);
        for (const [id, pair] of results) {
            if (pair.reusedBody) {
                this.counts.sharedReads++;
                this.counts.reads--;
                continue;
            }
            // Disputed and legacy copies always need a complete fresh read.
            if (pair.stored?.transaction_id !== id || this.shared.rows >= MAX_SHARED_ROWS || bodies.has(id) ||
                walletUtils.hasDisputedTransactionStatus(pair.stored) ||
                pair.stored.transaction_signature_list.some(signer => signer.signer_data == null)) {
                continue;
            }
            const evidence = validationEvidence(pair.stored);
            if (this.shared.rows + evidence.size <= MAX_SHARED_ROWS) {
                this.shared.rows += evidence.size;
                bodies.set(id, {transaction: pair.transaction, evidence});
            }
        }
        return results;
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
            recheckMs: Math.round(durations.recheck),
            diskProofMs: Math.round(durations.diskProof * 100) / 100,
            payloadMs: Math.round(durations.payload),
            signatureMs: Math.round(this.signatureMs * 100) / 100,
            verifier: validationVerifier,
            competitors: this.competitors.size,
            ...this.counts
        };
    }
}
