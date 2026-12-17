// Count committed transaction headers in this process, one bucket per second.
// The rolling window covers the current second and the previous 59 seconds.
// Shard moves are copies, not new arrivals. Maintenance and external changes
// can also affect the separately measured database backlog.
const WINDOW_SECONDS = 60;
const OUTCOMES = ['valid', 'invalid', 'double_spend', 'parent'];
const COUNTERS = ['received', 'reopened', ...OUTCOMES];

export class BacklogMetrics {
    constructor() {
        this.buckets = new Array(WINDOW_SECONDS);
    }

    _record(key, count) {
        if (!Number.isSafeInteger(count) || count <= 0) {
            return;
        }
        const second = Math.floor(Date.now() / 1000);
        const index = second % WINDOW_SECONDS;
        if (this.buckets[index]?.second !== second) {
            this.buckets[index] = {second};
        }
        const bucket = this.buckets[index];
        bucket[key] = (bucket[key] || 0) + count;
    }

    received(count = 1) {
        this._record('received', count);
    }

    reopened(count = 1) {
        this._record('reopened', count);
    }

    finalized(outcome, count = 1) {
        if (OUTCOMES.includes(outcome)) {
            this._record(outcome, count);
        }
    }

    snapshot() {
        const now = Math.floor(Date.now() / 1000);
        const result = Object.fromEntries(COUNTERS.map(key => [key, 0]));
        for (const bucket of this.buckets) {
            if (bucket && bucket.second <= now && now - bucket.second < WINDOW_SECONDS) {
                for (const key of COUNTERS) {
                    result[key] += bucket[key] || 0;
                }
            }
        }
        result.finalized = OUTCOMES.reduce((sum, key) => sum + result[key], 0);
        result.net_reduction = result.finalized - result.received - result.reopened;
        return result;
    }
}

export default new BacklogMetrics();
