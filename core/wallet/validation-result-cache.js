import {deserialize, serialize} from 'v8';
import _ from 'lodash';
import config from '../config/config';
import genesisConfig from '../genesis/genesis-config';
import ntp from '../ntp';
import database from '../../database/database';
import walletUtils from './wallet-utils';
import {MAX_EVIDENCE_BYTES} from '../config/validation-cache';
import {compactSnapshot, minimumCompactBytes, recordDigest, restoreCompact} from './compact-validation-evidence';
import {spendRulesActive} from './spend-rules';

export const LIFETIME_MS = 90000;
const DISPUTE_LIFETIME_MS = 2 * 60 * 60 * 1000;
const MAX_RESULTS = 256;
const MAX_VERDICTS = 65536;

// Increment when verification semantics change independently of the settings.
const PROOF_VERSION = 2;

function validationRules() {
    const addresses = database.getRepository('address');
    return [
        [...(addresses?.supportedVersionSet || [])],
        addresses?.addressVersionList?.map(row => [row.version, row.regex_pattern]),
        config.MODE_TEST_NETWORK, genesisConfig.genesis_transaction, config.WALLET_TRANSACTION_SUPPORTED_VERSION,
        config.TRANSACTION_CLOCK_SKEW_TOLERANCE, config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN,
        config.ESCROW_ACTIVATION_DATE, config.ESCROW_MULTISIG_ACTIVATION_DATE,
        config.TRANSACTION_INPUT_MAX, config.TRANSACTION_OUTPUT_MAX, config.TRANSACTION_PARENT_MAX,
        config.TRANSACTION_SIGNATURE_MAX, config.BRIDGE_TRANSACTION_VERSION_BURN,
        config.BRIDGE_TRANSACTION_VERSION_MINT, config.ADDRESS_VERSION_BRIDGE,
        config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX,
        // a verdict from before activation does not hold after it
        config.CONSENSUS_SPEND_RULES_ACTIVATION_DATE, config.CONSENSUS_SPEND_SETTLE_WINDOW, spendRulesActive()
    ];
}

export function validationPolicy() {
    return JSON.stringify([...validationRules(), ntp.offset]);
}

// Each startup measures a new offset. A disk proof also requires a synced,
// nondecreasing clock and a fresh comparison under the live policy.
function diskPolicy() {
    return JSON.stringify([PROOF_VERSION, ...validationRules()]);
}

export function provesInvalidSpend(error) {
    return ['transaction_invalid', 'transaction_invalid_amount', 'transaction_double_spend'].includes(error?.cause);
}

export function stableFunding({stored, stable}) {
    return !!(stable || (stored?.is_stable === 1 && stored.transaction_output_list.every(output => output.is_stable === 1)));
}

// A rejection this node finalized in its own consensus round. It marks a
// proof but never replaces one: the votes carry no evidence.
export function consensusDecision(decision) {
    if (!decision || typeof decision !== 'object' || Object.getPrototypeOf(decision) !== Object.prototype) {
        return false;
    }
    const {outcome, decided_at: decidedAt, transaction_input_double_spend: input, ...rest} = decision;
    return !Object.keys(rest).length && ['invalid', 'double_spend'].includes(outcome) && Number.isSafeInteger(decidedAt) &&
           (input === undefined || (outcome === 'double_spend' && typeof input?.output_transaction_id === 'string' &&
                                    Number.isInteger(input.output_position) && Object.keys(input).length <= 3 &&
                                    (input.output_shard_id == null || typeof input.output_shard_id === 'string')));
}

// The stored payment still carries the verdict this node wrote. A manual
// invalidation, a reset or an unrelated status cannot confirm the decision.
export function recordsDecision(stored, {outcome}) {
    return stableFunding({stored}) && stored.transaction_output_list.length > 0 &&
           (outcome === 'invalid' ? stored.status === 3 : stored.transaction_output_list.every(output => output.is_double_spend === 1));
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
        if (!addFundingSources(sources, transaction)) {
            return;
        }
    }
    return sources;
}

// Combine the signed input indexes of linked snapshots. Any part without
// an index leaves the whole decision unusable as a funding shortcut.
function mergeSources(parts) {
    const merged = new Map();
    for (const {sources} of parts) {
        if (!sources) {
            return;
        }
        for (const [id, position] of sources) {
            merged.set(id, !merged.has(id) || merged.get(id) === position ? position : null);
        }
        if (merged.size > MAX_VERDICTS) {
            return;
        }
    }
    return merged;
}

