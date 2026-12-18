import {deserialize, serialize} from 'v8';
import _ from 'lodash';
import config from '../config/config';
import ntp from '../ntp';
import database from '../../database/database';
import walletUtils from './wallet-utils';
import {compactSnapshot, recordDigest, restoreCompact} from './compact-validation-evidence';

export const LIFETIME_MS = 90000;
const DISPUTE_LIFETIME_MS = 2 * 60 * 60 * 1000;
const MAX_RESULTS = 256;
const MAX_VERDICTS = 65536;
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
        config.TRANSACTION_INPUT_MAX, config.TRANSACTION_OUTPUT_MAX, config.TRANSACTION_PARENT_MAX,
        config.TRANSACTION_SIGNATURE_MAX, config.BRIDGE_TRANSACTION_VERSION_BURN,
        config.BRIDGE_TRANSACTION_VERSION_MINT, config.ADDRESS_VERSION_BRIDGE,
        config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX, ntp.offset
    ]);
}

export function stableFunding({stored, stable}) {
    return !!(stable || (stored?.is_stable === 1 && stored.transaction_output_list.every(output => output.is_stable === 1)));
}

function disputed(pair) {
    return pair.disputed ?? !!walletUtils.hasDisputedTransactionStatus(pair.stored);
}

function describeRecord(pair) {
    return {transaction: pair.transaction, stable: stableFunding(pair), disputed: disputed(pair)};
}

// Include signed inputs even at stable leaves, where the walk didn't need
// a database probe. A competing branch can force those leaves to expand.
function fundingSources(transactions) {
    const sources = new Map();
    for (const {transaction} of transactions.values()) {
        for (const input of transaction.transaction_input_list || []) {
            const id = input.output_transaction_id;
            // Track one position per source. For a multi-output spend,
            // conservatively treat any other use of this source as overlap.
            if (!sources.has(id)) {
                sources.set(id, input.output_position);
            }
            else if (sources.get(id) !== input.output_position) {
                sources.set(id, null);
            }
            if (sources.size > MAX_VERDICTS) {
                return;
            }
        }
    }
    return sources;
}

function decode(group) {
    return group.extended ? restoreCompact(group.snapshot) : deserialize(group.snapshot);
}

// Ignore local bookkeeping such as spent_date. Only the signed body and
// the flags that determine whether we need proof can affect the walk.
export function sameValidationRecord(before, after) {
    if (before.digest) {
        return !!after?.transaction && before.digest.equals(recordDigest(describeRecord(after)));
    }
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
        records.set(id, describeRecord(pair));
    }
    return serialize({transactions: records, probes, missing: new Set()});
}

export default class ValidationResultCache {
    constructor() {
        this.entries = new Map();
        this.ancestors = new Map();
        this.groups = new Set();
        this.bytes = 0;
    }

    delete(id) {
        this._deleteGroup((this.ancestors.get(id) || this.entries.get(id))?.group);
    }

    _deleteGroup(group) {
        if (this.groups.delete(group)) {
            this.bytes -= group.snapshot.length;
            this.entries.delete(group.root);
            for (const key of group.ids) {
                if (this.ancestors.get(key)?.group === group) {
                    this.ancestors.delete(key);
                }
            }
            // Each child holds the complete set of referenced snapshots.
            // Removing a proof must release its bytes and all dependent votes.
            for (const other of this.groups) {
                if (other.funding.has(group)) {
                    this._deleteGroup(other);
                }
            }
        }
    }

    _evict() {
        // A steady stream of ordinary payments can fill the cache in
        // seconds. Prefer to keep expensive proofs while they are useful.
        const now = Date.now();
        let ordinary;
        for (const group of this.groups) {
            if (now < group.created || now - group.created >= group.lifetime) {
                this._deleteGroup(group);
                return;
            }
            if (!ordinary && !group.extended) {
                ordinary = group;
            }
        }
        this._deleteGroup(ordinary || this.groups.values().next().value);
    }

    invalidate(id) {
        for (const group of this.groups) {
            if (group.dependencies.has(id)) {
                this._deleteGroup(group);
            }
        }
    }

    current(group, policy = validationPolicy()) {
        const age = Date.now() - group.created;
        return this.groups.has(group) && age >= 0 && age < group.lifetime &&
               ntp.now().getTime() >= group.verifiedAt && group.policy === policy;
    }

