import {deserialize, serialize} from 'v8';
import config from '../config/config';
import ntp from '../ntp';
import {cacheableEvidence, LIFETIME_MS, stableFunding} from './validation-result-cache';

const MAX_STEPS = 8192;
const MAX_BYTES = 8 * 1024 * 1024;

// Each entry certifies just one signed payload and, for an expanded step,
// the absence of competing spends of its inputs. Never store a transitive
// verdict. Children must still prove every source in their own context.
export default class FundingProofCache {
    constructor() {
        this.entries = new Map();
        this.bytes = 0;
    }

    delete(id) {
        const entry = this.entries.get(id);
        if (entry) {
            this.bytes -= entry.snapshot.length;
            this.entries.delete(id);
        }
    }

    save(job) {
        const {evidence, policy, canShare} = job;
        if (!evidence?.steps?.size || !cacheableEvidence(job)) {
            return;
        }
        const created = Date.now();
        const verifiedAt = ntp.now().getTime();
        // A very large walk should not serialize links just to evict them.
        // Steps finish in funding order, with the closest links last.
        const steps = evidence.steps.size > MAX_STEPS ? [...evidence.steps].slice(-MAX_STEPS) : evidence.steps;
        for (const id of steps) {
            const pair = evidence.transactions.get(id);
            // Legacy signer keys depend on a separate address lookup.
            if (pair.fundingProof || pair.stored?.transaction_signature_list.some(signer => signer.signer_data == null)) {
                continue;
            }
            let snapshot;
            try {
                snapshot = serialize(pair.transaction);
            }
            catch {
                continue;
            }
            if (snapshot.length > MAX_BYTES) {
                continue;
            }
            this.delete(id);
            while (this.entries.size >= MAX_STEPS || this.bytes + snapshot.length > MAX_BYTES) {
                this.delete(this.entries.keys().next().value);
            }
            this.entries.set(id, {snapshot, stable: stableFunding(pair), policy, canShare, created, verifiedAt});
            this.bytes += snapshot.length;
        }
    }

    get(id, policy) {
        const entry = this.entries.get(id);
        if (entry) {
            const age = Date.now() - entry.created;
            if (age >= 0 && age < LIFETIME_MS && policy === entry.policy && ntp.now().getTime() >= entry.verifiedAt) {
                return entry;
            }
            this.delete(id);
        }
    }

    // Gather one bounded batch of stale links for comparison. Walk only
    // signed funding edges, stopping at stable leaves and quiet entries.
    batch(ids, context, lookAhead) {
        const {policy} = context.validationSlot.job;
        const pending = new Set(ids);
        const transactions = new Map();
        const probes = [];
        for (const id of pending) {
            const entry = this.get(id, policy);
            if (!entry || entry.canShare() || context.transactions.has(id) || context.prefetched.has(id)) {
                continue;
            }
            const pair = this.restore(entry);
            if (!entry.stable && probes.length + pair.transaction.transaction_input_list.length > config.TRANSACTION_INPUT_MAX) {
                // A wide branch can consume the whole probe budget. Leave
                // the other links for a later batch or a fresh read.
                continue;
            }
            transactions.set(id, pair);
            if (!entry.stable) {
                for (const input of pair.transaction.transaction_input_list) {
                    probes.push({input, transactionID: id});
                    if (lookAhead && pending.size < config.TRANSACTION_INPUT_MAX) {
                        pending.add(input.output_transaction_id);
                    }
                }
            }
        }
        return {transactions, probes, missing: new Set()};
    }

    restore(entry) {
        return {transaction: deserialize(entry.snapshot), stable: entry.stable, fundingProof: entry};
    }
}