export function addFundingSources(sources, transaction) {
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
            return false;
        }
    }
    return true;
}

function decode(group) {
    if (!group.extended) {
        return deserialize(group.snapshot);
    }
    const evidence = restoreCompact(group.snapshot);
    // On disk, shared snapshots are addressed by content. Restore their
    // union as one RAM group without promoting any new ancestor verdicts.
    for (const snapshot of group.linkedSnapshots || []) {
        const part = restoreCompact(snapshot);
        for (const [id, record] of part.transactions) {
            const previous = evidence.transactions.get(id);
            if (previous && !previous.digest.equals(record.digest)) {
                throw new Error('inconsistent funding evidence');
            }
            evidence.transactions.set(id, record);
        }
        for (const probe of part.probes) {
            evidence.probes.push(probe);
        }
    }
    return evidence;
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

function cacheSkipReason({id, evidence, work, policy, canShare}) {
    if (!evidence?.transactions.has(id)) return 'missing_root';
    if (evidence.usedProxy) return 'proxy';
    if (evidence.missing.size) return 'missing_records';
    if (evidence.unavailable) return 'unavailable';
    if (work.uncacheable) return 'unreliable_or_time_dependent';
    if (!canShare || policy !== validationPolicy()) return 'policy_changed';
}

export function cacheableEvidence(job) {
    return !cacheSkipReason(job);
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

function rejection(result) {
    return result?.valid === false && provesInvalidSpend(result) && result.message !== 'transaction_date_invalid';
}

// Apart from two local flags, a digest covers only the normalized record.
function sameBody(before, transaction) {
    if (!before.digest) {
        return _.isEqual(before.transaction, transaction);
    }
    return [false, true].some(stable => [false, true].some(disputed =>
        before.digest.equals(recordDigest({transaction, stable, disputed}))));
}

// Our own finalized verdict changes only the payment's local flags. Those
// cannot affect the decision: a direct request never takes a stability
// shortcut at the root, and no ancestor verdict depends on a descendant.
// Every other record and spender set keeps its original expectation.
export function rebasedRejection(id, captured, after, decision) {
    const before = captured.evidence.transactions.get(id);
    if (!before || !after?.transaction || after.unreliable) {
        return;
    }
    const record = describeRecord(after);
    if (!record.disputed || !sameBody(before, record.transaction)) {
        return;
    }
    const transactions = new Map(captured.evidence.transactions);
    transactions.set(id, {digest: recordDigest(record)});
    const evidence = {transactions, probes: captured.evidence.probes, missing: new Set()};
    let snapshot;
    try {
        snapshot = compactSnapshot(evidence, describeRecord);
    }
    catch {
        return;
    }
    if (snapshot.length > MAX_EVIDENCE_BYTES) {
        return;
    }
    // Earlier marks remain valid only for the verdicts that move with it.
    const consensus = new Map([...captured.consensus || []].filter(([key]) => captured.results.has(key)));
    consensus.set(id, decision);
    const {maxDepth, expandedDepth, results} = captured;
    const group = {extended: true, snapshot, bytes: snapshot.length, maxDepth, expandedDepth, funding: new Set(), consensus, unverified: true};
    return {group, evidence: {...evidence, sources: captured.sources}, results};
}

// Only the detached, independent verdicts are eligible. A disputed walk can
// prove a rival invalid even when the requested payment itself was valid.
function persist(store, group, results) {
    const failures = new Map([...results].filter(([, result]) => rejection(result)));
    if (!failures.size) {
        return;
    }
    const {created, verifiedAt, maxDepth, expandedDepth} = group;
    const dependencies = new Set();
    const snapshots = [];
    for (const part of [group, ...group.funding]) {
        for (const id of part.dependencies) {
            dependencies.add(id);
        }
        // Ordinary linked funding snapshots contain full records. Store only
        // their digests and probes, exactly as for a disputed walk.
        if (part.extended) {
            snapshots.push(part.snapshot, ...(part.linkedSnapshots || []));
        }
        else {
            snapshots.push(compactSnapshot(decode(part), describeRecord));
        }
    }
    const consensus = new Map([...group.consensus || []].filter(([key]) => failures.has(key)));
    const metadata = serialize({
        policy: diskPolicy(), created, verifiedAt, maxDepth, expandedDepth, failures, ...(consensus.size && {consensus})
    });
    store.save({ids: [...failures.keys()], dependencies: [...dependencies], metadata, snapshots});
}

// Only called with authenticated bytes from this node's proof store. The
// index is a lookup hint. Every restored alias must be in the signed group.
export function diskCandidate(id, {key: diskKey, ids, metadata, snapshots}) {
    const {policy, created, verifiedAt, maxDepth, expandedDepth, failures, consensus = new Map()} = deserialize(metadata);
    const bytes = snapshots.reduce((sum, chunk) => sum + chunk.length, 0);
    if (policy !== diskPolicy() || !Number.isSafeInteger(created) || !Number.isSafeInteger(verifiedAt) ||
        !Number.isInteger(maxDepth) || !Number.isInteger(expandedDepth) || expandedDepth < 0 ||
        expandedDepth > maxDepth || maxDepth > config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX ||
        !(failures instanceof Map) || failures.size > MAX_VERDICTS || !ids.includes(id) ||
        !(consensus instanceof Map) || [...consensus].some(([key, decision]) => !failures.has(key) || !consensusDecision(decision)) ||
        !snapshots.length || bytes > MAX_EVIDENCE_BYTES) {
        return;
    }
    const [snapshot, ...linkedSnapshots] = snapshots;
    const group = {
        diskKey, extended: true, snapshot, linkedSnapshots, bytes, maxDepth, expandedDepth, funding: new Set(),
        consensus: new Map([...consensus].filter(([key]) => ids.includes(key)))
    };
    const evidence = decode(group);
    const results = new Map();
    for (const key of ids) {
        const result = failures.get(key);
        if (!rejection(result) || result.transaction_id !== key || result.type !== 'validation_response' ||
            !evidence.transactions.has(key) || !evidence.transactions.has(result.transaction_id_fail)) {
            return;
        }
        results.set(key, result);
    }
    // Rebuild the overlap index from freshly matched signed inputs, including
    // stable leaves whose inputs were never probed during the original walk.
    evidence.sources = new Map();
    const clockMatches = () => ntp.initialized && Date.now() >= created && ntp.now().getTime() >= verifiedAt;
    return {group, evidence, results, clockMatches};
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
            this.bytes -= group.bytes;
            if (this.entries.get(group.root)?.group === group) {
                this.entries.delete(group.root);
            }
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
        // seconds. Prefer to keep expensive proofs while they are useful,
        // and finalized consensus rejections longest of all.
        const now = Date.now();
        let ordinary, unconfirmed;
        for (const group of this.groups) {
            if (now < group.created || now - group.created >= group.lifetime) {
                this._deleteGroup(group);
                return;
            }
            if (!ordinary && !group.extended) {
                ordinary = group;
            }
            if (!unconfirmed && !group.consensus?.size) {
                unconfirmed = group;
            }
        }
        this._deleteGroup(ordinary || unconfirmed || this.groups.values().next().value);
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

    _makeRoom(bytes, count) {
        while (this.groups.size >= MAX_RESULTS || this.entries.size + this.ancestors.size + count > MAX_VERDICTS ||
               this.bytes + bytes > MAX_EVIDENCE_BYTES) {
            this._evict();
        }
    }

    _insert(group, results) {
        this.bytes += group.bytes;
        this.groups.add(group);
        for (const [key, result] of results) {
            const index = key === group.root ? this.entries : this.ancestors;
            index.set(key, {group, result, snapshot: group.snapshot, fundingOnly: key !== group.root && !group.extended});
        }
    }

    // Promotion is only allowed after every record and spender set matched
    // during one quiet ledger interval. Never overwrite newer live decisions.
    promote(id, candidate, policy, canShare) {
        return this._adopt(id, candidate, policy, canShare);
    }

    // A rebased decision has only its own record checked. It can never be
    // shared as is: every consumer must compare the rest of the evidence.
    reinstate(id, candidate, policy) {
        return this._adopt(id, candidate, policy, () => false);
    }

    _adopt(id, {group, evidence, results}, policy, canShare) {
        for (const key of results.keys()) {
            if (this.get(key, true)) {
                results.delete(key);
            }
        }
        if (!results.has(id)) {
            return;
        }
        for (const key of group.consensus?.keys() || []) {
            if (!results.has(key)) {
                group.consensus.delete(key);
            }
        }
        this._makeRoom(group.bytes, results.size);
        Object.assign(group, {
            root: id, ids: new Set(results.keys()), dependencies: new Set(evidence.transactions.keys()),
            sources: evidence.sources, records: evidence.transactions.size,
            created: Date.now(), lifetime: DISPUTE_LIFETIME_MS, verifiedAt: ntp.now().getTime(), policy, canShare
        });
        this._insert(group, results);
        return this.entries.get(id);
    }

    // Detach a rejection before our own finalized verdict invalidates it.
    // Ancestor verdicts move with it only from the payment's own walk. In
    // a larger group the root, and possibly other verdicts, depend on it,
    // so prefer the payment's own decision with its narrower evidence.
    capture(id) {
        const own = this.entries.get(id);
        const entry = own && this.current(own.group) ? own : this.get(id);
        if (!entry || !rejection(entry.result)) {
            return;
        }
        const {group} = entry;
        let evidence;
        try {
            evidence = this.comparison(this.restore(entry));
        }
        catch {
            return;
        }
        const results = new Map();
        for (const key of group.root === id ? group.ids : [id]) {
            const found = (key === group.root ? this.entries : this.ancestors).get(key);
            if (found?.group === group) {
                results.set(key, _.cloneDeep(found.result));
            }
        }
        const {policy, maxDepth, expandedDepth, consensus} = group;
        return {evidence, results, policy, maxDepth, expandedDepth, consensus, sources: mergeSources([group, ...group.funding])};
    }

    // Record a successful comparison. A reinstated decision reaches the
    // disk only after every referenced record and spender set matched.
    verified(group, canShare, store) {
        group.canShare = canShare;
        if (!group.unverified) {
            return;
        }
        group.unverified = false;
        if (!store || !ntp.initialized || !this.groups.has(group)) {
            return;
        }
        const results = new Map();
        for (const key of group.ids) {
            const found = (key === group.root ? this.entries : this.ancestors).get(key);
            if (found?.group === group) {
                results.set(key, found.result);
            }
        }
        try {
            persist(store, group, results);
        }
        catch {
            // A failed encoding must leave the in-memory decision usable.
        }
    }

    // confirmed(id, pair) names a finalized consensus decision that the
    // stored payment still reflects. Only a proven rejection can carry it.
    save(job, result, store, confirmed, stats = {}) {
        const {id, evidence, policy, canShare} = job;
        const reason = cacheSkipReason(job);
        if (reason) {
            stats.cacheSkipReason = reason;
            return;
        }
        const extended = !!evidence.disputed || result.valid === false;
        const funding = new Set(evidence.funding);
        let data;
        try {
            if (extended) {
                const minimum = minimumCompactBytes(evidence);
                if (minimum > MAX_EVIDENCE_BYTES) {
                    stats.cacheSkipReason = 'oversize';
                    stats.cacheMinBytes = minimum;
                    return;
                }
            }
            data = extended ? compactSnapshot(evidence, describeRecord) : snapshot(evidence);
        }
        catch {
            stats.cacheSkipReason = 'encoding_failed';
            return;
        }
        stats.cacheBytes = data.length;
        if (data.length > MAX_EVIDENCE_BYTES) {
            stats.cacheSkipReason = 'oversize';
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
        this._makeRoom(data.length, results.size);
        // Link immutable snapshots instead of copying a potentially large
        // funding chain into every child. Never extend the inherited expiry.
        const created = extended ? Date.now() : evidence.oldestProof ?? Date.now();
        let lifetime = extended ? DISPUTE_LIFETIME_MS : LIFETIME_MS;
        for (const proof of funding) {
            if (!this.current(proof, policy)) {
                stats.cacheSkipReason = 'stale_funding';
                return;
            }
            lifetime = Math.min(lifetime, proof.created + proof.lifetime - created);
        }
        let consensus;
        for (const [key, value] of results) {
            const decision = rejection(value) && confirmed?.(key, evidence.transactions.get(key));
            if (decision) {
                (consensus ??= new Map()).set(key, decision);
            }
        }
        const group = {
            root: id, ids: new Set(results.keys()), dependencies: new Set(evidence.transactions.keys()),
            created, lifetime, funding, sources: fundingSources(evidence.transactions),
            maxDepth: evidence.maxDepth, expandedDepth: evidence.expandedDepth,
            records: evidence.transactions.size + (evidence.skippedRecords || 0),
            verifiedAt: ntp.now().getTime(), policy, canShare, extended, snapshot: data, bytes: data.length, consensus
        };
        this._insert(group, results);
        if (extended && store && ntp.initialized) {
            try {
                persist(store, group, results);
            }
            catch {
                // A failed encoding must leave the completed in-memory result usable.
            }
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