    get(id, forFunding = false) {
        const entry = this.ancestors.get(id) || this.entries.get(id);
        if (!entry || (entry.fundingOnly && !forFunding)) {
            return;
        }
        const {group} = entry;
        if (!this.current(group)) {
            this._deleteGroup(group);
            return this.get(id, forFunding);
        }
        return entry;
    }

    save(job, result) {
        const {id, evidence, policy, canShare} = job;
        if (!cacheableEvidence(job)) {
            return;
        }
        const extended = !!evidence.disputed || result.valid === false;
        const funding = new Set(evidence.funding);
        let data;
        try {
            data = extended ? compactSnapshot(evidence, describeRecord) : snapshot(evidence);
        }
        catch {
            return;
        }
        if (data.length > MAX_EVIDENCE_BYTES) {
            return;
        }
        // Independently proven ancestors share one snapshot and expiry.
        // Ordinary proofs are indexed for funding use only. Preserve
        // narrower direct decisions and existing disputed verdicts.
        const results = new Map([[id, _.cloneDeep(result)]]);
        if (evidence.verdicts) {
            for (const [ancestor, failure] of evidence.verdicts) {
                if (ancestor === id || !evidence.transactions.has(ancestor)) {
                    continue;
                }
                if (!extended && (failure || this.entries.has(ancestor) || this.ancestors.has(ancestor))) {
                    continue;
                }
                results.set(ancestor, {
                    ..._.cloneDeep(failure), transaction_id: ancestor, type: 'validation_response', valid: !failure
                });
                if (results.size >= MAX_VERDICTS) {
                    break;
                }
            }
        }
        // Prefer the newest independent proof. Keep an existing direct
        // decision with its narrower dependencies in case another branch
        // invalidates this larger snapshot. It still needs its own recheck.
        this._deleteGroup(this.entries.get(id)?.group);
        for (const key of results.keys()) {
            this.ancestors.delete(key);
        }
        while (this.groups.size >= MAX_RESULTS || this.entries.size + this.ancestors.size + results.size > MAX_VERDICTS ||
               this.bytes + data.length > MAX_EVIDENCE_BYTES) {
            this._evict();
        }
        // Link immutable snapshots instead of copying a potentially large
        // funding chain into every child. Never extend the inherited expiry.
        const created = extended ? Date.now() : evidence.oldestProof ?? Date.now();
        let lifetime = extended ? DISPUTE_LIFETIME_MS : LIFETIME_MS;
        for (const proof of funding) {
            if (!this.current(proof, policy)) {
                return;
            }
            lifetime = Math.min(lifetime, proof.created + proof.lifetime - created);
        }
        this.bytes += data.length;
        const group = {
            root: id, ids: new Set(results.keys()), dependencies: new Set(evidence.transactions.keys()),
            created, lifetime, funding, sources: fundingSources(evidence.transactions),
            maxDepth: evidence.maxDepth, expandedDepth: evidence.expandedDepth,
            records: evidence.transactions.size + (evidence.skippedRecords || 0),
            verifiedAt: ntp.now().getTime(), policy, canShare, extended, snapshot: data
        };
        this.groups.add(group);
        for (const [key, reply] of results) {
            const index = key === id ? this.entries : this.ancestors;
            index.set(key, {group, result: reply, snapshot: data, fundingOnly: key !== id && !extended});
        }
        return results.size;
    }

    restore(entry) {
        const evidence = decode(entry.group);
        evidence.funding = entry.group.funding;
        return evidence;
    }

    // Expand shared evidence only for a comparison after a write. The
    // freshly checked boundary record already belongs to the child.
    comparison(evidence) {
        if (!evidence.funding?.size) {
            return evidence;
        }
        const transactions = new Map(evidence.transactions);
        const probes = evidence.probes.slice();
        for (const group of evidence.funding) {
            const proof = decode(group);
            for (const [id, record] of proof.transactions) {
                if (!transactions.has(id)) {
                    transactions.set(id, record);
                }
            }
            for (const probe of proof.probes) {
                probes.push(probe);
            }
        }
        return {...evidence, transactions, probes};
    }
}
