import {deserialize, serialize} from 'v8';
import _ from 'lodash';
import config from '../config/config';
import ntp from '../ntp';
import database from '../../database/database';
import walletUtils from './wallet-utils';

export const LIFETIME_MS = 90000;
const MAX_RESULTS = 256;
const MAX_EVIDENCE_BYTES = 8 * 1024 * 1024;

// These in-memory rules can change independently of the signed records.
export function validationPolicy() {
    const addresses = database.getRepository('address');
    return JSON.stringify([
        [...(addresses?.supportedVersionSet || [])],
        addresses?.addressVersionList?.map(row => [row.version, row.regex_pattern]),
        config.MODE_TEST_NETWORK, config.WALLET_TRANSACTION_SUPPORTED_VERSION,
        config.TRANSACTION_CLOCK_SKEW_TOLERANCE, config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN,
        config.ESCROW_ACTIVATION_DATE, config.ESCROW_MULTISIG_ACTIVATION_DATE,
        config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX, ntp.offset
    ]);
}

export function stableFunding({stored, stable}) {
    return !!(stable || (stored?.is_stable === 1 && stored.transaction_output_list.every(output => output.is_stable === 1)));
}

function disputed(pair) {
    return pair.disputed ?? !!walletUtils.hasDisputedTransactionStatus(pair.stored);
}

// Ignore local bookkeeping such as spent_date. Only the signed body and
// the flags that determine whether we need proof can affect the walk.
export function sameValidationRecord(before, after) {
    return !!after?.transaction && stableFunding(before) === stableFunding(after) &&
           disputed(before) === disputed(after) && _.isEqual(before.transaction, after.transaction);
}

export function cacheableEvidence({id, evidence, work, policy, canShare}) {
    return evidence?.transactions.has(id) && !evidence.usedProxy && !evidence.missing.size &&
           !evidence.unavailable && !work.uncacheable && canShare && policy === validationPolicy();
}

// Detach from the live walk. Keep no database rows, speculative reads,
// requester details or verification state. Decode only after a possible write.
function snapshot({transactions, probes}) {
    const records = new Map();
    for (const [id, pair] of transactions) {
        records.set(id, {transaction: pair.transaction, stable: stableFunding(pair), disputed: disputed(pair)});
    }
    return serialize({transactions: records, probes, missing: new Set()});
}

export default class ValidationResultCache {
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

    invalidate(id) {
        for (const [key, entry] of this.entries) {
            if (entry.dependencies.has(id)) {
                this.delete(key);
            }
        }
    }

    get(id) {
        const entry = this.entries.get(id);
        if (!entry) {
            return;
        }
        const age = Date.now() - entry.created;
        if (age < 0 || age >= LIFETIME_MS || ntp.now().getTime() < entry.verifiedAt || entry.policy !== validationPolicy()) {
            this.delete(id);
            return;
        }
        return entry;
    }

    save(job, result) {
        const {id, evidence, policy, canShare} = job;
        if (!cacheableEvidence(job)) {
            return;
        }
        let data;
        try {
            data = snapshot(evidence);
        }
        catch {
            return;
        }
        if (data.length > MAX_EVIDENCE_BYTES) {
            return;
        }
        this.delete(id);
        while (this.entries.size >= MAX_RESULTS || this.bytes + data.length > MAX_EVIDENCE_BYTES) {
            this.delete(this.entries.keys().next().value);
        }
        this.bytes += data.length;
        this.entries.set(id, {
            created: evidence.oldestProof ?? Date.now(), verifiedAt: ntp.now().getTime(), policy, canShare,
            dependencies: new Set(evidence.transactions.keys()),
            result: _.cloneDeep(result), snapshot: data
        });
    }

    restore(entry) {
        return deserialize(entry.snapshot);
    }
}
