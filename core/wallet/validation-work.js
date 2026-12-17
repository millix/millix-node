import {performance} from 'perf_hooks';

// Each validator request has its own timers. Only overlapping requests for the
// same payment on this node can share reads in progress and signature checks.
export default class ValidationWork {
    constructor(shared) {
        this.shared = shared || {startedAt: Date.now(), reads: new Map()};
        this.startedAt = performance.now();
        this.durations = {read: 0, lookup: 0, payload: 0};
        this.competitors = new Set();
        this.counts = {
            reads: 0, sharedReads: 0, lookups: 0, inputs: 0, contestedInputs: 0,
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

    async read(id, load) {
        const reads = this.shared.reads;
        const pending = reads.get(id);
        if (pending) {
            this.counts.sharedReads++;
            return pending;
        }
        this.counts.reads++;
        const result = load();
        reads.set(id, result);
        try {
            return await result;
        }
        finally {
            reads.delete(id);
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
