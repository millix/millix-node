import database from '../../database/database';
import eventBus from '../event-bus';
import network from '../../net/network';
import peer from '../../net/peer';
import peerRotation from '../../net/peer-rotation';
import genesisConfig from '../genesis/genesis-config';
import config, {SHARD_ZERO_NAME} from '../config/config';
import {DEFAULT_PROOF_CACHE_MIB} from '../config/validation-cache';
import async from 'async';
import _ from 'lodash';
import wallet from './wallet';
import walletUtils from './wallet-utils';
import console from '../console';
import task from '../task';
import ntp from '../ntp';
import cache from '../cache';
import walletSync from './wallet-sync';
import mutex from '../mutex';
import {NodeVersion} from '../utils/utils';
import escrow from './escrow';
import ValidationWork from './validation-work';
import FundingProofCache from './funding-proof-cache';
import ValidationProofStore from './validation-proof-store';
import ValidationResultCache, {
    addFundingSources, diskCandidate, provesInvalidSpend, rebasedRejection, recordsDecision, sameValidationRecord,
    stableFunding, validationPolicy
} from './validation-result-cache';
import backlogMetrics from '../backlog-metrics';
import {countBacklog} from '../../database/repositories/eligible-backlog';
import {isFinalRecord, OUTPUT_EXPIRY_START, rankSpends, spendRulesActive} from './spend-rules';


const MAX_VALIDATOR_RETRY_WAIT = 60 * 1000;
const VALIDATOR_CAPACITY_RETRY_WAIT = 5000;
const VALIDATOR_REQUEST_WAIT = 15 * 1000;
const VALIDATOR_POLL_INTERVAL = 4000;
const VALIDATOR_RESERVE = 2;
const PRIORITY_VOTE_GAP = 2;
const ROUND_PROGRESS_INTERVAL = 30 * 1000;
const BACKLOG_INTERVAL = 60 * 1000;
const BACKLOG_TASK = 'wallet_transaction_consensus_backlog';
const MAX_CONSENSUS_REJECTIONS = 4096;
const FUNDING_SYNC_RETRY_MS = 60 * 1000;
const FUNDING_SYNC_SEARCH_DEPTH = 512;
// a peer vote on a spend rules winner (redecideSpend) no longer counts as
// under way after this long
const REDECISION_TIMEOUT = 30 * 60 * 1000;
// the most final spends one winner can make give way in its stable write
const REDECISION_DEMOTE_MAX = 64;

function outputKey(input) {
    return input.output_transaction_id + ':' + input.output_position;
}

function firstRoundVotes(round) {
    return Object.values(round.consensus_round_response[0]).filter(entry => entry.response).length;
}

function rejectionOutcome(failure) {
    return failure.cause === 'transaction_double_spend' ? 'double_spend' : 'invalid';
}

function touchesProof(group, transaction) {
    return group.dependencies.has(transaction.transaction_id) ||
           transaction.transaction_input_list.some(input => {
               const position = group.sources.get(input.output_transaction_id);
               return position === null || position === input.output_position;
           });
}

function intersects(first, second) {
    if (first.size > second.size) {
        return intersects(second, first);
    }
    for (const id of first.keys()) {
        if (second.has(id)) {
            return true;
        }
    }
    return false;
}

export class WalletTransactionConsensus {
    clearState() {
        this._clearLocalRetries();
        this._clearValidationDeadlines();
        for (const consensusData of Object.values(this._consensusRoundState || {})) {
            consensusData.resolve?.();
        }

        // One deadline and return address per requester, one walk per payment.
        this._transactionValidationState            = {};
        this._validationJobs                        = new Map();
        this._validationResults                     = new ValidationResultCache();
        this._fundingProofs                         = new FundingProofCache();
        this._proxyRevision                         = Symbol();
        this._consensusRoundState                   = {
            /*[transaction.transaction_id]: {
             consensus_round_validation_count  : int,
             consensus_round_invalid_count     : int,
             consensus_round_double_spend_count: int,
             consensus_round_not_found_count   : int,
             consensus_round_count             : int,
             consensus_round_response          : array,
             consensus_round_node_discard      : array,
             timestamp: int,
             resolve : func,
             active  : bool
             }*/
        };
        this._transactionValidationRejected         = new Set();
        // Spend rules winners sent to a peer vote this run (redecideSpend),
        // each at most once.
        this._redecisions                           = new Map();
        // Rejections this node finalized in its own rounds. Each marks the
        // local proof of that verdict but never substitutes for one.
        this._consensusRejections                   = new Map();
        this._validationSignatureScope              = {};
        this._validationReservations                = new Set();
        this._walletBacklogCheck                    = null;
        this._nextWalletBacklogCheck                = 0;
        this._nextRejectedOutputCheck               = 0;
        this._stalledTransactions                   = new Map();
        this._preferSettledAfterStall               = false;
        this._fundingSync                           = {retryAt: new Map()};
        this._validatorBackoff                      = new Map();
        this._capacityWaiters                       = new Map();
        this._validationPrepareState                = {
            /*[transaction.transaction_id] : {
             transaction_not_found_count: int
             }*/
        };
        this._validationWatchDogState               = {
            /*[transaction.transaction_id]: {
             timestamp: int
             }*/
        };
        this._transactionRetryValidation            = {};
        // how many times each payment was set aside in a row: its next wait doubles each time (_setAside)
        this._transactionRetryAttempt               = {};
        this._transactionObjectCache                = {};
        this._lastTransactionValidatedTimestamp     = undefined;
        this.transactionValidationCount             = 0;
    }

    async initialize() {
        this.clearState();
        task.scheduleTask('wallet_transaction_consensus_do_transaction_validation', () => this.doValidateTransaction(), 15000);
        this._backlogSample = null;
        this._sampleBacklog();
        task.scheduleTask(BACKLOG_TASK, () => this._sampleBacklog(), BACKLOG_INTERVAL);
        await this._openValidationProofStore(config.DATABASE_CONNECTION.FOLDER);
    }

    // The wallet can stop and restart without exiting the process. Serialize
    // opens and closes, detaching synchronously from any unfinished jobs.
    _openValidationProofStore(folder, maxBytes = (config.CONSENSUS_VALIDATION_PROOF_CACHE_MIB ?? DEFAULT_PROOF_CACHE_MIB) * 1024 * 1024) {
        const closed = this._closeValidationProofStore();
        const opening = this._proofStoreTask = closed.then(async () => {
            if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || this._proofStoreTask !== opening) {
                return;
            }
            try {
                const store = await new ValidationProofStore(folder, maxBytes).open();
                if (this._proofStoreTask === opening) {
                    this._proofStore = store;
                }
                else {
                    await store.close();
                }
            }
            catch (error) {
                console.error('[wallet-transaction-consensus] persistent proofs unavailable', error);
            }
        });
        return opening;
    }

    _closeValidationProofStore() {
        const store = this._proofStore;
        this._proofStore = null;
        this._proofStoreTask = (this._proofStoreTask || Promise.resolve()).then(() => store?.close());
        return this._proofStoreTask;
    }

    stop() {
        this._clearLocalRetries();
        this._fundingSync = null;
        task.removeTask('wallet_transaction_consensus_do_transaction_validation');
        task.removeTask(BACKLOG_TASK);
        this._backlogRead = null;
        this._capacityWaiters?.clear();
        this._clearValidationDeadlines();
        this._transactionValidationState = {};
        this._validationJobs?.clear();
        this._validationResults = new ValidationResultCache();
        this._fundingProofs = new FundingProofCache();
        this._proxyRevision = Symbol();
        return this._closeValidationProofStore();
    }

    // Keep SQL out of the stats request, wallet selection and watchdog. The
    // observed change includes all writers, including maintenance and imports.
    async _sampleBacklog() {
        if (this._backlogRead) {
            return;
        }
        const read = this._backlogRead = {};
        try {
            const keys = [wallet.defaultKeyIdentifier, ...config.EXTERNAL_WALLET_KEY_IDENTIFIER];
            const excluded = this._getPendingTransactionExclusions(false);
            const counts = await this._readPendingTransactionShards(repository => countBacklog(repository, keys, excluded));
            if (read !== this._backlogRead || wallet.defaultKeyIdentifier !== keys[0]) {
                return;
            }
            const now = Date.now();
            const last = this._backlogSample;
            const elapsed = last ? now - last.sampled_at_ms : 0;
            const unstable = _.sumBy(counts, 'unstable');
            this._backlogSample = {
                sampled_at_ms           : now,
                unstable,
                eligible                : _.sumBy(counts, 'eligible'),
                net_reduction_per_minute: elapsed > 0 ? _.round((last.unstable - unstable) * 60000 / elapsed, 2) : null
            };
            console.log('[wallet-transaction-consensus-status] consensus backlog', JSON.stringify(this.getBacklogStats()));
        }
        catch (error) {
            // A failed shard read must not look like a drop in the backlog.
            console.error('[wallet-transaction-consensus-status] failed to sample consensus backlog', error);
        }
        finally {
            if (read === this._backlogRead) {
                this._backlogRead = null;
            }
        }
    }

    getBacklogStats() {
        return {
            ...(this._backlogSample ?? {sampled_at_ms: null, unstable: null, eligible: null, net_reduction_per_minute: null}),
            active     : this.getActiveConsensusRoundCount(),
            validator  : this._validatorStats(),
            last_minute: backlogMetrics.snapshot()
        };
    }

    _validatorStats() {
        const jobs = Array.from(this._validationJobs?.values() || []);
        return {
            limit: config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX,
            active: jobs.length,
            background: jobs.filter(job => job.background).length,
            waiting: this._capacityWaiters?.size || 0
        };
    }

    isRunningValidationForWalletTransaction() {
        return _.some(this._consensusRoundState, 'is_wallet_transaction');
    }

    addTransactionToCache(transaction) {
        this.invalidateValidationResult(transaction.transaction_id);
        this._transactionObjectCache[transaction.transaction_id] = transaction;
        this._proxyRevision = Symbol();
    }

    deleteTransactionFromCache(transactionID) {
        if (this._transactionObjectCache[transactionID]) {
            delete this._transactionObjectCache[transactionID];
            this._proxyRevision = Symbol();
        }
    }

    invalidateValidationResult(transactionID) {
        this._validationResults?.invalidate(transactionID);
        this._fundingProofs?.delete(transactionID);
        this._proofStore?.invalidate(transactionID);
        cache.removeCacheItem('validation', transactionID);
    }

    getRejectedTransactionList() {
        return this._transactionValidationRejected;
    }

    getRetryTransactionList() {
        return this._transactionRetryValidation;
    }

    // The wallet's periodic cleanup makes a payment eligible again. It
    // still counts as a stalled retry when reserving a slot for fresh work.
    releaseRetryCooldown(transactionID) {
        delete this._transactionRetryValidation[transactionID];
    }

    removeFromRetryTransactions(transactionID) {
        this.releaseRetryCooldown(transactionID);
        this._stalledTransactions.delete(transactionID);
    }

    removeFromRejectedTransactions(transactionID) {
        this._transactionValidationRejected.delete(transactionID);
    }

    resetTransactionValidationRejected() {
        this._transactionValidationRejected = new Set();
    }

    _rememberStall(transactionID, eligibleAt) {
        // Keep the history independent of wallet cleanup of the retry time.
        this._stalledTransactions.set(transactionID, eligibleAt + config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX);
        this._preferSettledAfterStall = true;
    }

    /**
     * sets a payment aside after a round that settled nothing, and says when it is asked again: the wait starts at
     * baseWait and doubles each time the payment is set aside in a row, up to CONSENSUS_VALIDATION_RETRY_WAIT_MAX. A
     * payment set aside used to stay aside until the wallet had nothing else pending or the node restarted; with a
     * payment arriving every minute that was hours (node-158: 78 payments made over four days settled in the two
     * minutes after a restart)
     */
    _setAside(transactionID, baseWait, stalled = false) {
        const attempt = (this._transactionRetryAttempt[transactionID] || 0) + 1;
        const wait    = Math.min(baseWait * Math.pow(2, attempt - 1), config.CONSENSUS_VALIDATION_RETRY_WAIT_MAX);
        const retryAt = Date.now() + wait;
        this._transactionRetryAttempt[transactionID]    = attempt;
        this._transactionRetryValidation[transactionID] = retryAt;
        if (stalled) {
            this._rememberStall(transactionID, retryAt);
        }
        this._transactionValidationRejected.add(transactionID);
        console.log('[wallet-transaction-consensus-status] set aside', transactionID, 'try', attempt, 'asked again in', Math.round(wait / 1000), 's');
    }

    // A refresh can share dozens of inputs with the same competitor. Keep a
    // single hash-checked copy of each transaction for this request only.
    _rememberForValidation(pair, context) {
        const {transaction_id: id, transaction_input_list: inputs} = pair.transaction;
        // A later sibling can expose a conflict with an ancestor we skipped.
        // Replay once with the complete spend and dependency indexes.
        for (const proof of context.evidence?.funding || []) {
            if (touchesProof(proof, pair.transaction)) {
                context.evidence.retryFunding = true;
                throw {cause: 'peer_error', transaction_id_fail: id};
            }
        }
        context.transactions.set(id, pair);
        if (context.evidence) {
            pair.disputed = !!walletUtils.hasDisputedTransactionStatus(pair.stored);
            if (pair.disputed) {
                this._markDisputed(context);
            }
        }
        // Even two stable ancestors can compete with one another. Index
        // signed inputs as we read them, before taking any stability shortcut.
        for (const input of inputs) {
            const key = outputKey(input);
            const previous = context.spenders.get(key);
            if (previous && previous !== id) {
                this._markDisputed(context);
                context.contested.add(previous);
                context.contested.add(id);
                context.evidence?.steps.delete(previous);
            }
            else {
                context.spenders.set(key, id);
            }
        }
    }

    async _readFundingProofs(ids, context) {
        const {work, prefetched, validationSlot: {job}} = context;
        const stale = [];
        for (const id of ids) {
            const entry = this._fundingProofs.get(id, job.policy);
            if (entry?.canShare()) {
                prefetched.set(id, this._fundingProofs.restore(entry));
            }
            else if (entry) {
                stale.push(id);
            }
        }
        if (!stale.length || context.skipFundingRechecks) {
            return;
        }

        // A write anywhere prompts one batched comparison. Only the steps
        // whose own record or input outpoints changed lose their proofs.
        const canShare = this._captureValidationRevisions();
        const quiet = canShare();
        const evidence = this._fundingProofs.batch(stale, context, quiet);
        const changed = new Set();
        work.counts.fundingRechecks += evidence.transactions.size;
        const checked = await work.measure('recheck', () => this._checkValidationEvidence(job, evidence, changed)).catch(() => false);
        if (!checked || (quiet && !canShare()) || job.policy !== validationPolicy()) {
            // Avoid repeatedly comparing overlapping batches under write
            // pressure. Fall back to the normal walk on this attempt.
            context.skipFundingRechecks = true;
            return;
        }
        for (const [id, pair] of evidence.transactions) {
            const entry = this._fundingProofs.get(id, job.policy);
            if (entry !== pair.fundingProof) {
                continue;
            }
            if (changed.has(id)) {
                context.checkedFunding.set(id, null);
                this._fundingProofs.delete(id);
                work.counts.fundingInvalidations++;
                continue;
            }
            if (quiet) {
                entry.canShare = canShare;
                context.checkedFunding.set(id, pair);
            }
            if (stale.includes(id)) {
                prefetched.set(id, pair);
            }
        }
    }

    async _checkFundingResult(entry, pair, context) {
        const {work, checkedFunding, validationSlot: {job}} = context;
        const {group} = entry;
        const id = pair.transaction.transaction_id;
        const proof = this._validationResults.comparison(this._validationResults.restore(entry));
        if (!sameValidationRecord(proof.transactions.get(id), pair)) {
            return false;
        }
        // After a write the funding read may already have confirmed an
        // entire batch of independent steps. Compare only the remaining
        // records and probes, including every disputed outpoint.
        const checked = new Set();
        for (const [key, record] of proof.transactions) {
            const step = checkedFunding.get(key);
            if (step === null) {
                return false;
            }
            if (step?.fundingProof.canShare() && sameValidationRecord(record, step)) {
                proof.transactions.delete(key);
                if (!step.stable) {
                    checked.add(key);
                }
            }
        }
        proof.probes = proof.probes.filter(probe => !checked.has(probe.transactionID) || probe.spenders?.length);
        work.counts.fundingRechecks += proof.transactions.size;
        const valid = await this._checkValidationEvidence(job, proof);
        if (!context.evidence.startRevision() || this._validationResults.get(id, true) !== entry) {
            return false;
        }
        if (!valid) {
            this._discardValidationResult(id, entry, work);
            return false;
        }
        this._validationResults.verified(group, context.evidence.startRevision, this._proofStore);
        return true;
    }

    async _reuseFundingResult(entry, pair, context, depth) {
        const {work, evidence, validationSlot: {job}} = context;
        const {group} = entry;
        const id = pair.transaction.transaction_id;
        if (job.skipFundingResults || evidence.usedProxy || work.uncacheable || context.skipFundingRechecks ||
            context.triedFunding.has(group) || !evidence.startRevision()) {
            return false;
        }
        // A single snapshot may cover thousands of ancestors. Never
        // compare it again for every deeper link after a mismatch.
        context.triedFunding.add(group);
        // A stable leaf may sit at the limit. Every transaction whose
        // inputs needed expansion must still fit strictly below it.
        if (group.expandedDepth === undefined || depth + group.expandedDepth >= config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX) {
            return false;
        }
        // A standalone verdict is safe only while its hidden
        // branch is isolated from this walk. Include previously used proofs.
        const parts = [group, ...group.funding];
        for (const part of parts) {
            if (!part.sources) {
                return false;
            }
            for (const [key, other] of context.transactions) {
                if (key !== id && touchesProof(part, other.transaction)) {
                    return false;
                }
            }
            for (const other of evidence.funding) {
                if (intersects(part.dependencies, other.dependencies) || intersects(part.sources, other.sources)) {
                    return false;
                }
            }
        }
        if (!group.canShare()) {
            if (!entry.result.valid) {
                // Checking the winner's history can outlive the requesting
                // peer. A stale rejection must not extend a fresh valid vote.
                this._retainDisputedJob(job);
            }
            const matches = await work.measure('recheck', () => this._checkFundingResult(entry, pair, context)).catch(() => false);
            this._checkValidationTime(context, depth);
            if (!matches) {
                // The same deep winner can occur in every linked decision.
                // Fall back to individual checks instead of comparing it again.
                for (const proof of group.funding) {
                    context.triedFunding.add(proof);
                }
                return false;
            }
        }
        for (const part of parts) {
            evidence.funding.add(part);
        }
        evidence.skippedRecords = (evidence.skippedRecords || 0) + group.records - 1;
        evidence.expandedDepth = Math.max(evidence.expandedDepth ?? 0, depth + group.expandedDepth);
        evidence.maxDepth = Math.max(evidence.maxDepth, depth + group.maxDepth);
        work.counts.maxDepth = Math.max(work.counts.maxDepth, evidence.maxDepth);
        work.counts.fundingHits += group.records - 1;
        if (entry.result.valid) {
            work.counts.fundingShortcuts++;
        }
        else {
            work.counts.negativeFundingShortcuts++;
        }
        work.funding = undefined;
        return true;
    }

    async _prefetchForValidation(transactionID, context, siblings, fundingDepth, probe) {
        const {work, prefetched, transactions} = context;
        let ids = [transactionID];
        // Keep proxy objects on their existing independent integrity path.
        const proxy = this._transactionObjectCache?.[transactionID];
        if (proxy && context.evidence) {
            context.evidence.usedProxy = true;
        }
        if (!proxy && siblings) {
            for (const id of siblings) {
                if (ids.length >= config.TRANSACTION_INPUT_MAX) {
                    break;
                }
                if (id !== transactionID && !transactions.has(id) && !prefetched.has(id) && !this._transactionObjectCache?.[id]) {
                    ids.push(id);
                }
            }
        }
        // Roots and competing candidates retain their independent reads.
        if (context.evidence && fundingDepth !== undefined && !proxy && this._fundingProofs.entries.size) {
            await this._readFundingProofs(ids, context);
            ids = ids.filter(id => !prefetched.has(id));
            if (!ids.length) {
                work.funding = undefined;
                return;
            }
        }
        const results = await work.measure('read', () => work.read(ids, async (batch, bodies) => {
            this._checkValidationTime(context, 0);
            // Only look ahead on a single funding path. A proxy, competing
            // spend, sibling batch or shared proof starts a new path.
            const chain = fundingDepth >= 2 && siblings.size === 1 && !proxy && !bodies.has(transactionID);
            if (!chain) {
                work.funding = undefined;
            }
            // A lone remaining sibling may fail. Its error must wait for
            // that input instead of masking the requested source.
            if (batch.length === 1 && batch[0] === transactionID && (proxy || !bodies.has(transactionID))) {
                return new Map([[transactionID, await this._loadVerifiedTransaction(transactionID, !context.local, chain ? work : undefined, probe)]]);
            }
            return wallet.readVerifiedTransactions(batch, bodies);
        }));
        for (const [id, pair] of results) {
            prefetched.set(id, pair);
        }
    }

    async _readForValidation(transactionID, context, siblings, fundingDepth, probe) {
        if (!context.transactions.has(transactionID)) {
            let pair;
            try {
                const pending = context.prefetched.get(transactionID)?.fundingProof;
                if (pending && (!pending.canShare() || this._fundingProofs.get(transactionID, context.validationSlot.job.policy) !== pending)) {
                    context.prefetched.delete(transactionID);
                }
                if (!context.prefetched.has(transactionID)) {
                    await this._prefetchForValidation(transactionID, context, siblings, fundingDepth, probe);
                }
                // A prefetched failure matters only when we reach that input.
                pair = context.prefetched.get(transactionID);
                context.prefetched.delete(transactionID);
                if (pair.error) {
                    throw pair.error;
                }
            }
            catch (error) {
                // A missing ancestor may arrive before another peer joins.
                // Record it before disputed history turns the miss into an abstention.
                if (error?.cause === 'transaction_not_found') {
                    context.evidence?.missing.add(transactionID);
                    // Only a missing input of a locally checked payment can
                    // trigger wallet sync. A competitor index or a peer's
                    // reported failure is not a funding reference.
                    if (context.local && fundingDepth !== undefined) {
                        context.missingFunding = transactionID;
                    }
                }
                else if (context.evidence && error?.cause !== 'consensus_timeout') {
                    context.evidence.unavailable = true;
                }
                throw error;
            }
            // Payload verification replaces the sorted lists on its transaction.
            // Keep those assignments local if a refreshed walk reuses a body.
            if (pair.unreliable) {
                context.work.uncacheable = true;
            }
            if (pair.fundingProof) {
                context.work.counts.fundingHits++;
                context.evidence.oldestProof = Math.min(context.evidence.oldestProof ?? Infinity, pair.fundingProof.created);
                context.verifiedPayloads.add(transactionID);
            }
            this._rememberForValidation(context.validationSlot ? {...pair, transaction: {...pair.transaction}} : pair, context);
        }
        return context.transactions.get(transactionID);
    }

    async _getValidInputOnDoubleSpend(sourceID, targetID, inputs, context, depth) {
        // A competing proof must start with its own fresh funding path.
        context.work.funding = undefined;
        const unavailable = transactionID => ({response_type: 'peer_error', data: {transaction_id: transactionID}});
        const target = inputs.find(input => input.transaction_id === targetID);
        if (!target || target.output_transaction_id !== sourceID || target.output_position == null) {
            return unavailable(targetID);
        }

        // Index rows only identify candidates. Use the actual signed input
        // and date to establish membership and priority, including ties.
        const candidates = [];
        const competitors = new Set(inputs.map(input => input.transaction_id));
        competitors.delete(targetID);
        for (const transactionID of [...competitors, targetID]) {
            this._checkValidationTime(context, depth);
            if (transactionID !== targetID) {
                context.work.competitors.add(transactionID);
            }
            try {
                const {transaction} = await this._readForValidation(transactionID, context, competitors);
                const time = walletUtils.getTransactionDateFromNormalizedObject(transaction).getTime();
                if (!Number.isFinite(time) || !transaction.transaction_input_list.some(input =>
                    input.output_transaction_id === sourceID && input.output_position === target.output_position)) {
                    return unavailable(transactionID);
                }
                candidates.push({time, transactionID, transaction});
            }
            catch (error) {
                return unavailable(error?.transaction_id_fail || transactionID);
            }
        }

        let order = _.sortBy(candidates, ['time', 'transactionID']);
        if (spendRulesActive()) {
            let standing;
            try {
                standing = await this._rankingStanding(candidates.map(candidate => candidate.transactionID), context);
            }
            catch (error) {
                return unavailable(targetID);
            }
            this._checkValidationTime(context, depth);
            // A spend this node has not stored counts as seen now: whether
            // it is late changes with time, and so can this verdict.
            if ([...standing.values()].some(({firstSeen}) => firstSeen == null)) {
                context.work.uncacheable = true;
            }
            order = rankSpends(candidates.map(candidate => ({
                ...candidate, ...standing.get(candidate.transactionID),
                ...(context.finalityBlind && {final: false})
            })));
            if (!order) {
                // Every spend is late and none is final here. Nodes that saw
                // them in time decide; this one abstains.
                return unavailable(targetID);
            }
        }
        for (const {transactionID, transaction} of order) {
            // Reaching the caller's own position just lets it continue checking
            // the rest of its inputs. It has not yet proved this transaction.
            if (transactionID === targetID) {
                return {response_type: 'transaction_valid', data: transaction};
            }
            if (context.rejected.has(transactionID)) {
                context.branchDependencies++;
                continue;
            }
            try {
                await this._validateSpend(transactionID, context, depth + 1, target);
                return {response_type: 'transaction_valid', data: transaction};
            }
            catch (error) {
                if (['proxy_time_limit_exceed', 'consensus_timeout', 'transaction_validation_max_depth'].includes(error?.cause)) {
                    throw error;
                }
                if (!provesInvalidSpend(error)) {
                    return unavailable(error?.transaction_id_fail || transactionID);
                }
            }
        }
        return unavailable(targetID);
    }

    // Remember each failed link as the walk unwinds. Other contenders may
    // share that funding chain. A previously accepted child also loses its
    // proof if we subsequently disprove one of its stable ancestors.
    _rejectSpend(transactionID, error, context) {
        this._markDisputed(context);
        const rejected = new Set([transactionID]);
        for (const id of rejected) {
            if (context.rejected.has(id)) {
                continue;
            }
            context.rejected.set(id, error);
            context.evidence?.steps.delete(id);
            context.evidence?.verdicts.delete(id);
            for (const child of context.dependents.get(id) || []) {
                rejected.add(child);
            }
        }
    }

    // A row, a proxy cache entry and an index lookup are all untrusted until
    // the original wire object hashes to the independently requested ID.
    async _loadVerifiedTransaction(transactionID, useProxyCache = true, work, probe) {
        const cached = useProxyCache && this._transactionObjectCache?.[transactionID];
        if (cached) {
            if (cached.transaction_id === transactionID && walletUtils.isValidTransactionHash(cached)) {
                return {transaction: cached, stored: null};
            }
            this.deleteTransactionFromCache(transactionID);
            this.invalidateValidationResult(transactionID);
            return wallet.readVerifiedTransaction(transactionID).catch(() => {
                throw {cause: 'peer_error', transaction_id_fail: transactionID};
            });
        }

        return wallet.readVerifiedTransaction(transactionID, work, probe);
    }

    async _verifyTransactionPayload(transaction, work) {
        const id = transaction.transaction_id;
        let result;
        try {
            result = await walletUtils.verifyTransaction(transaction, work);
        }
        catch (error) {
            throw {cause: 'peer_error', transaction_id_fail: id};
        }
        const [valid, reason] = result;
        // Even a rejected competitor may become eligible as time advances.
        if (work && reason === 'transaction_date_invalid') {
            work.uncacheable = true;
        }
        if (valid && !reason) {
            return;
        }
        if (reason === 'transaction_object_invalid') {
            // A missing entry in the local address registry is also a reason
            // verifyTransaction can fail for a hash-matching wire object.
            const versions = database.getRepository('address')?.supportedVersionSet;
            if ([...transaction.transaction_input_list, ...transaction.transaction_output_list].some(row => !versions?.has(row.address_version))) {
                throw {cause: 'peer_error', transaction_id_fail: id};
            }
        }
        if (!valid && ['transaction_consume_expired_output', 'transaction_object_invalid', 'transaction_date_invalid', 'transaction_refresh_invalid'].includes(reason)) {
            throw {cause: 'transaction_invalid', transaction_id_fail: id, message: reason};
        }
        throw {cause: 'peer_error', transaction_id_fail: id};
    }

    _clearValidationDeadlines() {
        for (const job of this._validationJobs?.values() || []) {
            clearTimeout(job.timer);
        }
    }

    _markDisputed(context) {
        if (!context.evidence || context.evidence.disputed) {
            return;
        }
        // A dispute can outlive a requester. Base the cache lifetime on
        // the final walk if a dependency change forces a restart.
        context.evidence.disputed = true;
        this._retainDisputedJob(context.validationSlot?.job);
    }

    _retainDisputedJob(job) {
        if (job && !job.disputed && this._validationJobs.get(job.id) === job) {
            job.disputed = true;
            this._scheduleValidationDeadline(job);
        }
    }

    // Reserve one of the existing workers for new payments. A late peer
    // joining a retained job must not free its background allowance.
    _tryBackgroundValidation(job) {
        if (!job.disputed || job.background) {
            return;
        }
        const {background, limit} = this._validatorStats();
        if (background < limit - 1) {
            job.background = true;
        }
    }

    // A disputed walk may be blocked in a read across several peer deadlines.
    // Keep one timer for the next reply even when the watchdog runs less often.
    _scheduleValidationDeadline(job) {
        if (job.timer || !job.nodes.size) {
            return;
        }
        const first = job.nodes.values().next().value;
        const deadline = this._transactionValidationState[first].timestamp + config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
        job.timer = setTimeout(() => {
            job.timer = null;
            if (this._validationJobs.get(job.id) !== job) {
                return;
            }
            const now = Date.now();
            for (const nodeID of job.nodes) {
                const slot = this._transactionValidationState[nodeID];
                if (now - slot.timestamp >= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX) {
                    this._timeoutValidation(nodeID, slot);
                }
            }
            this._scheduleValidationDeadline(job);
        }, Math.max(0, deadline - Date.now()));
        job.timer?.unref?.();
    }

    _hasLiveRequester(job, now) {
        if (this._validationJobs.get(job.id) === job) {
            for (const id of job.nodes) {
                if (now - this._transactionValidationState[id].timestamp < config.CONSENSUS_VALIDATION_WAIT_TIME_MAX) {
                    return true;
                }
            }
        }
        return false;
    }

    _canContinueValidation(job) {
        if (!job.nodes.size) {
            return job.background && this._validationJobs.get(job.id) === job;
        }
        if (this._hasLiveRequester(job, Date.now())) {
            return true;
        }
        if (!job.disputed || this._validationJobs.get(job.id) !== job) {
            return false;
        }
        for (const id of job.nodes) {
            this._timeoutValidation(id, this._transactionValidationState[id]);
        }
        return job.background;
    }

    _checkValidationTime({nodeID, validationSlot, proxyTimeStart, proxyTimeLimit, fundingSync}, depth) {
        if (fundingSync && fundingSync !== this._fundingSync) {
            throw {cause: 'consensus_timeout', depth};
        }
        if (nodeID || validationSlot) {
            const job = (validationSlot || this._transactionValidationState[nodeID])?.job;
            if (!job || !this._canContinueValidation(job)) {
                throw {cause: 'consensus_timeout', depth};
            }
        }
        if (proxyTimeLimit != null && proxyTimeStart != null && Date.now() - proxyTimeStart >= proxyTimeLimit) {
            throw {cause: 'proxy_time_limit_exceed', depth};
        }
    }

    // finalityBlind: rank competing spends as if none were final here, as a
    // node that finalized another of them, or none, ranks them. Only a
    // prediction: such a walk never makes a local proof.
    _createValidationContext(nodeID, {proxyTimeStart, proxyTimeLimit, validationJob, finalityBlind = false} = {}) {
        const validationSlot = nodeID ? this._transactionValidationState[nodeID] : validationJob && {job: validationJob};
        return {
            nodeID, proxyTimeStart, proxyTimeLimit, finalityBlind,
            validationSlot,
            work: validationSlot?.job.work || new ValidationWork(null, {shareReads: false}),
            prefetched: new Map(),
            checkedFunding: new Map(),
            triedFunding: new Set(),
            transactions: new Map(),
            active: new Set(),
            spenders: new Map(),
            contested: new Set(),
            branchDependencies: 0,
            verifiedPayloads: new Set(),
            validated: new Set(),
            dependents: new Map(),
            rejected: new Map()
        };
    }

    async _validateTransaction(transaction, nodeID, options) {
        const context = this._createValidationContext(nodeID, options);
        if (context.validationSlot) {
            // Include requests admitted together before taking the first read.
            await Promise.resolve();
            const {job} = context.validationSlot;
            job.policy = validationPolicy();
            job.canShare = this._captureValidationRevisions();
            job.evidence = context.evidence = {
                transactions: context.transactions, missing: new Set(), probes: [], steps: new Set(),
                startRevision: job.canShare, verdicts: new Map(), funding: new Set(), maxDepth: 0, expandedDepth: 0
            };
        }
        const transactionID = typeof transaction === 'object' ? transaction.transaction_id : transaction;
        if (typeof transaction === 'object') {
            const stored = transaction.is_stable !== undefined ? transaction : null;
            if (stored) {
                transaction = walletUtils.normalizeStoredTransaction(database.getRepository('transaction'), stored, transactionID);
            }
            if (!transaction || (!stored && !walletUtils.isValidTransactionHash(transaction))) {
                throw {cause: 'peer_error', transaction_id_fail: transactionID};
            }
            this._rememberForValidation({transaction, stored}, context);
        }
        await this._validateSpend(transactionID, context, 0);
    }

    async _validateSpend(transactionID, context, depth, contestedInput = null) {
        context.work.counts.maxDepth = Math.max(context.work.counts.maxDepth, depth);
        if (context.evidence) {
            context.evidence.maxDepth = Math.max(context.evidence.maxDepth, depth);
        }
        this._checkValidationTime(context, depth);
        if (context.active.has(transactionID)) {
            // A circular dependency cannot supply a proof for itself.
            throw {cause: 'peer_error', transaction_id_fail: transactionID};
        }
        // A proven loser can also appear as a funding transaction in the
        // same request. Its stored stable flag cannot override that proof.
        if (context.rejected.has(transactionID)) {
            context.branchDependencies++;
            context.work.counts.reusedProofs++;
            throw context.rejected.get(transactionID);
        }
        if (context.validated.has(transactionID)) {
            context.branchDependencies++;
            context.work.counts.reusedProofs++;
            return;
        }

        const pair = await this._readForValidation(transactionID, context);
        const {transaction, stored} = pair;
        this._checkValidationTime(context, depth);
        const disputed = pair.disputed ?? walletUtils.hasDisputedTransactionStatus(stored);
        const contested = context.contested.has(transactionID);
        const unopposed = !contestedInput && !disputed && !contested;
        const stable = depth > 0 && unopposed && stableFunding(pair);
        // A direct request cannot rely on a sibling's verdict, a skipped
        // contested input, or expansion of a normally stable source forced
        // by another branch. Track these influences across the entire subtree.
        const candidate = depth > 0 && !contestedInput && context.evidence;
        if (candidate && !disputed && contested && stableFunding(pair)) {
            // A direct request for this ID would expand it too. Only the
            // ancestors above it may depend on the missing shortcut.
            context.branchDependencies++;
        }
        const before = context.branchDependencies;
        const eligible = candidate && !contested && !stable;
        let completed = eligible && this._validationResults.get(transactionID, true);
        let fromDisk = false;
        let reusedRejection = false;
        context.active.add(transactionID);
        try {
            if (eligible && !completed && !context.validationSlot.job.skipFundingResults && !context.validationSlot.job.skipDiskProofs &&
                !context.skipFundingRechecks && !context.evidence.usedProxy && !context.work.uncacheable &&
                this._proofStore?.has(transactionID)) {
                completed = await this._restoreRejection(context.validationSlot.job, transactionID, context.evidence.startRevision);
                this._checkValidationTime(context, depth);
                fromDisk = !!completed;
            }
            // The funding read has checked the requested ID and hash. An
            // independent rejection can also prove the payload itself failed.
            const result = completed?.result;
            if (result?.valid === false && provesInvalidSpend(result) && result.message !== 'transaction_date_invalid' &&
                await this._reuseFundingResult(completed, pair, context, depth)) {
                reusedRejection = true;
                if (fromDisk) {
                    context.work.counts.diskProofHits++;
                }
                // Propagate the original failed link through _rejectSpend,
                // leaving the request and response fields to the caller.
                throw _.cloneDeep(_.pick(result, ['cause', 'transaction_id_fail', 'transaction_input_double_spend', 'message']));
            }
            if (!context.verifiedPayloads.has(transactionID)) {
                await context.work.measure('payload', () => this._verifyTransactionPayload(transaction, context.work));
                context.verifiedPayloads.add(transactionID);
            }
            if (transactionID === genesisConfig.genesis_transaction) {
                return;
            }
            if (stable) {
                context.evidence?.steps.add(transactionID);
                return;
            }
            // Only the isolated, non-voting sync search can look farther.
            // No validation, local decision or proof uses that context.
            if (depth >= (context.fundingSync ? FUNDING_SYNC_SEARCH_DEPTH : config.CONSENSUS_VALIDATION_REQUEST_DEPTH_MAX)) {
                throw {cause: 'transaction_validation_max_depth', transaction_id_fail: transactionID};
            }
            if (unopposed && result?.valid && await this._reuseFundingResult(completed, pair, context, depth)) {
                context.validated.add(transactionID);
                return;
            }
            if (context.evidence) {
                context.evidence.expandedDepth = Math.max(depth, context.evidence.expandedDepth);
            }
            await this._validateSpendInputs(pair, context, depth, contestedInput, unopposed);
            context.validated.add(transactionID);
            if (candidate && before === context.branchDependencies) {
                context.evidence.verdicts.set(transactionID, null);
            }
        }
        catch (error) {
            if (provesInvalidSpend(error)) {
                this._rejectSpend(transactionID, error, context);
                // A child referencing this failure cannot replace the
                // independent ancestor proof with its broader snapshot.
                if (candidate && !reusedRejection && before === context.branchDependencies) {
                    context.evidence.verdicts.set(transactionID, error);
                }
            }
            // Abstain when disputed history is incomplete. Full nodes can
            // fetch the missing ancestor for the next check.
            if ((disputed || contestedInput) && error?.cause === 'transaction_not_found') {
                if (context.nodeID && config.MODE_NODE_SYNC_FULL && !context.transactions.has(error.transaction_id_fail)) {
                    wallet.requestTransactionFromNetwork(error.transaction_id_fail, {priority: 1, dispatch_request: true});
                }
                throw {cause: 'peer_error', transaction_id_fail: error.transaction_id_fail};
            }
            throw error;
        }
        finally {
            context.active.delete(transactionID);
        }
    }

    _loadCompetingInputs(transaction, contestedInput, work) {
        // The parent already checked this exact output. Every sibling still
        // needs a fresh lookup.
        const inputs = contestedInput ? transaction.transaction_input_list.filter(input =>
            input.output_transaction_id !== contestedInput.output_transaction_id ||
            input.output_position !== contestedInput.output_position) : transaction.transaction_input_list;
        return this._lookupSpenders(inputs, transaction.transaction_id, work);
    }

    // Whether a spend validates when finality on this node counts for
    // nothing, as a node that finalized another spend of its outputs, or
    // none, ranks the spends: 'valid', 'invalid' (proven) or 'unknown' (not
    // in time, or not provable here). verdicts keeps one caller's answers;
    // proxyTimeStart and proxyTimeLimit are that caller's budget.
    async _blindVerdict(transactionID, verdicts, {proxyTimeStart, proxyTimeLimit}) {
        if (!verdicts.has(transactionID)) {
            if (Date.now() - proxyTimeStart >= proxyTimeLimit) {
                return 'unknown';
            }
            let verdict;
            try {
                await this._validateTransaction(transactionID, undefined, {proxyTimeStart, proxyTimeLimit, finalityBlind: true});
                verdict = 'valid';
            }
            catch (error) {
                // A future date is no proof: the spend becomes valid in time.
                verdict = provesInvalidSpend(error) && error.message !== 'transaction_date_invalid' ? 'invalid' : 'unknown';
            }
            verdicts.set(transactionID, verdict);
        }
        return verdicts.get(transactionID);
    }

    // How the spend rules settle an output among its stored spends when
    // finality on this node counts for nothing, as on a node that finalized
    // another of them, or none: the first spend in their order (seen in
    // time, then the earliest date) that validates (_blindVerdict).
    //   winner   : that spend, or null when no spend seen in time validates.
    //              A late spend never wins here: a node that saw none of
    //              them in time leaves the choice to the nodes that did.
    //   needed   : this node's ledger disagrees with the winner: it stored
    //              the winner as rejected, or holds another spend final.
    //   undecided: a spend ranked before any winner could not be checked.
    // ids and standing (_readSpendStanding): the spenders, when the caller
    // has them.
    async settleOutput(output, {verdicts = new Map(), timing, ids, standing} = {}) {
        timing ??= {proxyTimeStart: Date.now(), proxyTimeLimit: config.CONSENSUS_VALIDATION_WAIT_TIME_MAX};
        if (!ids) {
            const byOutput = await this._lookupSpenders([output], null);
            ids = _.uniq((byOutput[outputKey(output)] || []).map(row => row.transaction_id));
        }
        const settlement = {winner: null, needed: false, undecided: false, spender_list: ids};
        // Before the spend rules, the signed date alone decides.
        if (!spendRulesActive()) {
            return settlement;
        }
        standing ??= await this._readSpendStanding(ids);
        const order = rankSpends(ids.map(id => {
            const {date, firstSeen} = standing.get(id);
            return {transactionID: id, time: date === null ? NaN : date * 1000, firstSeen, final: false};
        }));
        for (const {transactionID, rank} of order || []) {
            if (rank !== 1) {
                break;
            }
            const verdict = await this._blindVerdict(transactionID, verdicts, timing);
            if (verdict === 'unknown') {
                settlement.undecided = true;
                break;
            }
            if (verdict === 'valid') {
                settlement.winner = transactionID;
                settlement.needed = standing.get(transactionID).rejected ||
                                    ids.some(id => id !== transactionID && standing.get(id).final);
                break;
            }
        }
        return settlement;
    }

    // Settles an output (settleOutput) and, when this node's ledger disagrees
    // with the winner, sends the winner to a peer vote (redecideSpend). The
    // settlement, with outcome: what redecideSpend answered, when asked.
    async resolveOutput(output, {reason, ...options} = {}) {
        const settlement = await this.settleOutput(output, options);
        if (settlement.needed) {
            settlement.outcome = await this.redecideSpend(settlement.winner, {output, reason});
        }
        return settlement;
    }

    // Sends the spend the rules make an output's winner (settleOutput) to a
    // peer vote: it goes back to pending, and its round asks the peers even
    // when a final spend here disproves it (_redecisionCheck). On a valid
    // vote the final spends here it beats give way (_finalizeValid); on
    // another vote they stay. At most once a run per spend, and at most
    // LEDGER_AUDIT_RESOLVE_MAX under way at once. Answers started, tried
    // (already this run), busy, in_round (a round of it is under way: try
    // again later), disabled (LEDGER_AUDIT_RESOLVE off, or the spend rules
    // not active yet) or not_ready (the consensus has not started).
    async redecideSpend(transactionID, {output, reason} = {}) {
        if (!config.LEDGER_AUDIT_RESOLVE || !spendRulesActive()) {
            return 'disabled';
        }
        if (!this._consensusRoundState || !this._redecisions) {
            return 'not_ready';
        }
        if (this._redecisions.has(transactionID)) {
            return 'tried';
        }
        if (this._consensusRoundState[transactionID]) {
            return 'in_round';
        }
        if (this._redecisionsInFlight() >= config.LEDGER_AUDIT_RESOLVE_MAX) {
            return 'busy';
        }
        const entry = {
            transaction_id: transactionID,
            output        : output ? _.pick(output, ['output_transaction_id', 'output_position']) : null,
            reason        : reason ?? null,
            state         : 'pending',
            demoted       : [],
            started_at    : Date.now(),
            finished_at   : null
        };
        this._redecisions.set(transactionID, entry);
        console.log('[wallet-transaction-consensus-status] the spend rules winner goes to a peer vote', transactionID,
            JSON.stringify(_.pick(entry, ['output', 'reason'])));
        await this._reopen([transactionID], 'the spend rules winner goes to a peer vote');
        return 'started';
    }

    // Back to pending in every shard, with no retry wait, cached body or
    // verdict: the consensus decides them again.
    async _reopen(transactionIDs, cause) {
        for (const transactionID of transactionIDs) {
            this.removeFromRetryTransactions(transactionID);
            this.removeFromRejectedTransactions(transactionID);
            this._consensusRejections?.delete(transactionID);
            this.invalidateValidationResult(transactionID);
            this.deleteTransactionFromCache(transactionID);
            await database.applyShards(async shardID => {
                const repository = database.getRepository('transaction', shardID);
                await repository.resetTransaction(transactionID, cause);
                repository.clearTransactionObjectCache(transactionID);
                return [];
            });
        }
    }

    // A vote under way, for at most REDECISION_TIMEOUT.
    _isUnderRedecision(entry, now = Date.now()) {
        return entry?.state === 'pending' && now - entry.started_at < REDECISION_TIMEOUT;
    }

    _redecisionsInFlight(now = Date.now()) {
        let count = 0;
        for (const entry of this._redecisions.values()) {
            if (this._isUnderRedecision(entry, now)) {
                count++;
            }
        }
        return count;
    }

    // outcome: valid; rejected (the peers voted it a double spend or
    // invalid); lost_locally (proven invalid here with finality set aside);
    // refused (a final spend here that it does not beat).
    _settleRedecision(transactionID, outcome) {
        const entry = this._redecisions?.get(transactionID);
        if (entry?.state === 'pending') {
            entry.state       = outcome;
            entry.finished_at = Date.now();
            console.log('[wallet-transaction-consensus-status] peer vote on the spend rules winner', transactionID, outcome,
                JSON.stringify({demoted: entry.demoted}));
        }
    }

    // the spend rules winners sent to a peer vote this run, newest first
    getRedecisionList() {
        return [...(this._redecisions?.values() || [])].reverse().map(entry => ({...entry, demoted: [...entry.demoted]}));
    }

    // The wallet's free outputs that no stored spend still holds, for one
    // payment the wallet builds. A proxy compares every spender of an input
    // and ignores the local status flags, and it may hold final another spend
    // than this node does. Each spender is validated as a proxy would, once
    // per filter; when every one is disproved, or the one that validates is
    // stored here as rejected, the output is settled again with finality
    // here set aside (settleOutput), as a node that finalized another spend
    // ranks its spenders. One TRANSACTION_TIME_LIMIT_PROXY covers all of it.
    // An output stays out unless every spender is proven invalid in time
    // both ways and stored here as rejected, none of them at a peer vote, and
    // when a proxy rejected a payment of it this run
    // (wallet.isProxyHeldOutput): while its spends are being decided it is
    // not free. A failed lookup leaves every output out. When this node's
    // ledger disagrees with an output's winner, the winner goes to a peer
    // vote (redecideSpend).
    createFreeOutputFilter() {
        // finality counted: the proof each spender is invalid, or null
        const disproofs = new Map();
        // finality set aside (_blindVerdict)
        const blind = new Map();
        const standingCache = new Map();
        const proxyTimeLimit = config.TRANSACTION_TIME_LIMIT_PROXY;
        let proxyTimeStart;
        const timing = () => ({proxyTimeStart: proxyTimeStart ??= Date.now(), proxyTimeLimit});
        const disproof = async transactionID => {
            if (!disproofs.has(transactionID)) {
                const budget = timing();
                if (Date.now() - budget.proxyTimeStart >= proxyTimeLimit) {
                    return null;
                }
                try {
                    await this._validateTransaction(transactionID, undefined, budget);
                    disproofs.set(transactionID, null);
                }
                catch (error) {
                    // A future date is no proof: the spend becomes valid in time.
                    disproofs.set(transactionID, provesInvalidSpend(error) && error.message !== 'transaction_date_invalid' ? error : null);
                }
            }
            return disproofs.get(transactionID);
        };
        const standingOf = async ids => {
            const missing = ids.filter(id => !standingCache.has(id));
            if (missing.length) {
                for (const [id, known] of await this._readSpendStanding(missing)) {
                    standingCache.set(id, known);
                }
            }
            return new Map(ids.map(id => [id, standingCache.get(id)]));
        };
        // the spend that holds the output, or null
        const holderOf = async (input, ids) => {
            let holder = null;
            for (const id of ids) {
                if (!await disproof(id)) {
                    holder = id;
                    break;
                }
            }
            try {
                const standing = await standingOf(ids);
                // Only a holder stored as rejected, or none, can be a ledger
                // here that disagrees with the rules.
                if (holder && !standing.get(holder).rejected) {
                    return holder;
                }
                // A proof other than a double spend holds whatever the ranking.
                for (const id of ids) {
                    const proof = disproofs.get(id);
                    if (proof && proof.cause !== 'transaction_double_spend' && !blind.has(id)) {
                        blind.set(id, 'invalid');
                    }
                }
                const settlement = await this.settleOutput(input, {verdicts: blind, timing: timing(), ids, standing});
                if (settlement.needed) {
                    await this.redecideSpend(settlement.winner, {output: input, reason: 'wallet'});
                }
                return holder ?? settlement.winner ?? undecidedHere(ids, standing) ?? (settlement.undecided ? 'a spend not yet checked' : null);
            }
            catch (error) {
                console.log('[wallet-transaction-consensus] could not settle the spenders of a free output', outputKey(input), error);
                return holder ?? 'a spend not yet settled';
            }
        };
        // A spend this node has not decided against holds the output even
        // when it is proven invalid now: one final or pending here, or at a
        // peer vote. Its output is free once the node stores it as rejected.
        const undecidedHere = (ids, standing) => ids.find(id => {
            const known = standing.get(id);
            return known.final || !known.rejected || this._isUnderRedecision(this._redecisions?.get(id));
        }) ?? null;

        return async outputs => {
            if (!outputs.length) {
                return outputs;
            }
            const inputs = outputs.map(output => ({
                output_transaction_id: output.transaction_id,
                output_position      : output.output_position
            }));
            let byOutput;
            try {
                byOutput = await this._lookupSpenders(inputs, null);
            }
            catch (error) {
                // Not knowing who spends them, the node cannot say they are free.
                console.log(`[wallet-transaction-consensus] ${outputs.length} free outputs left out, their spenders could not be looked up`, error);
                return [];
            }
            const free = [];
            const held = [];
            for (const [index, input] of inputs.entries()) {
                const ids = _.uniq((byOutput[outputKey(input)] || []).map(row => row.transaction_id));
                const holder = wallet.isProxyHeldOutput(input) ? 'a proxy' : ids.length ? await holderOf(input, ids) : null;
                if (holder) {
                    held.push(`${outputKey(input)} by ${holder}`);
                }
                else {
                    free.push(outputs[index]);
                }
            }
            if (held.length) {
                const more = held.length > 10 ? `, and ${held.length - 10} more` : '';
                console.log(`[wallet-transaction-consensus] ${held.length} free outputs left out, a spend of each is not proven invalid:`,
                    held.slice(0, 10).join(', ') + more);
            }
            return free;
        };
    }

    async _lookupSpenders(inputs, excludeID, work) {
        // A shard with access to shard zero can probe both indexes in a
        // single read. Keep zero first, before any destination of pruning.
        try {
            const repositories = Object.keys(database.shards)
                .filter(id => id !== SHARD_ZERO_NAME)
                .map(id => database.getRepository('transaction', id));
            const paired = !!repositories[0]?.database?.shardZero;
            if (!paired) {
                repositories.unshift(database.getRepository('transaction', SHARD_ZERO_NAME));
            }
            else if (work) {
                work.counts.pairedLookups++;
            }
            const byOutput = {};
            for (const [index, repository] of repositories.entries()) {
                const rows = await repository.listCompetingTransactionInputs(excludeID, inputs, paired && index === 0);
                for (const row of rows) {
                    (byOutput[outputKey(row)] ??= []).push(row);
                }
            }
            return byOutput;
        }
        catch (error) {
            // A partial set of competitors cannot establish which spend won.
            throw {cause: 'peer_error', transaction_id_fail: excludeID};
        }
    }

    async _validateSpendInputs(pair, context, depth, contestedInput, unopposed) {
        const {transaction} = pair;
        const transactionID = transaction.transaction_id;
        let inputTotalAmount = 0;
        // Recreate empty probes in this job's own evidence. Still check all
        // addresses, amounts, conflicts, depth and dependencies in order.
        const reuseProbes = unopposed && pair.fundingProof?.canShare() && !stableFunding(pair);
        let byOutput = reuseProbes ? {} : undefined;
        let hasCompetitor = false;
        const sources = new Map();
        const sourceIDs = new Set(transaction.transaction_input_list.map(input => input.output_transaction_id));
        const spendReference = input => _.pick(input, ['output_transaction_id', 'output_position', 'output_shard_id']);
        // A spend's date must fall within TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN
        // of its source's date, which the input states. Hold the input to it.
        const bindDates = spendRulesActive() &&
                          walletUtils.getTransactionDateFromNormalizedObject(transaction).getTime() > OUTPUT_EXPIRY_START * 1000;
        for (const input of transaction.transaction_input_list) {
            this._checkValidationTime(context, depth);
            context.work.counts.inputs++;
            const sourceID = input.output_transaction_id;
            // Only the current signed input can share its fresh funding read
            // with a probe. Never attach candidates to a cached body or hint.
            const probe = !contestedInput && transaction.transaction_input_list.length === 1 && context.work.funding?.next === sourceID ?
                          {spenderID: transactionID, position: input.output_position} : undefined;
            const {transaction: source} = await this._readForValidation(sourceID, context, sourceIDs, depth, probe);
            sources.set(sourceID, input);
            const output = source.transaction_output_list.find(item => item.output_position === input.output_position);
            if (!output) {
                throw {cause: 'transaction_not_found', transaction_id_fail: sourceID};
            }
            if (output.address_base !== input.address_base || output.address_version !== input.address_version ||
                output.address_key_identifier !== input.address_key_identifier) {
                throw {cause: 'transaction_invalid', transaction_id_fail: transactionID, message: 'invalid input address'};
            }
            if (bindDates && Number(input.output_transaction_date) !==
                Math.floor(walletUtils.getTransactionDateFromNormalizedObject(source).getTime() / 1000)) {
                throw {cause: 'transaction_invalid', transaction_id_fail: transactionID, message: 'invalid input date'};
            }
            inputTotalAmount += output.amount;

            // The caller already compared earlier spends of this exact output.
            // Still verify its source below and check every sibling output.
            if (contestedInput && sourceID === contestedInput.output_transaction_id && input.output_position === contestedInput.output_position) {
                continue;
            }

            if (!byOutput) {
                this._checkValidationTime(context, depth);
                context.work.counts.lookups++;
                if (probe?.competingIDs) {
                    context.work.counts.pairedLookups++;
                    context.work.counts.combinedFundingLookups++;
                    byOutput = {[outputKey(input)]: probe.competingIDs.map(id => ({
                        transaction_id: id, output_transaction_id: sourceID, output_position: input.output_position
                    }))};
                }
                else {
                    byOutput = await context.work.measure('lookup', () => this._loadCompetingInputs(transaction, contestedInput, context.work));
                }
                if (context.evidence && !context.evidence.disputed &&
                    (probe?.competingIDs ? probe.competingIDs.length : Object.keys(byOutput).length)) {
                    this._markDisputed(context);
                }
            }
            const spenders = byOutput[outputKey(input)];
            // Record even an empty probe, including those folded into a funding read.
            context.evidence?.probes.push({input, transactionID, spenders});
            if (spenders?.length) {
                hasCompetitor = true;
                context.work.counts.contestedInputs++;
                const candidates = spenders.concat({...input, transaction_id: transactionID});
                const {response_type: type, data} = await this._getValidInputOnDoubleSpend(sourceID, transactionID, candidates, context, depth);
                if (type !== 'transaction_valid') {
                    throw {cause: type, transaction_id_fail: data.transaction_id};
                }
                if (data.transaction_id !== transactionID) {
                    const failure = {cause: 'transaction_double_spend', transaction_id_fail: transactionID, transaction_input_double_spend: spendReference(input)};
                    // A provisional ranking cannot disqualify even an
                    // intermediate competitor during local resolution.
                    if (context.local) {
                        failure.winner = data.transaction_id;
                        if (!(await this._readSpendStanding([failure.winner])).get(failure.winner)?.final) {
                            throw {cause: 'peer_error', transaction_id_fail: failure.winner};
                        }
                    }
                    throw failure;
                }
            }
        }

        this._checkValidationTime(context, depth);
        if (_.sumBy(transaction.transaction_output_list, 'amount') > inputTotalAmount) {
            throw {cause: 'transaction_invalid_amount', transaction_id_fail: transactionID};
        }
        // The payload and every local input check are complete. A deadline
        // deeper in the chain can preserve this work. Only the caller marks
        // the spend validated, after every source has independently passed.
        if (unopposed && !hasCompetitor && !context.contested.has(transactionID)) {
            context.evidence?.steps.add(transactionID);
        }
        for (const [sourceID, input] of sources) {
            try {
                // A single unopposed link cannot change its parent's proof.
                // This keeps long chains linear. A sibling or a competitor
                // requires the normal independent walk over all inputs.
                if (depth === 0 && !hasCompetitor && transaction.transaction_input_list.length === 1 &&
                    context.local?.parentID === sourceID && recordsDecision(context.transactions.get(sourceID).stored,
                        {outcome: rejectionOutcome(context.local.failure)})) {
                    throw context.local.failure;
                }
                await this._validateSpend(sourceID, context, depth + 1);
            }
            catch (error) {
                if (error?.cause === 'transaction_double_spend' && !error.transaction_input_double_spend) {
                    throw {...error, transaction_input_double_spend: spendReference(input)};
                }
                throw error;
            }
        }

        // A later input may have disproved an earlier source. Record only
        // actual funding dependencies, never the competing alternatives.
        for (const sourceID of sources.keys()) {
            if (context.rejected.has(sourceID)) {
                context.branchDependencies++;
                throw context.rejected.get(sourceID);
            }
            if (!context.dependents.has(sourceID)) {
                context.dependents.set(sourceID, new Set());
            }
            context.dependents.get(sourceID).add(transactionID);
        }
    }

    // A decline is final for that attempt. Keep just a short-lived return
    // address, never a transaction, reserved slot or queued validation.
    _watchCapacity(ws, requestID) {
        const limit = config.NODE_CONNECTION_INBOUND_MAX + config.NODE_CONNECTION_OUTBOUND_MAX;
        if (!this._capacityWaiters.has(ws.nodeID) && this._capacityWaiters.size >= limit) {
            return false;
        }
        this._capacityWaiters.set(ws.nodeID, {
            requestID, connectionID: ws.connectionID, expiresAt: Date.now() + MAX_VALIDATOR_RETRY_WAIT
        });
        return true;
    }

    _releaseValidationSlot(nodeID) {
        const {job} = this._transactionValidationState[nodeID];
        delete this._transactionValidationState[nodeID];
        job.nodes.delete(nodeID);
        if (!job.nodes.size && !job.background) {
            this._releaseValidationJob(job);
        }
    }

    _releaseValidationJob(job) {
        if (this._validationJobs.get(job.id) !== job) {
            return;
        }
        clearTimeout(job.timer);
        this._validationJobs.delete(job.id);
        // Wake at most one waiting requester per released slot. Broadcasting
        // a vacancy would send every waiting peer back at the same time.
        for (const [id, waiter] of this._capacityWaiters) {
            this._capacityWaiters.delete(id);
            if (waiter.expiresAt <= Date.now() || this._transactionValidationState[id]) {
                continue;
            }
            const ws = network.getWebSocketByID(waiter.connectionID);
            if (ws?.nodeConnectionReady && ws.nodeID === id) {
                peer.transactionValidationAvailable(waiter.requestID, ws);
                break;
            }
        }
    }

    removeValidationRequester({nodeID, connectionID}) {
        const slot = this._transactionValidationState[nodeID];
        if (slot && slot.connectionID === connectionID) {
            if (slot.job.nodes.size === 1) {
                this._tryBackgroundValidation(slot.job);
            }
            this._releaseValidationSlot(nodeID);
        }
        if (this._capacityWaiters.get(nodeID)?.connectionID === connectionID) {
            this._capacityWaiters.delete(nodeID);
        }
    }

    _timeoutValidation(nodeID, slot, preserveSteps = true) {
        // The validation loop and the watchdog can observe the same deadline.
        // Only the owner of the current slot can send its final response.
        if (this._transactionValidationState[nodeID] !== slot) {
            return;
        }
        const {job} = slot;
        const timing = job.work.snapshot();
        this._tryBackgroundValidation(job);
        timing.background = !!job.background;
        timing.releasedForCapacity = !!job.disputed && !job.background && job.nodes.size === 1;
        // Other live requesters still own this walk. Only the final timeout
        // saves progress, including when a watchdog interrupts a pending read.
        timing.fundingSaved = preserveSteps && !job.background && job.nodes.size === 1 && !job.cached ?
                              this._fundingProofs.save(job, {timedOut: true}) : 0;
        this._releaseValidationSlot(nodeID);
        console.log('[wallet-transaction-consensus-status] validator timeout', slot.transaction_id, 'for', nodeID,
            JSON.stringify(timing));
        const ws = network.getWebSocketByID(slot.connectionID);
        if (ws?.nodeID === nodeID) {
            peer.transactionValidationResponse({
                ..._.pick(slot, ['transaction_id', 'request_id']),
                type : 'validation_response',
                valid: false,
                cause: 'consensus_timeout'
            }, ws, true);
        }
    }

    // A quiet interval lets a joining peer skip the evidence check entirely.
    _captureValidationRevisions() {
        const proxies = this._proxyRevision;
        const revision = id => database.getRepository('transaction', id)?.database?.writeRevision;
        const shards = Object.keys(database.shards).map(id => [id, revision(id)]);
        return () => shards.length > 0 && proxies === this._proxyRevision && shards.length === Object.keys(database.shards).length &&
            shards.every(([id, token]) => token != null && revision(id) === token);
    }

    async _validationEvidenceMatches(job) {
        return this._checkValidationEvidence(job, this._validationResults.comparison(job.evidence));
    }

    _discardValidationResult(id, entry, work) {
        this._validationResults.delete(id);
        if (entry.group.diskKey) {
            this._proofStore?.delete(entry.group.diskKey);
            work.counts.diskProofInvalidations++;
        }
    }

    // Revision tokens are process-local. A disk result can only become a
    // live verdict after a full comparison inside an admitted, shared job.
    async _restoreRejection(job, id, canShare = this._captureValidationRevisions()) {
        const store = this._proofStore;
        const {work} = job;
        const generation = store.generation;
        const policy = validationPolicy();
        const current = () => this._validationJobs.get(job.id) === job && store === this._proofStore &&
            generation === store.generation && canShare() && policy === validationPolicy();
        if (!ntp.initialized || !canShare() || (job.policy && job.policy !== policy)) {
            return;
        }
        this._retainDisputedJob(job);
        work.counts.diskProofReads++;
        const row = await work.measure('diskProof', () => store.get(id)).catch(() => undefined);
        if (!row || !current()) {
            job.skipDiskProofs = true;
            return;
        }
        let proof;
        try {
            proof = diskCandidate(id, row);
        }
        catch {
            // A previous runtime may have used an incompatible encoding.
        }
        // The outcome of our own round outlives its evidence. A fresh walk
        // after a mismatch can still confirm it against the stored flags.
        for (const [key, decision] of proof?.group.consensus || []) {
            if (!this._consensusRejections.has(key)) {
                this._rememberConsensusRejection(key, decision);
            }
        }
        if (proof && !proof.clockMatches()) {
            job.skipDiskProofs = true;
            return;
        }
        if (proof) {
            if (id === job.id) {
                work.counts.rechecks++;
            }
            else {
                work.counts.fundingRechecks += proof.evidence.transactions.size;
            }
            const matches = await work.measure('recheck', () => this._checkValidationEvidence(job, proof.evidence))
                                      .catch(() => undefined);
            if (!current() || !proof.clockMatches() || matches === undefined) {
                job.skipDiskProofs = true;
                return;
            }
            if (matches) {
                return this._validationResults.promote(id, proof, policy, canShare);
            }
        }
        work.counts.diskProofInvalidations++;
        store.delete(row.key);
    }

    // A whole-payment decision needs an exact match. For independent
    // funding steps, collect mismatches by the transaction that used them.
    async _checkValidationEvidence(job, evidence, changed) {
        const {transactions, missing, probes, unavailable} = evidence;
        if (unavailable) {
            return false;
        }
        // Check only demanded records. A prefetched sibling or funding hint
        // that the walk never reached cannot affect this result.
        const ids = [];
        for (const id of [...transactions.keys(), ...missing]) {
            const proxy = this._transactionObjectCache[id];
            const fromProxy = transactions.get(id)?.stored === null;
            if (proxy || fromProxy) {
                if (!fromProxy || proxy?.transaction_id !== id || !walletUtils.isValidTransactionHash(proxy)) {
                    if (!changed) {
                        return false;
                    }
                    changed.add(id);
                }
            }
            else {
                ids.push(id);
            }
        }
        for (const batch of _.chunk(ids, config.TRANSACTION_INPUT_MAX)) {
            if (!this._canContinueValidation(job)) {
                return false;
            }
            const current = await wallet.readVerifiedTransactions(batch, job.work.shared.bodies);
            for (const id of batch) {
                const after = current.get(id);
                const matches = missing.has(id) ? after?.error?.cause === 'transaction_not_found' :
                                sameValidationRecord(transactions.get(id), after);
                if (after?.unreliable || !matches) {
                    if (!changed) {
                        return false;
                    }
                    changed.add(id);
                }
                else if (evidence.sources && !addFundingSources(evidence.sources, after.transaction)) {
                    // Like a fresh proof, a large restored proof can answer
                    // its own request without an overlap index. It cannot
                    // be used to skip a funding branch. Keep checking every
                    // remaining record and spender set before promotion.
                    evidence.sources = undefined;
                }
            }
        }

        // Batch across payments and ancestors. Each original lookup omitted
        // a different spender, so fetch all candidates and exclude it here.
        for (const batch of _.chunk(probes, config.TRANSACTION_INPUT_MAX)) {
            if (!this._canContinueValidation(job)) {
                return false;
            }
            const current = await this._lookupSpenders(batch.map(probe => probe.input), null);
            for (const {input, transactionID, spenders} of batch) {
                const before = new Set(spenders?.map(row => row.transaction_id));
                const after = new Set(current[outputKey(input)]?.map(row => row.transaction_id));
                after.delete(transactionID);
                if (before.size !== after.size || [...before].some(id => !after.has(id))) {
                    if (!changed) {
                        return false;
                    }
                    changed.add(transactionID);
                }
            }
        }
        return true;
    }

    async _validateTransactionInConsensusRound(job) {
        if (!job.cached && this._proofStore?.has(job.id)) {
            const entry = await this._restoreRejection(job, job.id);
            if (entry && entry.group.canShare() && this._validationResults.get(job.id) === entry) {
                job.cached = entry;
                job.canShare = entry.group.canShare;
                job.resultCache = 'rechecked';
                job.work.counts.diskProofHits++;
            }
        }
        while (this._validationJobs.get(job.id) === job) {
            let error;
            if (job.cached) {
                // One normal slot covers the comparison and any fresh walk
                // it calls for, even if more peers join during the reads.
                if (!job.canShare) {
                    job.evidence = this._validationResults.restore(job.cached);
                    job.recheck = true;
                }
                if (!job.cached.result.valid) {
                    error = _.cloneDeep(job.cached.result);
                }
            }
            else {
                try {
                    await this._validateTransaction(job.id, job.nodes.values().next().value, {validationJob: job});
                }
                catch (err) {
                    error = err?.cause && !(err instanceof Error) ? err : {cause: 'peer_error', transaction_id_fail: job.id};
                }
            }
            if (this._validationJobs.get(job.id) !== job) {
                return;
            }
            // Wait for pending reads before comparing. A peer arriving after
            // a further write during this check needs another comparison.
            const shortcuts = job.evidence?.funding?.size;
            if (shortcuts && !job.cached && !job.evidence.startRevision()) {
                job.recheck = true;
            }
            let unchanged = !job.evidence?.retryFunding;
            while (job.recheck && unchanged && this._canContinueValidation(job)) {
                job.recheck = false;
                // A late join can request another full pass after a write.
                // If everyone left, defer that comparison to the next use.
                // Restores and funding shortcuts always require their checks.
                if (!job.nodes.size && !job.cached && !shortcuts) {
                    job.canShare = () => false;
                    job.work.counts.deferredRechecks = (job.work.counts.deferredRechecks || 0) + 1;
                    break;
                }
                job.canShare = this._captureValidationRevisions();
                // A restored group can contain several linked snapshots even
                // when it has no live funding references. Check the revision
                // on later RAM comparisons too, including a single requester.
                const requireQuiet = job.cached && (job.cached.group.diskKey !== undefined || job.canShare());
                job.work.counts.rechecks++;
                unchanged = await job.work.measure('recheck', () => this._validationEvidenceMatches(job)).catch(() => false);
                if (this._validationJobs.get(job.id) !== job) {
                    return;
                }
                if (requireQuiet && !job.canShare()) {
                    job.skipDiskProofs = true;
                    unchanged = false;
                }
            }
            // Checking the deadline can itself release the last requester.
            if (this._validationJobs.get(job.id) !== job) {
                return;
            }
            // Expiration, an explicit eviction or a rule change during the
            // asynchronous comparison must also discard the old decision.
            if (job.cached && this._validationResults.get(job.id) !== job.cached) {
                unchanged = false;
            }
            if (job.evidence?.oldestProof !== undefined && job.policy !== validationPolicy()) {
                unchanged = false;
            }
            if (shortcuts) {
                // A write during the comparison, a late branch overlap, or
                // an expired proof needs one ordinary walk before replying.
                const policy = validationPolicy();
                if (!unchanged || !job.canShare() || [...job.evidence.funding].some(proof => !this._validationResults.current(proof, policy))) {
                    job.skipFundingResults = true;
                    unchanged = false;
                }
            }
            if (!unchanged && this._canContinueValidation(job)) {
                job.recheck = false;
                if (job.cached) {
                    if (this._validationResults.get(job.id) === job.cached) {
                        if (job.canShare?.()) {
                            this._discardValidationResult(job.id, job.cached, job.work);
                        }
                        else {
                            this._validationResults.delete(job.id);
                        }
                    }
                    job.cached = null;
                    job.resultCache = 'invalidated';
                }
                else {
                    job.restarts++;
                }
                job.canShare = null;
                job.work.funding = undefined;
                continue;
            }
            if (this._validationJobs.get(job.id) !== job) {
                return;
            }
            try {
                this._finishValidation(job, error);
            }
            finally {
                if (job.disputed) {
                    this._releaseValidationJob(job);
                }
            }
            return;
        }
    }

    _finishValidation(job, error) {
        const recipients = [];
        const now = Date.now();
        for (const nodeID of job.nodes) {
            const slot = this._transactionValidationState[nodeID];
            // The final read may have finished between watchdog ticks.
            if (error?.cause === 'consensus_timeout' || now - slot.timestamp >= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX) {
                this._timeoutValidation(nodeID, slot, !recipients.length);
                continue;
            }
            this._releaseValidationSlot(nodeID);
            const ws = network.getWebSocketByID(slot.connectionID);
            if (ws?.nodeID === nodeID && ws.nodeConnectionReady !== false) {
                recipients.push(ws);
            }
        }
        if (!recipients.length && !job.background) {
            return;
        }
        // Ordinary votes are transaction-scoped. Only the acknowledgments and
        // timeouts carry a peer's attempt ID. An abstention needs valid=false.
        const result = {...error, transaction_id: job.id, valid: !error, type: 'validation_response'};
        // Reply before packing a potentially large proof into the cache.
        for (const ws of recipients) {
            try {
                peer.transactionValidationResponse(result, ws, true);
            }
            catch (err) {
                console.log('[wallet-transaction-consensus-oracle] failed to reply to', ws.nodeID, err);
            }
        }
        let cachedVerdicts = 0;
        const cacheStats = {};
        if (job.cached) {
            // Advance only the revision baseline. Keep the original expiry.
            this._validationResults.verified(job.cached.group, job.canShare, this._proofStore);
        }
        else if (!error || provesInvalidSpend(error)) {
            const start = Date.now();
            cacheStats.fundingSaved = this._fundingProofs.save(job);
            cachedVerdicts = this._validationResults.save(job, result, this._proofStore,
                (key, pair) => this._consensusConfirmation(key, pair), cacheStats) || 0;
            cacheStats.cacheSaveMs = Date.now() - start;
        }
        else if (recipients.length && error.cause === 'transaction_not_found') {
            // A missing ancestor may arrive before the short retry interval.
            cache.setCacheItem('validation', job.id, {...result}, 2000, job.canShare);
            if (config.MODE_NODE_SYNC_FULL) {
                peer.transactionSyncByWebSocket(error.transaction_id_fail, recipients[0]).catch(() => {});
                wallet.requestTransactionFromNetwork(error.transaction_id_fail, {priority: 1, dispatch_request: true});
            }
        }
        const consensus = provesInvalidSpend(error) && !!this._validationResults.get(job.id)?.group.consensus?.has(job.id);
        console.log('[wallet-transaction-consensus-status] validation timing', job.id,
            JSON.stringify({outcome: error?.cause || 'valid', resultCache: job.resultCache, ...(consensus && {consensus}),
                cachedVerdicts, ...cacheStats, background: !!job.background, requesters: job.requesters, restarts: job.restarts, ...job.work.snapshot()}));
    }

    _isConsensusPeerAllowed(ws) {
        const whitelist = config.CONSENSUS_WHITELIST;
        return Array.isArray(whitelist) && (whitelist.length === 0 || (ws.nodeConnectionReady && whitelist.includes(ws.nodeID)));
    }

    // Share declines across payments. Keep temporary unavailability separate
    // from peers discarded for the rest of a transaction after an abstention.
    _backOffValidator(nodeID, reason, notice) {
        const now = Date.now();
        const previous = this._validatorBackoff.get(nodeID);
        if (previous?.retryAt > now) {
            return previous.retryAt - now;
        }

        // A full validator can free a slot at any time. A vacancy notice
        // can shorten this wait, and repeated capacity declines never extend it.
        if (reason === 'capacity') {
            this._validatorBackoff.set(nodeID, {reason, notice, retryAt: now + VALIDATOR_CAPACITY_RETRY_WAIT});
            return VALIDATOR_CAPACITY_RETRY_WAIT;
        }
        // Equal jitter spreads retries over the upper half of a doubling window.
        // A version mismatch is unlikely to change before the next handshake.
        const nextDelay = previous?.delay ? previous.delay * 2 : config.CONSENSUS_VALIDATION_RETRY_WAIT_TIME;
        const delay = Math.min(nextDelay, MAX_VALIDATOR_RETRY_WAIT);
        const versionMismatch = reason === 'missing_version' || reason === 'incompatible_version';
        const wait = versionMismatch ? MAX_VALIDATOR_RETRY_WAIT : Math.ceil(delay * (1 + Math.random()) / 2);
        this._validatorBackoff.set(nodeID, {delay, reason, notice, retryAt: now + wait});
        return wait;
    }

    _hasCapacityHint(ws, backoff, now) {
        const notice = backoff?.notice;
        if (!notice?.expiresAt || notice.connectionID !== ws.connectionID ||
            now < notice.earliestRetryAt || now >= notice.expiresAt) {
            return false;
        }
        const round = this._consensusRoundState[notice.transactionID];
        return round?.active && round.roundStats === notice.stats;
    }

    processTransactionValidationAvailable(data, ws) {
        const backoff = this._validatorBackoff?.get(ws?.nodeID);
        const notice = backoff?.notice;
        const now = Date.now();
        if (!notice || notice.expiresAt || !ws?.nodeConnectionReady || notice.connectionID !== ws.connectionID ||
            notice.requestID !== data?.request_id || backoff.retryAt <= now) {
            return;
        }
        const round = this._consensusRoundState[notice.transactionID];
        if (!round?.active || round.roundStats !== notice.stats) {
            return;
        }

        // A hint earns one early request on this connection, never a vote.
        // Keep the original cooldown if the offer goes unused or goes stale.
        notice.expiresAt = Math.max(now, notice.earliestRetryAt) + VALIDATOR_POLL_INTERVAL;
        notice.stats.capacityNotifications++;
        const wake = () => {
            const priority = this._priorityRound(Date.now());
            const waiting = !round.yieldTo && this._isNeedNodesInConsensusRound(round);
            // Give an uncovered vote on an independent payment first use
            // of a vacancy before spending it on a blocked walk or a spare.
            // Normal close-round priority and its return turn come first.
            if (!priority && this._shareVacancy(ws, round)) {
                return;
            }
            if (waiting) {
                round.requestPeerValidation();
            }
            else {
                priority?.requestPeerValidation(true);
            }
        };
        if (notice.earliestRetryAt > now) {
            setTimeout(() => {
                if (this._validatorBackoff.get(ws.nodeID) === backoff && this._hasCapacityHint(ws, backoff, Date.now())) {
                    wake();
                }
            }, notice.earliestRetryAt - now);
        }
        else {
            wake();
        }
    }

    _shareVacancy(ws, watcher) {
        const covered = round => Object.keys(round.consensus_round_response[round.consensus_round_count]).length >= config.CONSENSUS_ROUND_NODE_COUNT;
        const spare = watcher.yieldTo || covered(watcher);
        if (!spare && !watcher.fundingBlocked) {
            return false;
        }
        const now = Date.now();
        for (const [id, round] of Object.entries(this._consensusRoundState)) {
            const started = this._validationWatchDogState[id]?.timestamp;
            if (round === watcher || !round.active || round.yieldTo || !round.requestPeerValidation || covered(round) ||
                (started !== undefined && now - started >= config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX) ||
                (!spare && (!round.selectedForSettledInputs || round.fundingBlocked))) {
                continue;
            }
            if (round.requestPeerValidation(true, ws)) {
                return true;
            }
        }
        return false;
    }

    _selectNodesForConsensusRound(numberOfNodes = config.CONSENSUS_ROUND_NODE_COUNT, excludeNodeSet = new Set(), transaction = null, poll = null) {
        // escrow transactions are validated only by nodes that know the
        // escrow rules
        const minSupportedNodeVersion = new NodeVersion(1, 22, 1);
        const now = Date.now();
        const available = [];
        const ready = [];
        const retry = [];
        for (const ws of network.registeredClients) {
            const backoff = this._validatorBackoff?.get(ws.nodeID);
            const offered = this._hasCapacityHint(ws, backoff, now);
            if (poll?.vacancy && (ws !== poll.vacancy || !offered)) {
                continue;
            }
            if (!offered && backoff?.retryAt > now) {
                // Wake the round at the earliest capacity retry instead of
                // waiting another full poll interval or starting a timer per peer.
                if (poll && backoff.reason === 'capacity' && !excludeNodeSet.has(ws.nodeID)) {
                    poll.delay = Math.min(poll.delay, backoff.retryAt - now);
                }
                continue;
            }
            const nodeVersion = NodeVersion.fromString(ws.features?.version);
            if (ws.nodeConnectionReady && this._isConsensusPeerAllowed(ws) && !excludeNodeSet.has(ws.nodeID) &&
                nodeVersion && nodeVersion.compareTo(minSupportedNodeVersion) >= 0 &&
                (!transaction || escrow.isNodeVersionAccepted(ws, transaction.transaction_input_list, transaction.transaction_output_list))) {
                const group = offered ? available : backoff?.reason === 'capacity' ? retry : ready;
                group.push(ws);
            }
        }
        // Randomize within each tier. An eligible vacancy comes before blind
        // probes and recently saturated peers remain a last resort.
        const selected = _.sampleSize(available, numberOfNodes);
        selected.push(..._.sampleSize(ready, numberOfNodes - selected.length));
        return selected.concat(_.sampleSize(retry, numberOfNodes - selected.length));
    }

    // Keep diagnostic counts separate from votes. Requests may be retried and
    // a peer can reply without casting a vote, so these are event counts.
    _getRoundStats(consensusData) {
        return consensusData.roundStats ??= {
            requests: 0, accepted: 0, declined: 0, ackTimeouts: 0, requestErrors: 0,
            declineReasons: {busy: 0, capacity: 0, missing_version: 0, incompatible_version: 0, unknown: 0},
            peerErrors: 0, validatorTimeouts: 0, depthLimit: 0, otherAbstentions: 0,
            missingTransaction: 0, discardedMissingInputs: 0,
            emptyPeerSelections: 0, expiredPending: 0, capacityWatches: 0, capacityNotifications: 0
        };
    }

    _roundStatus(consensusData) {
        const round = consensusData.consensus_round_count;
        const replies = Object.values(consensusData.consensus_round_response[round]);
        const votes = replies.filter(entry => entry.response).length;
        return {
            round, votes, required: config.CONSENSUS_ROUND_NODE_COUNT,
            pending: replies.length - votes,
            registeredPeers: network.registeredClients.length,
            ...this._getRoundStats(consensusData)
        };
    }

    _logConsensusTimeout(transactionID, consensusData, reason) {
        console.log('[wallet-transaction-consensus-status] consensus timeout', transactionID, JSON.stringify({
            reason, ...this._roundStatus(consensusData)
        }));
    }

    _logRoundProgress(transactionID, consensusData, now) {
        // Request traffic moves timestamp. It must not reset either the
        // progress clock or the round deadline.
        const {roundStartedAt, lastProgressAt = roundStartedAt} = consensusData;
        if (!consensusData.active || roundStartedAt === undefined || now - lastProgressAt < ROUND_PROGRESS_INTERVAL) {
            return;
        }
        consensusData.lastProgressAt = now;
        const status = this._roundStatus(consensusData);
        const replies = Object.values(consensusData.consensus_round_response[status.round]);
        const validating = replies.filter(entry => !entry.response && entry.acceptedAt !== undefined).length;
        console.log('[wallet-transaction-consensus-status] consensus progress', transactionID, JSON.stringify({
            ...status, elapsedMs: now - roundStartedAt, validating, awaitingAck: status.pending - validating,
            activeSlots: this.getActiveConsensusRoundCount(), slotLimit: config.CONSENSUS_VALIDATION_PARALLEL_PROCESS_MAX,
            yielding: !!consensusData.yieldTo
        }));
    }

    _excludedValidators(consensusData) {
        const excluded = new Set(consensusData.consensus_round_node_discard);
        for (const replies of consensusData.consensus_round_response) {
            for (const id of Object.keys(replies)) {
                excluded.add(id);
            }
        }
        // A remote validator admits one request per requesting node. Reserve
        // it from dispatch through its final response, across our payments.
        for (const other of Object.values(this._consensusRoundState)) {
            if (other !== consensusData && other.active) {
                const replies = other.consensus_round_response[other.consensus_round_count];
                for (const [id, entry] of Object.entries(replies)) {
                    if (!entry.response) {
                        excluded.add(id);
                    }
                }
            }
        }
        return excluded;
    }

    _isNeedNodesInConsensusRound(consensusData) {
        // Each entry is either a vote or an outstanding request, including requests awaiting admission.
        const replies = consensusData.consensus_round_response[consensusData.consensus_round_count];
        return Object.keys(replies).length < config.CONSENSUS_ROUND_NODE_COUNT + VALIDATOR_RESERVE;
    }

    _priorityRound(now) {
        let best;
        let bestGap;
        for (const [id, round] of Object.entries(this._consensusRoundState)) {
            const started = this._validationWatchDogState[id]?.timestamp;
            if (!round.active || round.yieldTo || !round.requestPeerValidation ||
                (started !== undefined && now - started >= config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX)) {
                continue;
            }
            // Return the next eligible turn even if a decline wakes the
            // preferred payment before the other payment's polling timer.
            if (round.deferredForPriority && this._isNeedNodesInConsensusRound(round)) {
                return round;
            }
            // An outstanding request already covers a missing vote. Reserves
            // use normal scheduling even when only one vote is still missing.
            const replies = Object.values(round.consensus_round_response[round.consensus_round_count]);
            if (replies.length >= config.CONSENSUS_ROUND_NODE_COUNT) {
                continue;
            }
            const votes = replies.filter(entry => entry.response).length;
            const gap = config.CONSENSUS_ROUND_NODE_COUNT - votes;
            if (!votes || gap > PRIORITY_VOTE_GAP) {
                continue;
            }
            if (!best || gap < bestGap || (gap === bestGap && round.roundStartedAt < best.roundStartedAt)) {
                best = round;
                bestGap = gap;
            }
        }
        return best;
    }

    _expirePendingRequests(consensusData, now) {
        const replies = consensusData.consensus_round_response[consensusData.consensus_round_count];
        let expired = 0;
        for (const [nodeID, entry] of Object.entries(replies)) {
            if (entry.response) {
                continue;
            }
            // Give an admitted validator its full processing budget, independent of other peers' activity.
            const deadline = entry.acceptedAt === undefined
                             ? entry.timestamp + VALIDATOR_REQUEST_WAIT
                             : entry.acceptedAt + config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
            if (now >= deadline) {
                delete replies[nodeID];
                if (entry.acceptedAt !== undefined) {
                    consensusData.validatorExpired = true;
                }
                this._backOffValidator(nodeID);
                expired++;
            }
        }
        if (expired) {
            this._getRoundStats(consensusData).expiredPending += expired;
        }
        return expired;
    }

    // A valid write updates its input transactions too. Selection's mutex
    // is already released by this point. Order final writes so a child's
    // outstanding vote cannot undo a local rejection of its parent.
    _commitVerdict(operation) {
        const result = (this._committing || Promise.resolve()).then(operation);
        this._committing = result.catch(() => {});
        return result;
    }

    _commitPeerVerdict(transactionID, round, operation) {
        return this._commitVerdict(() => {
            if (this._consensusRoundState[transactionID] === round && !round.locallyRejected) {
                return operation();
            }
        }).finally(() => {
            if (this._consensusRoundState[transactionID] === round) {
                round.resolve?.();
            }
        });
    }

    // No peer slot, proxy bodies or cached votes. A negative result must
    // come from the signed history we can verify on this node right now.
    async _localSpendFailure(pair, parent, payloadVerified = false, round = null) {
        if (pair.unreliable) {
            throw {cause: 'peer_error', transaction_id_fail: pair.transaction.transaction_id};
        }
        const {transaction, stored} = pair;
        const id = transaction.transaction_id;
        const context = this._createValidationContext(null, {
            proxyTimeStart: Date.now(), proxyTimeLimit: config.CONSENSUS_VALIDATION_WAIT_TIME_MAX
        });
        context.local = parent || {};
        this._rememberForValidation(pair, context);
        if (payloadVerified) {
            context.verifiedPayloads.add(id);
        }
        try {
            await this._validateSpend(id, context, 0);
        }
        catch (failure) {
            if (!provesInvalidSpend(failure)) {
                if (round?.active && this._consensusRoundState[id] === round &&
                    (context.missingFunding || failure?.cause === 'transaction_validation_max_depth')) {
                    round.fundingBlocked = true;
                    if (round.is_wallet_transaction || config.MODE_NODE_SYNC_FULL) {
                        this._recoverFunding(id, context.missingFunding, failure.transaction_id_fail);
                    }
                }
                throw failure;
            }
            // The ordinary walk stops at the first failure. If a previously
            // rejected payment has two bad sources, check the other branch
            // before changing its label. Flags alone never prove a cause.
            const previous = rejectionOutcome(failure) === 'invalid' ? 'double_spend' : 'invalid';
            if (recordsDecision(stored, {outcome: previous})) {
                for (const input of transaction.transaction_input_list) {
                    try {
                        await this._validateSpend(input.output_transaction_id, context, 1);
                    }
                    catch (other) {
                        if (provesInvalidSpend(other) && rejectionOutcome(other) === previous) {
                            failure = other;
                            break;
                        }
                    }
                }
            }
            // A parent's proof predates the child's walk. Its winner
            // must still be final when we follow the link.
            if (failure.cause === 'transaction_double_spend') {
                if (!failure.winner || (failure === parent?.failure &&
                    !(await this._readSpendStanding([failure.winner])).get(failure.winner)?.final)) {
                    return;
                }
            }
            this._checkValidationTime(context, 0);
            if (!context.work.uncacheable && failure.message !== 'transaction_date_invalid') {
                return failure;
            }
        }
    }

    // Sync is advisory. Never reuse a probe's result, evidence or depth
    // budget in a vote. Only the normal sync queue can store a missing body.
    _recoverFunding(paymentID, missing, boundary) {
        const sync = this._fundingSync;
        if (!sync) {
            return;
        }
        const now = Date.now();
        for (const [id, until] of sync.retryAt) {
            if (until <= now) {
                sync.retryAt.delete(id);
            }
        }
        const enqueue = id => {
            if (id && sync === this._fundingSync && !sync.retryAt.has(id)) {
                sync.retryAt.set(id, Date.now() + FUNDING_SYNC_RETRY_MS);
                walletSync.add(id, {priority: 1});
                console.log('[wallet-transaction-consensus-status] funding sync requested', id, 'for', paymentID);
            }
        };
        if (missing) {
            enqueue(missing);
        }
        else if (boundary && !sync.running && !sync.retryAt.has(boundary)) {
            // Keep the original root so that a losing competitor does not
            // end the search before we reach its sibling's funding.
            sync.retryAt.set(boundary, now + FUNDING_SYNC_RETRY_MS);
            sync.running = this._findMissingFunding(sync, paymentID).then(enqueue)
                .catch(error => console.error('[wallet-transaction-consensus] funding lookup failed', paymentID, error))
                .finally(() => sync.running = null);
        }
    }

    async _findMissingFunding(sync, paymentID) {
        const context = this._createValidationContext(null, {
            proxyTimeStart: Date.now(), proxyTimeLimit: config.CONSENSUS_VALIDATION_WAIT_TIME_MAX
        });
        context.local = {};
        context.fundingSync = sync;
        try {
            await this._validateSpend(paymentID, context, 0);
        }
        catch (error) {
            if (error instanceof Error) {
                throw error;
            }
            return context.missingFunding;
        }
    }

    // For a spend rules winner under a peer vote (redecideSpend): true when
    // it validates with finality here set aside, or when that cannot be told
    // now; then no local proof stops its round. Proven invalid even so, the
    // vote is over (lost_locally) and the usual local check runs.
    async _redecisionCheck(transactionID, pair) {
        if (!this._isUnderRedecision(this._redecisions?.get(transactionID))) {
            return false;
        }
        const context = this._createValidationContext(null, {
            proxyTimeStart: Date.now(), proxyTimeLimit: config.CONSENSUS_VALIDATION_WAIT_TIME_MAX, finalityBlind: true
        });
        this._rememberForValidation(pair, context);
        context.verifiedPayloads.add(transactionID);
        try {
            await this._validateSpend(transactionID, context, 0);
        }
        catch (error) {
            if (provesInvalidSpend(error) && error.message !== 'transaction_date_invalid') {
                this._settleRedecision(transactionID, 'lost_locally');
                return false;
            }
        }
        return true;
    }

    _clearLocalRetries() {
        clearTimeout(this._localRetryTimer);
        this._localRetryTimer = null;
        this._localRetries = new Map();
    }

    // A failed copy can leave the other copies stable. Such a payment
    // isn't guaranteed to come back through pending selection.
    _retryLocalRejection(id, incompleteWrite) {
        const retries = this._localRetries ??= new Map();
        retries.set(id, incompleteWrite || retries.get(id) || false);
        if (this._localRetryTimer) {
            return;
        }
        this._localRetryTimer = setTimeout(() => {
            this._localRetryTimer = null;
            this._commitVerdict(async () => {
                for (const key of [...retries.keys()]) {
                    if (this._localRetries !== retries) {
                        return;
                    }
                    if (retries.has(key)) {
                        const incompleteWrite = retries.get(key);
                        retries.delete(key);
                        await this._propagateLocalRejection(key, {incompleteWrite});
                    }
                }
            }).catch(error => console.error('[wallet-transaction-consensus] local retry failed', id, error));
        }, 60000);
        this._localRetryTimer?.unref?.();
    }

    async _hasStoredRejection({transaction, stored}, failure) {
        const decision = {outcome: rejectionOutcome(failure)};
        if (!recordsDecision(stored, decision)) {
            return false;
        }
        // A confirmed first copy may be left over from a partial write.
        // Finish any still-pending copies, even after a restart.
        const id = transaction.transaction_id;
        for (const repository of this._transactionRepositories()) {
            const copy = await repository.getTransaction(id);
            if (copy) {
                const outputs = await repository.getTransactionOutputs(id);
                if (!recordsDecision({...copy, transaction_output_list: outputs}, decision)) {
                    return false;
                }
            }
        }
        return true;
    }

    async _saveLocalRejection(transaction, failure, alreadySaved) {
        const id = transaction.transaction_id;
        const round = this._consensusRoundState?.[id];
        const waiting = round?.active || round?.paused;
        if (round) {
            round.active = false;
            round.locallyRejected = true;
            delete round.paused;
        }
        try {
            if (!alreadySaved) {
                this._consensusRejections?.delete(id);
                this.invalidateValidationResult(id);
                if (failure.cause === 'transaction_double_spend') {
                    const inputs = failure.transaction_id_fail === id ? [failure.transaction_input_double_spend] : [];
                    await this._persistDoubleSpend(id, transaction, inputs);
                }
                else {
                    await this._persistInvalidation(id);
                }
            }
            if (this._consensusRoundState && this._consensusRoundState[id] === round) {
                this.removeFromRetryTransactions(id);
                this.removeFromRejectedTransactions(id);
                delete this._transactionRetryAttempt[id];
            }
        }
        finally {
            if (waiting) {
                round.resolve?.();
            }
        }
        if (alreadySaved) {
            return;
        }
        // A notification failure cannot roll back a verdict or prevent us
        // from checking the next generation of spends.
        try {
            await this.resetInputsSpentByTransaction(transaction, failure.transaction_id_fail);
            await wallet._checkIfWalletUpdate(new Set(transaction.transaction_output_list.map(output => output.address_key_identifier)));
            await wallet.notifyTransactionChanged([transaction], 'transaction_validation:' + rejectionOutcome(failure));
        }
        catch (error) {
            console.error('[wallet-transaction-consensus] local rejection cleanup failed', id, error);
        }
    }

    async _propagateLocalRejection(rootID, initial) {
        const rounds = this._consensusRoundState;
        const rootRound = rounds?.[rootID];
        const queue = new Map([[rootID, initial]]);
        for (const [id, entry] of queue) {
            if (this._consensusRoundState !== rounds) {
                return;
            }
            // A spend rules winner under a peer vote (redecideSpend): the
            // peers decide it, not a proof that counts finality here.
            if (this._isUnderRedecision(this._redecisions?.get(id))) {
                continue;
            }
            let incompleteWrite = entry.incompleteWrite || this._localRetries?.get(id);
            try {
                const pair = entry.pair || await this._loadVerifiedTransaction(id, false);
                const {transaction} = pair;
                // The spend index only locates candidates. Bind the link
                // to the signed input before acting on a parent's proof.
                if (entry.parentID && !transaction.transaction_input_list.some(input =>
                    input.output_transaction_id === entry.parentID && entry.positions.has(input.output_position))) {
                    continue;
                }
                const failure = entry.pair ? entry.failure : await this._localSpendFailure(pair, entry);
                if (!failure || this._consensusRoundState !== rounds) {
                    continue;
                }
                const alreadySaved = !incompleteWrite && await this._hasStoredRejection(pair, failure);
                if (this._consensusRoundState !== rounds || (id === rootID && rounds?.[id] !== rootRound)) {
                    return;
                }
                incompleteWrite = !alreadySaved;
                await this._saveLocalRejection(transaction, failure, alreadySaved);
                incompleteWrite = false;
                if (this._consensusRoundState !== rounds) {
                    return;
                }
                this._localRetries?.delete(id);
                // The selected transaction can itself be a descendant.
                // Confirm the original failing link independently before
                // updating it or following its other branches.
                if (failure.transaction_id_fail && !queue.has(failure.transaction_id_fail)) {
                    queue.set(failure.transaction_id_fail, {});
                }
                const parent = {parentID: id, positions: new Set(transaction.transaction_output_list.map(o => o.output_position)), failure};
                for (const repository of this._transactionRepositories()) {
                    const children = await repository.listTransactionInput({output_transaction_id: id});
                    for (const child of children) {
                        if (!queue.has(child.transaction_id)) {
                            queue.set(child.transaction_id, parent);
                        }
                    }
                }
            }
            catch (error) {
                // A fresh walk may no longer confirm the initial evidence.
                // The live requester can proceed to peer validation.
                if (id === rootID && !incompleteWrite && rootRound?.active) {
                    return;
                }
                console.error('[wallet-transaction-consensus] local rejection incomplete', id, error);
                if (this._consensusRoundState === rounds) {
                    this._retryLocalRejection(id, incompleteWrite);
                }
            }
        }
    }

    _startConsensusRound(transactionID) {
        const consensusData = this._consensusRoundState?.[transactionID];
        const isCurrentRound = () => this._consensusRoundState?.[transactionID] === consensusData;
        return this._loadVerifiedTransaction(transactionID, false).catch(error => {
            if (isCurrentRound() && error?.cause === 'transaction_not_found') {
                wallet.requestTransactionFromNetwork(transactionID, {priority: 1, dispatch_request: true});
            }
            return Promise.reject();
        }).then(async pair => {
            const {transaction} = pair;
            if (!isCurrentRound()) {
                return Promise.reject();
            }
            try {
                await this._verifyTransactionPayload(transaction);
            }
            catch (error) {
                if (isCurrentRound() && error.cause === 'transaction_invalid' && error.message !== 'transaction_date_invalid' && !pair.unreliable) {
                    // This is a protocol failure of the original wire object.
                    // A failed read or hash check never reaches this branch.
                    await this._commitVerdict(() => isCurrentRound() && !consensusData?.locallyRejected &&
                        this._propagateLocalRejection(transactionID, {pair, failure: error}));
                    if (consensusData?.locallyRejected) {
                        return;
                    }
                }
                return Promise.reject();
            }
            if (!isCurrentRound()) {
                return Promise.reject();
            }
            if (transactionID === genesisConfig.genesis_transaction) { // genesis transaction
                return database.applyShardZeroAndShardRepository('transaction', transaction.shard_id, transactionRepository => {
                    return transactionRepository.setTransactionAsStable(transactionID)
                                                .then(() => transactionRepository.setOutputAsStable(transactionID))
                                                .then(() => transactionRepository.setInputsAsSpend(transactionID));
                });
            }

            if (!consensusData?.active) {
                return Promise.reject();
            }

            const unchanged = this._captureValidationRevisions();
            const policy = validationPolicy();
            // A spend rules winner under a peer vote (redecideSpend) asks
            // the peers even when a final spend here disproves it.
            const failure = await this._redecisionCheck(transactionID, pair) ? undefined :
                            await this._localSpendFailure(pair, null, true, consensusData).catch(() => undefined);
            if (failure && isCurrentRound() && consensusData.active) {
                await this._commitVerdict(() => {
                    if (isCurrentRound() && consensusData.active) {
                        // A queued write can change the evidence. Rewalk it
                        // unless every shard and the validation rules agree.
                        const reuse = unchanged() && policy === validationPolicy();
                        return this._propagateLocalRejection(transactionID, reuse ? {pair, failure} : {});
                    }
                });
            }
            if (!isCurrentRound() || !consensusData.active) {
                return;
            }
            consensusData.roundStartedAt = Date.now();
            console.log('[wallet-transaction-consensus-status]', transactionID, ' is ready for consensus round');
            let scheduledRequestPeerValidation = false;
            return new Promise(resolve => {
                const scheduleRequest = delay => {
                    if (!scheduledRequestPeerValidation) {
                        scheduledRequestPeerValidation = true;
                        setTimeout(() => {
                            scheduledRequestPeerValidation = false;
                            requestPeerValidation();
                        }, delay);
                    }
                };
                const requestPeerValidation = (firstPick = false, vacancy = null) => {
                    console.log('[wallet-transaction-consensus-validation] requesting peer for validation.');
                    if (!isCurrentRound() || !consensusData.active || this._yieldingWalletSlot(transactionID, consensusData) ||
                        !this._isNeedNodesInConsensusRound(consensusData)) {
                        console.log('[wallet-transaction-consensus-validation] no more peer needed yet.');
                        return;
                    }
                    // Reserve the first pick synchronously using that round's
                    // own eligibility checks. Then try the remaining peers,
                    // including offers the preferred payment couldn't use.
                    if (!firstPick && !consensusData.deferredForPriority) {
                        const preferred = this._priorityRound(Date.now());
                        if (preferred && preferred !== consensusData) {
                            const returningTurn = preferred.deferredForPriority;
                            if (preferred.requestPeerValidation(true) && !returningTurn) {
                                consensusData.deferredForPriority = true;
                            }
                        }
                    }
                    const poll = {delay: VALIDATOR_POLL_INTERVAL, vacancy};
                    const [selectedWS] = this._selectNodesForConsensusRound(1, this._excludedValidators(consensusData), transaction, poll);
                    const stats = this._getRoundStats(consensusData);

                    if (!selectedWS) {
                        if (firstPick) {
                            return false;
                        }
                        stats.emptyPeerSelections++;
                        console.log('[wallet-transaction-consensus-validation] no node ready for this consensus round');
                        return scheduleRequest(poll.delay);
                    }

                    if (firstPick && !consensusData.deferredForPriority) {
                        stats.priorityRequests = (stats.priorityRequests || 0) + 1;
                    }
                    if (vacancy) {
                        stats.sharedVacancies = (stats.sharedVacancies || 0) + 1;
                    }
                    delete consensusData.deferredForPriority;
                    console.log('[wallet-transaction-consensus-validation] new node selected for consensus ', selectedWS.nodeID);
                    const replies = consensusData.consensus_round_response[consensusData.consensus_round_count];
                    const pending = {
                        response: null, timestamp: Date.now(),
                        requestID: network.generateNewID(), connectionID: selectedWS.connectionID
                    };
                    const backoff = this._validatorBackoff.get(selectedWS.nodeID);
                    const offered = this._hasCapacityHint(selectedWS, backoff, pending.timestamp);
                    if (backoff?.reason === 'capacity') {
                        // Only dispatch consumes a hint. Selection is also
                        // used for checking whether any peer is reachable.
                        backoff.notice = undefined;
                        backoff.retryAt = pending.timestamp;
                        if (offered) {
                            stats.capacityHintRequests = (stats.capacityHintRequests || 0) + 1;
                        }
                    }
                    replies[selectedWS.nodeID] = pending;
                    consensusData.timestamp = pending.timestamp;
                    // A vote, a retry, or a new round may already have replaced this request.
                    const isPending = () => isCurrentRound() && consensusData.active &&
                        consensusData.consensus_round_response[consensusData.consensus_round_count] === replies &&
                        replies[selectedWS.nodeID] === pending;
                    stats.requests++;
                    peer.transactionValidationRequest({
                        transaction_id: transactionID, request_id: pending.requestID, notify_available: true
                    }, selectedWS)
                        .then(data => {
                            if (!isPending()) {
                                return;
                            }
                            selectedWS.consensusTimeoutCount = 0;
                            if (data?.type !== 'validation_start') {
                                // Older validators omit the reason. Keep unrecognized wire values out of the counters.
                                const reason = Object.keys(stats.declineReasons).includes(data?.reason) ? data.reason : 'unknown';
                                stats.declined++;
                                stats.declineReasons[reason]++;
                                delete replies[selectedWS.nodeID];
                                let notice;
                                if (reason === 'capacity' && data.notify_available === true && data.request_id === pending.requestID) {
                                    stats.capacityWatches++;
                                    notice = {
                                        transactionID, stats,
                                        requestID: pending.requestID, connectionID: pending.connectionID,
                                        earliestRetryAt: Date.now() + 1000
                                    };
                                }
                                const retryInMs = this._backOffValidator(selectedWS.nodeID, reason, notice);
                                console.log('[wallet-transaction-consensus-validation] node', selectedWS.nodeID, 'declined', transactionID, {reason, retryInMs});
                            }
                            else {
                                stats.accepted++;
                                if (offered) {
                                    stats.capacityHintAccepted = (stats.capacityHintAccepted || 0) + 1;
                                }
                                pending.acceptedAt = Date.now();
                                this._validatorBackoff.delete(selectedWS.nodeID);
                                console.log('[wallet-transaction-consensus-validation] node', selectedWS.node, ' accepted to validate the transaction', transactionID);
                            }
                            requestPeerValidation();
                        })
                        .catch((e) => {
                            if (!isPending()) {
                                return;
                            }
                            delete replies[selectedWS.nodeID];
                            this._backOffValidator(selectedWS.nodeID);
                            if (e === 'node_connection_closed') {
                                stats.requestErrors++;
                                console.log('[wallet-transaction-consensus-validation] disconnecting node', selectedWS.node, ', reason:', e);
                                network.disconnectWebSocket(selectedWS);
                                peerRotation.doPeerRotation();
                            }
                            else if (e === 'node_timeout') {
                                stats.ackTimeouts++;
                                selectedWS.consensusTimeoutCount += 1;
                                if (selectedWS.consensusTimeoutCount >= 15) {
                                    console.log('[wallet-transaction-consensus-validation] disconnecting node ', selectedWS.node, 'reason: max timeout reached');
                                    network.disconnectWebSocket(selectedWS);
                                    peerRotation.doPeerRotation();
                                }
                            }
                            else {
                                stats.requestErrors++;
                                console.log('[wallet-transaction-consensus-validation] unhandled error: ', e);
                            }
                            scheduleRequest(1000);
                        });

                    scheduleRequest(1000);
                    return true;
                };

                consensusData.transaction           = transaction;
                consensusData.resolve               = resolve;
                consensusData.requestPeerValidation = requestPeerValidation;
                requestPeerValidation();
            });
        });
    }

    processTransactionValidationRequest(data, ws) {
        const request = {transaction_id: data.transaction_id};
        if (typeof data.request_id === 'string' && data.request_id.length > 0 && data.request_id.length <= 64) {
            request.request_id = data.request_id;
        }
        const decline = reason => {
            console.log('[wallet-transaction-consensus-oracle] declined validation request', data.transaction_id, 'from', ws.nodeID, 'reason', reason);
            peer.transactionValidationResponse({
                ...request,
                type: 'node_not_available',
                reason
            }, ws);
        };
        const nodeVersion             = NodeVersion.fromString(ws.features?.version);
        const minSupportedNodeVersion = new NodeVersion(1, 22, 1);
        if (!nodeVersion || nodeVersion.compareTo(minSupportedNodeVersion) < 0) {
            return decline(ws.features?.version ? 'incompatible_version' : 'missing_version');
        }

        // A legacy bare vote has no evidence. Trust only decisions collected
        // by this validator, and never let a hit bypass the version gate.
        const id = request.transaction_id;
        const completed = this._validationJobs.has(id) ? undefined : this._validationResults.get(id);
        if (completed && completed.group.canShare()) {
            this._capacityWaiters.delete(ws.nodeID);
            peer.transactionValidationResponse({...request, type: 'validation_start'}, ws);
            peer.transactionValidationResponse(_.cloneDeep(completed.result), ws, true);
            console.log('[wallet-transaction-consensus-status] validation timing', id,
                JSON.stringify({outcome: completed.result.cause || 'valid', resultCache: 'hit',
                    ...(completed.group.consensus?.has(id) && {consensus: true}),
                    requesters: 1, restarts: 0, ...new ValidationWork().snapshot()}));
            return;
        }

        const cachedValidation = cache.getCacheItem('validation', data.transaction_id);
        if (cachedValidation && cachedValidation.transaction_id === data.transaction_id &&
            cachedValidation.valid === false && cachedValidation.cause === 'transaction_not_found') {
            peer.transactionValidationResponse({
                ...request,
                type: 'validation_start'
            }, ws);
            peer.transactionValidationResponse(cachedValidation, ws, true);
            return;
        }

        if (cachedValidation) {
            cache.removeCacheItem('validation', data.transaction_id);
        }
        const {nodeID, connectionID} = ws;
        const now = Date.now();
        let active = this._transactionValidationState[nodeID];
        if (active && now - active.timestamp >= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX) {
            this._timeoutValidation(nodeID, active);
            active = undefined;
        }
        if (active && (active.transaction_id !== id || active.connectionID !== connectionID)) {
            return decline('busy');
        }

        let job = this._validationJobs.get(id);
        if (job && !this._hasLiveRequester(job, now)) {
            for (const node of job.nodes) {
                this._timeoutValidation(node, this._transactionValidationState[node]);
            }
            job = this._validationJobs.get(id);
        }
        // Distinct validations use worker capacity. Bound both the return
        // addresses and the time during which new arrivals can extend a job.
        const limit = config.NODE_CONNECTION_INBOUND_MAX + config.NODE_CONNECTION_OUTBOUND_MAX;
        const full = job ? !job.background && now - job.startedAt >= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX :
                     this._validationJobs.size >= config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX;
        if (!active && (full || Object.keys(this._transactionValidationState).length >= limit)) {
            if (data.notify_available === true && request.request_id && this._watchCapacity(ws, request.request_id)) {
                request.notify_available = true;
            }
            return decline('capacity');
        }

        const first = !job;
        if (first) {
            job = {
                id, startedAt: now, nodes: new Set(), requesters: 0, restarts: 0,
                disputed: !!completed?.group.extended,
                cached: completed, resultCache: completed ? 'rechecked' : 'miss',
                work: new ValidationWork(null, {signatureScope: this._validationSignatureScope})
            };
            this._validationJobs.set(id, job);
        }
        else if (!job.recheck && job.canShare && (job.evidence.usedProxy || !job.canShare())) {
            job.recheck = true;
        }

        this._capacityWaiters.delete(nodeID);
        if (!active) {
            job.nodes.add(nodeID);
            job.requesters++;
        }
        // A retry replaces the attempt ID, never the deadline or vote.
        this._transactionValidationState[nodeID] = {...request, connectionID, timestamp: active?.timestamp ?? now, job};
        if (job.disputed) {
            this._scheduleValidationDeadline(job);
        }
        peer.transactionValidationResponse({...request, type: 'validation_start'}, ws);
        eventBus.emit('wallet_event_log', {type: 'transaction_validation_start', content: request, from: ws.node});
        if (first) {
            this._validateTransactionInConsensusRound(job);
        }
    }

    _nextConsensusRound(transactionID) {
        const consensusData = this._consensusRoundState[transactionID];
        if (consensusData.consensus_round_count === config.CONSENSUS_ROUND_VALIDATION_MAX - 1) {
            console.log('[wallet-transaction-consensus-status] could not validate transaction', transactionID, ' using ', config.CONSENSUS_ROUND_VALIDATION_MAX, 'consensus rounds');
            consensusData.active = false;
            this._setAside(transactionID, 60 * 1000);
            consensusData.resolve && consensusData.resolve();
        }
        else {
            // clear node that did not respond
            const consensusRoundResponseData = consensusData.consensus_round_response[consensusData.consensus_round_count];
            for (let [nodeID, consensusNodeResponseData] of Object.entries(consensusRoundResponseData)) {
                if (!consensusNodeResponseData.response) {
                    delete consensusRoundResponseData[nodeID];
                }
            }

            consensusData.consensus_round_count++;
            consensusData.roundStats = undefined;
            delete consensusData.deferredForPriority;
            consensusData.lastProgressAt = undefined;
            delete consensusData.yieldTo;
            consensusData.consensus_round_response[consensusData.consensus_round_count] = {};
            consensusData.timestamp                                                     = Date.now();
            consensusData.roundStartedAt = consensusData.timestamp;
            // Only a completed round earns another fixed wait. Startup grace applies once.
            this._validationWatchDogState[transactionID] = {timestamp: consensusData.timestamp};
            consensusData.requestPeerValidation && consensusData.requestPeerValidation();
            console.log('[wallet-transaction-consensus-status] move to next consensus number', consensusData.consensus_round_count, 'on transaction', transactionID);
        }
    }

    // Everything that depends on this payment loses its proof here. For a
    // final rejection, first detach our own local proof of that rejection:
    // the write that records the verdict changes only the payment's flags.
    _recordConsensusDecision(transactionID, consensusData, rejected = false) {
        const captured = rejected ? this._validationResults.capture(transactionID) : undefined;
        this._consensusRejections.delete(transactionID);
        this.invalidateValidationResult(transactionID);
        consensusData.active = false;
        // Every verdict demonstrates network progress, including a rejected payment.
        this._lastTransactionValidatedTimestamp = Date.now();
        return captured;
    }

    _rememberConsensusRejection(transactionID, decision) {
        this._consensusRejections.delete(transactionID);
        this._consensusRejections.set(transactionID, decision);
        if (this._consensusRejections.size > MAX_CONSENSUS_REJECTIONS) {
            this._consensusRejections.delete(this._consensusRejections.keys().next().value);
        }
    }

    // Our decision that the stored payment still reflects. A manual
    // invalidation forgets it, and a reset payment no longer carries it.
    _consensusConfirmation(transactionID, pair) {
        const decision = this._consensusRejections.get(transactionID);
        return decision && recordsDecision(pair?.stored, decision) ? decision : undefined;
    }

    // Called once the verdict is committed and the cleanup has finished. Our
    // local proof only needs its own record rebased. The next consumer still
    // compares every other record and spender set before using it. Without
    // a local proof, the next independent walk establishes one.
    async _confirmConsensusRejection(transactionID, outcome, captured) {
        const decision = {...outcome, decided_at: Date.now()};
        this._rememberConsensusRejection(transactionID, decision);
        let entry;
        if (captured) {
            try {
                const policy = validationPolicy();
                const after = (await wallet.readVerifiedTransactions([transactionID])).get(transactionID);
                const candidate = captured.policy === policy && policy === validationPolicy() &&
                                  this._consensusRejections.get(transactionID) === decision &&
                                  recordsDecision(after?.stored, decision) &&
                                  rebasedRejection(transactionID, captured, after, decision);
                entry = candidate && this._validationResults.reinstate(transactionID, candidate, policy);
            }
            catch (error) {
                console.error('[wallet-transaction-consensus-status] could not keep the local proof of', transactionID, error);
            }
        }
        console.log('[wallet-transaction-consensus-status] finalized rejection', transactionID, JSON.stringify({
            ...decision, evidence: entry ? 'rebased' : captured ? 'discarded' : 'none', verdicts: entry?.group.ids.size || 0
        }));
        return entry;
    }

    processTransactionValidationResponse(data, ws) {
        if (!ws || !this._isConsensusPeerAllowed(ws)) {
            return;
        }

        const transactionID      = data.transaction_id;
        const consensusData      = this._consensusRoundState?.[transactionID];
        const currentRound       = consensusData?.consensus_round_response?.[consensusData.consensus_round_count];
        if (!consensusData?.requestPeerValidation || !consensusData.active || !currentRound) {
            console.log('[wallet-transaction-consensus-validation] response discarded ', data);
            return;
        }
        // Match _excludedValidators: a replay cannot replace a saved vote
        // or count it a second time in a follow-up round.
        if (consensusData.consensus_round_response.some(replies => replies[ws.nodeID]?.response)) {
            return;
        }
        const validatorTimedOut = data.cause === 'consensus_timeout';
        if (validatorTimedOut) {
            // A timeout only releases its own request. It cannot revoke a vote or affect a later attempt.
            const pending = currentRound[ws.nodeID];
            if (!pending || pending.response || pending.connectionID !== ws.connectionID || pending.requestID !== data.request_id) {
                return;
            }
        }
        ws.consensusTimeoutCount = 0;
        if (!currentRound[ws.nodeID]) {
            currentRound[ws.nodeID] = {timestamp: Date.now()};
            console.log('[wallet-transaction-consensus-validation] response reused in active consensus round ', data);
        }

        // update time to timeout
        consensusData.timestamp = Date.now();

        console.log('[wallet-transaction-consensus-validation] received reply for this consensus round from ', ws.node);
        console.log('[wallet-transaction-consensus-validation] response', data, 'after', Date.now() - consensusData.consensus_round_response[consensusData.consensus_round_count][ws.nodeID].timestamp, 'ms');

        eventBus.emit('wallet_event_log', {
            type   : 'transaction_validation_response',
            content: data,
            from   : ws.node
        });

        if (validatorTimedOut) {
            this._getRoundStats(consensusData).validatorTimeouts++;
            delete currentRound[ws.nodeID];
            this._backOffValidator(ws.nodeID);
            consensusData.requestPeerValidation();
            return;
        }

        if (data.valid !== true && (data.valid !== false || ![
            'transaction_double_spend',
            'transaction_not_found',
            'transaction_invalid',
            'transaction_invalid_amount'
        ].includes(data.cause))) {
            const stats = this._getRoundStats(consensusData);
            if (data.cause === 'peer_error') {
                stats.peerErrors++;
            }
            else if (data.cause === 'transaction_validation_max_depth') {
                stats.depthLimit++;
            }
            else {
                stats.otherAbstentions++;
            }
            delete consensusData.consensus_round_response[consensusData.consensus_round_count][ws.nodeID];
            consensusData.consensus_round_node_discard.add(ws.nodeID);
            consensusData.requestPeerValidation && consensusData.requestPeerValidation();
            return;
        }

        const consensusResponseData      = this._consensusRoundState[transactionID].consensus_round_response[consensusData.consensus_round_count];
        consensusResponseData[ws.nodeID] = {response: data};

        // check if we have all responses
        let counter = {
            valid       : 0,
            invalid     : 0,
            double_spend: 0,
            not_found   : 0
        };

        let responseCount                = 0;
        const notFoundResponseNodeIDList = [];
        const reportedDoubleSpendInputs  = [];
        for (let [nodeID, {response}] of Object.entries(consensusResponseData)) {
            if (!response) {
                continue;
            }

            responseCount++;

            if (response.valid === true) {
                counter.valid++;
            }
            else if (response.cause === 'transaction_double_spend') {
                counter.double_spend++;
                if (response.transaction_input_double_spend) {
                    reportedDoubleSpendInputs.push(response.transaction_input_double_spend);
                }
            }
            else if (response.cause === 'transaction_not_found') {
                if (response.transaction_id_fail === response.transaction_id) {
                    this._getRoundStats(consensusData).missingTransaction++;
                    delete consensusData.consensus_round_response[consensusData.consensus_round_count][ws.nodeID];
                    consensusData.consensus_round_node_discard.add(ws.nodeID);
                    consensusData.requestPeerValidation && consensusData.requestPeerValidation();
                    console.log('[wallet-transaction-consensus-status] consensus status ', counter, 'event:', response.cause);
                    return;
                }

                counter.not_found++;
                notFoundResponseNodeIDList.push(nodeID);
            }
            else { /* 'transaction_invalid', 'transaction_invalid_amount' */
                counter.invalid++;
            }
        }

        if (counter.not_found > 0 && (counter.invalid > 0
                                      || counter.double_spend > 0
                                      || counter.valid > 0
                                      || consensusData.consensus_round_invalid_count > 0
                                      || consensusData.consensus_round_validation_count > 0
                                      || consensusData.consensus_round_double_spend_count > 0)) { // if there is any response that is not not_found we reset the not_found ones
            this._getRoundStats(consensusData).discardedMissingInputs += notFoundResponseNodeIDList.length;
            for (const nodeID of notFoundResponseNodeIDList) {
                delete consensusData.consensus_round_response[consensusData.consensus_round_count][nodeID];
                consensusData.consensus_round_node_discard.add(nodeID);
            }
            if (consensusResponseData[ws.nodeID]) {
                this._recordVoteProgress(transactionID, consensusData);
            }
            consensusData.requestPeerValidation();
            console.log('[wallet-transaction-consensus-status] consensus status ', counter, ' event:', data.cause ?? 'transaction_valid');
            return;
        }

        console.log('[wallet-transaction-consensus-status] consensus status ', counter, 'tx:', transactionID);
        const wasYielding = consensusData.yieldTo;
        this._recordVoteProgress(transactionID, consensusData);
        if (responseCount < config.CONSENSUS_ROUND_NODE_COUNT) {
            if (wasYielding) {
                consensusData.requestPeerValidation();
            }
            return;
        }

        const stats = consensusData.roundStats;
        if (stats && (stats.declined || stats.validatorTimeouts || stats.expiredPending || stats.priorityRequests)) {
            console.log('[wallet-transaction-consensus-status] validation requests', transactionID, JSON.stringify({
                round: consensusData.consensus_round_count, ...stats
            }));
        }

        const isValid     = counter.valid >= 2 / 3 * responseCount;
        const transaction = consensusData.transaction;
        console.log('[wallet-transaction-consensus-status] current consensus status', _.pick(consensusData, [
            'consensus_round_validation_count',
            'consensus_round_invalid_count',
            'consensus_round_double_spend_count',
            'consensus_round_not_found_count',
            'consensus_round_count'
        ]));

        if (!isValid) {
            console.log('[wallet-transaction-consensus-status] the transaction', transactionID, 'was not validated during consensus round number', consensusData.consensus_round_count);
            let isDoubleSpend = counter.double_spend >= 2 / 3 * responseCount;
            let isNotFound    = counter.not_found >= 2 / 3 * responseCount;
            let isInvalid     = (counter.invalid + counter.double_spend) >= 2 / 3 * responseCount;
            if (isDoubleSpend) {
                consensusData.consensus_round_double_spend_count++;
                console.log('[wallet-transaction-consensus-status] increase number of double spend rounds to', consensusData.consensus_round_double_spend_count, 'tx:', transactionID);
                if (consensusData.consensus_round_double_spend_count >= config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX) {
                    const captured = this._recordConsensusDecision(transactionID, consensusData, true);
                    // The round itself excludes this ID until the writes finish.
                    // Remove the temporary retry time set when selection began.
                    this.removeFromRetryTransactions(transactionID);
                    return this._commitPeerVerdict(transactionID, consensusData, () =>
                        this._finalizeDoubleSpend(transactionID, transaction, reportedDoubleSpendInputs, captured));
                }
            }
            else if (isNotFound) {
                consensusData.consensus_round_not_found_count++;
                console.log('[wallet-transaction-consensus-status] increase number of not found rounds to', consensusData.consensus_round_not_found_count, 'tx:', transactionID);
                if (consensusData.consensus_round_not_found_count >= config.CONSENSUS_ROUND_NOT_FOUND_MAX) {
                    this._recordConsensusDecision(transactionID, consensusData);
                    console.log('[wallet-transaction-consensus-status] the transaction', transactionID, 'was not validated (due to not found reply) during consensus round number', consensusData.consensus_round_count);
                    this._setAside(transactionID, 60 * 1000);
                    return Promise.resolve().then(() => database.applyShards(shardID => {
                        const transactionRepository = database.getRepository('transaction', shardID);
                        return transactionRepository.timeoutTransaction(transactionID)
                                                    .then(() => transactionRepository.clearTransactionObjectCache(transactionID));
                    })).then(() => wallet.notifyTransactionChanged([transaction], 'transaction_validation:timeout'))
                       .catch(error => console.log('[wallet-transaction-consensus-status] failed to finalize not-found transaction', transactionID, error))
                       .finally(() => consensusData.resolve?.());
                }
            }
            else if (isInvalid) {
                consensusData.consensus_round_invalid_count++;
                console.log('[wallet-transaction-consensus-status] increase number of invalid rounds to', consensusData.consensus_round_invalid_count, 'tx:', transactionID);
                if (consensusData.consensus_round_invalid_count >= config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX) {
                    // invalidated below only when every round was invalid; a payment the peers split on is asked again
                    const final = consensusData.consensus_round_double_spend_count === 0 && consensusData.consensus_round_validation_count === 0;
                    const captured = this._recordConsensusDecision(transactionID, consensusData, final);
                    console.log('[wallet-transaction-consensus-status] the transaction', transactionID, 'was not validated (due to not invalid tx) during consensus round number', consensusData.consensus_round_count);
                    this._setAside(transactionID, 5 * 60 * 1000);
                    if (final) {
                        return this._commitPeerVerdict(transactionID, consensusData, async () => {
                            let persisted = false;
                            try {
                                await this._persistInvalidation(transactionID);
                                persisted = true;
                                this._settleRedecision(transactionID, 'rejected');
                                const payment = transaction || (await this._loadVerifiedTransaction(transactionID, false)).transaction;
                                await this.resetInputsSpentByTransaction(payment);
                                await this.resetValidTransactionSpendingFromInvalidTransaction(payment);
                                wallet._checkIfWalletUpdate(new Set(payment.transaction_output_list.map(output => output.address_key_identifier)));
                                wallet.notifyTransactionChanged([payment], 'transaction_validation:invalid');
                            }
                            catch (error) {
                                console.error('[wallet-transaction-consensus-status] failed to finalize invalid transaction', transactionID, error);
                            }
                            // A failed cleanup cannot undo the committed verdict.
                            if (persisted) {
                                await this._confirmConsensusRejection(transactionID, {outcome: 'invalid'}, captured);
                            }
                        });
                    }

                    consensusData.resolve && consensusData.resolve();
                    return;
                }
            }
        }
        else {
            consensusData.consensus_round_validation_count++;
            console.log('[wallet-transaction-consensus-status] increase number of valid rounds to', consensusData.consensus_round_validation_count, 'tx:', transactionID);
            if (consensusData.consensus_round_validation_count >= config.CONSENSUS_ROUND_VALIDATION_REQUIRED) {
                this._recordConsensusDecision(transactionID, consensusData);
                this.removeFromRetryTransactions(transactionID);
                return this._commitPeerVerdict(transactionID, consensusData, () => this._finalizeValid(transactionID, consensusData));
            }
        }
        this._nextConsensusRound(transactionID);
    }

    async _finalizeValid(transactionID, round) {
        let transaction = round.transaction;
        let shards;
        const redecision = this._redecisions?.get(transactionID);
        try {
            transaction ??= (await this._loadVerifiedTransaction(transactionID, false)).transaction;
            let competitor = await this._findFinalCompetitor(transaction);
            // The peers confirmed a spend rules winner (redecideSpend): a
            // final spend here that the rules rank below it, finality set
            // aside, gives way.
            const verdicts = new Map();
            for (let demoted = 0; competitor && redecision?.state === 'pending' && demoted < REDECISION_DEMOTE_MAX; demoted++) {
                if (!await this._ranksAbove(competitor.transaction_id, competitor.competitor_id, competitor, verdicts)) {
                    break;
                }
                await this._demoteSpend(competitor.competitor_id, competitor);
                redecision.demoted.push(competitor.competitor_id);
                competitor = await this._findFinalCompetitor(transaction);
            }
            if (competitor) {
                // Peers on the old rules can vote for a late spend. This node
                // never makes an output spent twice; the payment is asked again.
                console.log('[wallet-transaction-consensus-status] not finalized: a competing spend is already final', transactionID,
                    JSON.stringify(competitor));
                this._settleRedecision(transactionID, 'refused');
                if (this._consensusRoundState[transactionID] === round) {
                    this._setAside(transactionID, 5 * 60 * 1000);
                }
                return;
            }
            shards = await this._persistValid(transactionID, transaction);
        }
        catch (error) {
            console.error('[wallet-transaction-consensus-status] failed to persist valid transaction', transactionID, error);
            if (this._consensusRoundState[transactionID] === round) {
                this._setAside(transactionID, 60 * 1000);
            }
            return;
        }

        this._settleRedecision(transactionID, 'valid');
        // A restart may have replaced this round while a shard was committing.
        if (this._consensusRoundState[transactionID] !== round) {
            return;
        }
        this.removeFromRetryTransactions(transactionID);
        this.removeFromRejectedTransactions(transactionID);
        delete this._transactionRetryAttempt[transactionID];
        this.transactionValidationCount++;
        console.log('[wallet-transaction-consensus-status] transaction', transactionID, 'validated during consensus round number',
            round.consensus_round_count, JSON.stringify({shards}));

        // Persistence is complete. A failed side effect must not trigger more votes.
        try {
            if (redecision) {
                // what this node rejected for spending it is decided again
                await this.resetRejectedTransactionSpendingFrom(transaction);
            }
            walletSync.syncTransactionSpendingOutputs(transaction, config.MODE_NODE_SYNC_FULL);
            await this._checkValidInputs(transaction);
            await wallet._checkIfWalletUpdate(new Set(transaction.transaction_output_list.map(output => output.address_key_identifier)));
            await wallet.notifyTransactionChanged([transaction], 'transaction_validation:valid');
        }
        catch (error) {
            console.error('[wallet-transaction-consensus-status] valid transaction cleanup failed after persistence', transactionID, error);
        }
    }

    // A stable write makes final the transaction and every source it marks
    // stable on the way (_writeStable). The first spend of theirs whose output
    // another final transaction here already spends, or none. A read error
    // rejects: the write waits rather than risk spending an output twice.
    async _findFinalCompetitor(transaction) {
        const repositories = this._transactionRepositories();
        const spends = new Map([[transaction.transaction_id, transaction.transaction_input_list]]);
        for (const sourceID of new Set(transaction.transaction_input_list.map(input => input.output_transaction_id))) {
            for (const repository of repositories) {
                const source = await repository.getTransaction(sourceID);
                if (source && source.is_stable !== 1) {
                    spends.set(sourceID, await repository.getTransactionInputs(sourceID));
                    break;
                }
            }
        }

        const isFinal = async id => (await this._readSpendStanding([id])).get(id).final;
        for (const [spendID, inputs] of spends) {
            const byOutput = await this._lookupSpenders(inputs, spendID);
            for (const input of inputs) {
                for (const {transaction_id: competitorID} of byOutput[outputKey(input)] || []) {
                    if (!spends.has(competitorID) && await isFinal(competitorID)) {
                        return {
                            transaction_id: spendID, competitor_id: competitorID,
                            ..._.pick(input, ['output_transaction_id', 'output_position'])
                        };
                    }
                }
            }
        }
        return null;
    }

    _transactionRepositories() {
        return [SHARD_ZERO_NAME, ...Object.keys(database.shards).filter(id => id !== SHARD_ZERO_NAME)]
            .map(id => database.getRepository('transaction', id))
            .filter(Boolean);
    }

    // Repeated conflicts in a single walk often involve exactly the same
    // spenders. Only ranking may reuse these rows. Finality checks before a
    // local rejection or commit always read again.
    async _rankingStanding(ids, context) {
        let snapshot = context.standing;
        if (!snapshot?.unchanged()) {
            snapshot = context.standing = {unchanged: this._captureValidationRevisions(), rows: new Map()};
        }
        const missing = ids.filter(id => !snapshot.rows.has(id));
        if (missing.length) {
            const fresh = await this._readSpendStanding(missing);
            if (!snapshot.unchanged()) {
                // A write during the read invalidates earlier hits too.
                return missing.length === ids.length ? fresh : this._readSpendStanding(ids);
            }
            for (const [id, row] of fresh) {
                snapshot.rows.set(id, row);
            }
        }
        return new Map(ids.map(id => [id, snapshot.rows.get(id)]));
    }

    // For each spend: final, if some stored copy here is final; rejected, if
    // some stored copy is invalid or a double spend; firstSeen, the earliest
    // create_date of its copies, or null when this node has not stored it;
    // date, its signed date in seconds as stored, or null. A read error
    // rejects.
    async _readSpendStanding(transactionIDs) {
        const standing = new Map(transactionIDs.map(id => [id, {final: false, rejected: false, firstSeen: null, date: null}]));
        // Keep shard zero first in case a transaction moves while we read.
        for (const repository of this._transactionRepositories()) {
            for (const stored of await repository.listSpendStanding(transactionIDs)) {
                const known = standing.get(stored.transaction_id);
                known.final ||= isFinalRecord(stored);
                known.rejected ||= stored.status === 3 || stored.is_double_spend === 1;
                if (Number.isFinite(stored.create_date)) {
                    known.firstSeen = Math.min(known.firstSeen ?? Infinity, stored.create_date);
                }
                if (Number.isFinite(stored.transaction_date)) {
                    known.date ??= stored.transaction_date;
                }
            }
        }
        return standing;
    }

    async _persistValid(transactionID, transaction) {
        const positions = transaction.transaction_output_list.map(output => output.output_position);
        if (!positions.length) {
            throw new Error(`no expected outputs for transaction ${transactionID}`);
        }
        // applyShards normally discards rejected callbacks. Preserve failures
        // and count real header transitions even on a partially written ledger.
        const writes = await database.applyShards(async shardID => {
            let repository;
            try {
                repository = database.getRepository('transaction', shardID);
                const result = await repository.updateTransactionAsStable(transactionID, positions);
                if (result === false) {
                    return [];
                }
                if (!result || !Number.isInteger(result.stabilized) || !Number.isInteger(result.parents)) {
                    throw new Error('unconfirmed stable transaction write');
                }
                return [{shardID}];
            }
            catch (error) {
                const message = error?.written ? '[wallet-transaction-consensus-status] stable write verification failed' :
                                '[wallet-transaction-consensus-status] stable write failed';
                console.error(message, transactionID, shardID, error);
                return [{shardID, error}];
            }
            finally {
                try {
                    repository?.clearTransactionObjectCache(transactionID);
                }
                catch (error) {
                    console.error('[wallet-transaction-consensus-status] valid transaction cache cleanup failed', transactionID, shardID, error);
                }
            }
        });
        const failures = writes.filter(write => 'error' in write);
        if (failures.length) {
            throw new Error(`could not confirm stable transaction on shards: ${failures.map(write => write.shardID).join(', ')}`,
                {cause: failures[0].error});
        }
        if (!writes.length) {
            throw new Error(`no stored copy of valid transaction ${transactionID}`);
        }
        return writes.map(write => write.shardID);
    }

    async _checkValidInputs(transaction) {
        for (const id of new Set(transaction.transaction_input_list.map(input => input.output_transaction_id))) {
            const source = await database.firstShards(async shardID => {
                const repository = database.getRepository('transaction', shardID);
                const [output] = await repository.getTransactionOutputs(id);
                return output && {output, repository};
            });
            if (source && (source.output.status === 3 || source.output.is_double_spend === 1)) {
                await source.repository.resetTransaction(id);
            }
        }
    }

    async _finalizeDoubleSpend(transactionID, transaction, reportedInputs, captured) {
        const round = this._consensusRoundState[transactionID];
        let shards;
        try {
            transaction ??= await database.firstShards(shardID => database.getRepository('transaction', shardID)
                                                                        .getTransactionObject(transactionID));
            if (!transaction) {
                throw new Error(`could not load double-spend transaction ${transactionID}`);
            }
            shards = await this._persistDoubleSpend(transactionID, transaction, reportedInputs);
        }
        catch (error) {
            console.error('[wallet-transaction-consensus-status] failed to persist double-spend transaction', transactionID, error);
            if (this._consensusRoundState[transactionID] === round) {
                this._setAside(transactionID, 5 * 60 * 1000);
            }
            return;
        }

        if (this._consensusRoundState[transactionID] === round) {
            this.removeFromRetryTransactions(transactionID);
            this.removeFromRejectedTransactions(transactionID);
            delete this._transactionRetryAttempt[transactionID];
        }
        const message = shards.every(shard => shard.outputs)
                        ? '[wallet-transaction-consensus-status] double spend persisted'
                        : '[wallet-transaction-consensus-status] double spend written, output flags unavailable';
        console.log(message, transactionID, JSON.stringify({shards}));

        this._settleRedecision(transactionID, 'rejected');
        await this._afterDoubleSpend(transactionID, transaction);
        if (this._consensusRoundState[transactionID] === round) {
            const input = this._reportedDoubleSpendInput(transaction, reportedInputs);
            await this._confirmConsensusRejection(transactionID, {
                outcome: 'double_spend',
                ...(input && {transaction_input_double_spend: _.pick(input, ['output_transaction_id', 'output_position', 'output_shard_id'])})
            }, captured);
        }
    }

    // What a double-spend verdict leaves to do once written: free the inputs
    // nothing else spends, decide its valid children again, tell the wallet.
    // A failure here cannot undo a committed verdict or justify another vote.
    async _afterDoubleSpend(transactionID, transaction) {
        try {
            await this.resetInputsSpentByTransaction(transaction);
            await this.resetValidTransactionSpendingFromDoubleSpendTransaction(transaction);
            await wallet._checkIfWalletUpdate(new Set(transaction.transaction_output_list.map(output => output.address_key_identifier)));
            await wallet.notifyTransactionChanged([transaction], 'transaction_validation:double_spend');
        }
        catch (error) {
            console.error('[wallet-transaction-consensus-status] double-spend cleanup failed after persistence', transactionID, error);
        }
    }

    // Whether the spend rules, finality set aside, put winnerID before
    // loserID among the stored spends of an output: winnerID seen in time,
    // and each spend ranked before it proven invalid that way (_blindVerdict).
    async _ranksAbove(winnerID, loserID, output, verdicts = new Map()) {
        if (!spendRulesActive()) {
            return false;
        }
        const byOutput = await this._lookupSpenders([output], null);
        const ids = _.uniq([winnerID, loserID, ...(byOutput[outputKey(output)] || []).map(row => row.transaction_id)]);
        const standing = await this._readSpendStanding(ids);
        const order = rankSpends(ids.map(id => {
            const {date, firstSeen} = standing.get(id);
            return {transactionID: id, time: date === null ? NaN : date * 1000, firstSeen, final: false};
        }));
        const timing = {proxyTimeStart: Date.now(), proxyTimeLimit: config.CONSENSUS_VALIDATION_WAIT_TIME_MAX};
        for (const {transactionID, rank} of order || []) {
            if (rank !== 1 || transactionID === loserID) {
                return false;
            }
            if (transactionID === winnerID) {
                return true;
            }
            if (await this._blindVerdict(transactionID, verdicts, timing) !== 'invalid') {
                return false;
            }
        }
        return false;
    }

    // A final spend here that the rules rank below a winner its peers
    // confirmed (_finalizeValid) gives way: a double spend on the contested
    // input, as a double-spend verdict records it, its other inputs freed and
    // its valid children decided again (_afterDoubleSpend).
    async _demoteSpend(loserID, competitor) {
        const loser = await database.firstShards(shardID => database.getRepository('transaction', shardID).getTransactionObject(loserID));
        if (!loser) {
            throw new Error(`could not load the final spend to demote ${loserID}`);
        }
        const input = loser.transaction_input_list.find(item => item.output_transaction_id === competitor.output_transaction_id &&
                                                                item.output_position === competitor.output_position);
        this._consensusRejections?.delete(loserID);
        this.invalidateValidationResult(loserID);
        this.deleteTransactionFromCache(loserID);
        const shards = await this._persistDoubleSpend(loserID, loser, input ? [input] : []);
        console.log('[wallet-transaction-consensus-status] a final spend gives way to the spend rules winner its peers confirmed', loserID,
            JSON.stringify({winner: competitor.transaction_id, output: _.pick(competitor, ['output_transaction_id', 'output_position']), shards}));
        await this._afterDoubleSpend(loserID, loser);
    }

    // A spend now valid that this node had rejected: the transactions
    // spending its outputs that it rejected too are decided again, the
    // mirror of resetValidTransactionSpendingFromInvalidTransaction.
    // Answers their ids.
    async resetRejectedTransactionSpendingFrom(transaction) {
        const children = new Set();
        for (const repository of this._transactionRepositories()) {
            for (const input of await repository.listTransactionInput({output_transaction_id: transaction.transaction_id})) {
                children.add(input.transaction_id);
            }
        }
        if (!children.size) {
            return [];
        }
        const standing = await this._readSpendStanding([...children]);
        const rejected = [...children].filter(id => standing.get(id).rejected);
        await this._reopen(rejected, 'reset rejected transaction spending from a transaction now valid');
        return rejected;
    }

    // The contested output, when the votes name exactly one signed input.
    _reportedDoubleSpendInput(transaction, reportedInputs) {
        const matchingInputs = transaction.transaction_input_list.filter(input => reportedInputs.some(reportedInput =>
            reportedInput.output_transaction_id === input.output_transaction_id &&
            reportedInput.output_shard_id === input.output_shard_id &&
            reportedInput.output_position === input.output_position));
        return matchingInputs.length === 1 ? matchingInputs[0] : undefined;
    }

    async _persistDoubleSpend(transactionID, transaction, reportedInputs) {
        const doubleSpendInput = this._reportedDoubleSpendInput(transaction, reportedInputs);

        // Report failures explicitly because applyShards discards rejected callbacks.
        const writes = await database.applyShards(async shardID => {
            try {
                const repository = database.getRepository('transaction', shardID);
                if (!await repository.getTransaction(transactionID)) {
                    return [];
                }
                if (!await repository.updateTransactionAsDoubleSpend(transactionID, doubleSpendInput)) {
                    throw new Error(`no outputs updated for transaction ${transactionID}`);
                }
                try {
                    repository.clearTransactionObjectCache(transactionID);
                }
                catch (error) {
                    console.error('[wallet-transaction-consensus-status] double-spend cache cleanup failed', transactionID, shardID, error);
                }
                // A failed diagnostic read cannot undo a successful write.
                // Distinguish unavailable flags from confirmed missing updates.
                let outputs;
                try {
                    outputs = await repository.getDoubleSpendOutputFlags(transactionID);
                }
                catch (error) {
                    console.error('[wallet-transaction-consensus-status] failed to read double-spend output flags', transactionID, shardID, error);
                    return [{shardID, outputs: null}];
                }
                const positions = new Set(outputs.map(output => output.output_position));
                if (!outputs.length || transaction.transaction_output_list.some(output => !positions.has(output.output_position)) ||
                    outputs.some(output => output.is_stable !== 1 || output.is_double_spend !== 1 || output.is_spent !== 1)) {
                    throw new Error(`incomplete double-spend output flags for transaction ${transactionID}`);
                }
                return [{shardID, outputs}];
            }
            catch (error) {
                return [{shardID, error}];
            }
        });
        const failures = writes.filter(write => 'error' in write);
        if (failures.length > 0) {
            const updated = writes.filter(write => !('error' in write)).map(write => write.shardID);
            const failed = failures.map(write => write.shardID);
            throw new Error(`could not persist double spend on shards: ${failed.join(', ')} (updated shards: ${updated.join(', ') || 'none'})`,
                {cause: failures[0].error});
        }
        if (writes.length === 0) {
            throw new Error(`no stored copy of double-spend transaction ${transactionID}`);
        }

        return writes;
    }

    resetValidTransactionSpendingFromInvalidTransaction(transaction) {
        if (!transaction) {
            return Promise.resolve();
        }

        return database.applyShards(sharID => database.getRepository('transaction', sharID).listTransactionInput({
            '+`transaction`.status!'  : 3,
            '+`transaction`.is_stable': 1,
            'output_transaction_id'   : transaction.transaction_id
        })).then(inputs => {
            return new Promise(resolve => {
                async.eachSeries(_.uniq(_.map(inputs, i => i.transaction_id)), (transactionID, callback) => {
                    database.applyShards(shardID => database.getRepository('transaction', shardID).resetTransaction(transactionID, 'reset valid transaction spending from invalid transaction'))
                            .then(() => callback());
                }, () => resolve());
            });
        });
    }

    resetValidTransactionSpendingFromDoubleSpendTransaction(transaction) {
        if (!transaction) {
            return Promise.resolve();
        }

        return database.applyShards(sharID => database.getRepository('transaction', sharID).listTransactionInput({
            '+`transaction`.status!'  : 3,
            '+`transaction`.is_stable': 1,
            'output_transaction_id'   : transaction.transaction_id
        })).then(inputs => {
            return new Promise(resolve => {
                async.eachSeries(_.uniq(_.map(inputs, i => i.transaction_id)), (transactionID, callback) => {

                    database.applyShards(sharID => database.getRepository('transaction', sharID).listTransactionOutput({
                        'transaction_output.is_double_spend': 0,
                        'transaction_output.transaction_id' : transactionID
                    })).then(outputs => {
                        if (outputs.length === 0) {
                            return;
                        }

                        return database.applyShards(shardID => database.getRepository('transaction', shardID).resetTransaction(transactionID, 'reset valid transaction spending from double spend transaction'));

                    }).then(() => callback());

                }, () => resolve());
            });
        });
    }

    /**
     * invalidates a transaction the way a consensus that finds it invalid
     * does: stops its consensus round, marks it invalid in every shard, frees
     * the outputs it spent and sends the transactions spending its outputs
     * back to validation.
     *
     * the api starts before the wallet, which initializes the consensus once
     * its sync queues are up. before initialize() ran there is no consensus
     * state: the transaction is invalidated in the database only, which the
     * consensus reads when it starts.
     * @param transactionID
     * @return {Promise<Object>} the transaction; rejects with
     * transaction_not_found when no shard holds it
     */
    async invalidateTransaction(transactionID) {
        const transaction = await database.firstShards(shardID => database.getRepository('transaction', shardID).getTransactionObject(transactionID));
        if (!transaction) {
            return Promise.reject('transaction_not_found');
        }

        console.log('[wallet-transaction-consensus-status] invalidate transaction', transactionID,
            this._consensusRoundState ? 'on request' : 'on request, in the database only: the consensus has not started');
        return this._invalidateLoadedTransaction(transaction);
    }

    async _persistInvalidation(transactionID) {
        // Keep the failures even when applyShards discards a callback result.
        const failedShards = [];
        await database.applyShards(async shardID => {
            const repository = database.getRepository('transaction', shardID);
            try {
                await repository.invalidateTransaction(transactionID);
            }
            catch {
                failedShards.push(shardID);
            }
            finally {
                repository?.clearTransactionObjectCache(transactionID);
            }
        });
        if (failedShards.length > 0) {
            throw new Error(`could not persist transaction invalidation on shards: ${failedShards.join(', ')}`);
        }
    }

    async _invalidateLoadedTransaction(transaction) {
        const transactionID = transaction.transaction_id;
        // A manual flag is not a consensus outcome. Peers asking about this
        // payment, or any child, get an independently verified answer.
        this._consensusRejections?.delete(transactionID);
        this.invalidateValidationResult(transactionID);
        if (this._consensusRoundState) {
            const consensusData = this._consensusRoundState[transactionID];
            if (consensusData) {
                consensusData.active = false;
                consensusData.resolve?.();
            }
            this._transactionValidationRejected.add(transactionID);
            this.deleteTransactionFromCache(transactionID);
        }

        await this._persistInvalidation(transactionID);
        await this.resetInputsSpentByTransaction(transaction);
        await this.resetValidTransactionSpendingFromInvalidTransaction(transaction);
        if (this._consensusRoundState) {
            // A wallet update schedules validation, which requires initialized consensus state.
            wallet._checkIfWalletUpdate(new Set(_.map(transaction.transaction_output_list || [], o => o.address_key_identifier)));
        }
        wallet.notifyTransactionChanged([transaction], 'transaction_validation:invalid');
        return transaction;
    }

    async resetInputsSpentByTransaction(transaction, invalidSourceTransactionID) {
        if (!transaction) {
            return;
        }

        const resetWholeSource = config.CONSENSUS_VALIDATION_INPUT_TRANSACTION_RESET;
        const validationCutoff = Math.floor(Date.now() / 1000) - 10 * 60;
        const isOldAndValid = record => record.status !== 3 && record.is_stable === 1 &&
            Number.isInteger(record.stable_date) && record.stable_date < validationCutoff;
        const isValidOutput = output => output.status !== 3 && output.is_double_spend === 0;
        const isOtherLiveSpender = spender => spender.transaction_id !== transaction.transaction_id &&
            spender.status !== 3 &&
            !this._transactionValidationRejected?.has(spender.transaction_id) &&
            (spender.is_stable === 0 || spender.is_double_spend === 0);

        for (const input of transaction.transaction_input_list) {
            const {output_transaction_id: sourceID, output_position: outputPosition} = input;
            if (sourceID === invalidSourceTransactionID) {
                continue;
            }

            const sourceChecks = await database.applyShards(async shardID => {
                try {
                    const repository = database.getRepository('transaction', shardID);
                    const [source, outputs] = await Promise.all([
                        repository.getTransaction(sourceID),
                        repository.getTransactionOutputs(sourceID)
                    ]);
                    if (!source && outputs.length === 0) {
                        return [];
                    }

                    const inputOutput = outputs.find(output => output.output_position === outputPosition);
                    return [{
                        hasInputOutput: Boolean(inputOutput),
                        releaseBlocked: source?.status === 3 || Boolean(inputOutput && (!source || !isValidOutput(inputOutput))),
                        canResetSource: resetWholeSource && Boolean(source) && isOldAndValid(source) &&
                            outputs.every(output => isValidOutput(output) && isOldAndValid(output))
                    }];
                }
                catch {
                    // Leave the source untouched when its status cannot be checked.
                    return [{releaseBlocked: true}];
                }
            });
            if (sourceChecks.some(check => check.releaseBlocked) || !sourceChecks.some(check => check.hasInputOutput)) {
                continue;
            }

            const releaseBlockedBySpenders = await database.applyShards(async shardID => {
                try {
                    const repository = database.getRepository('transaction', shardID);
                    const spenders = await repository.listTransactionSpendingOutput(sourceID, outputPosition);
                    return [spenders.some(isOtherLiveSpender)];
                }
                catch {
                    // A failed lookup cannot establish that this was the only live spender.
                    return [true];
                }
            });
            if (releaseBlockedBySpenders.some(Boolean)) {
                continue;
            }

            const shouldResetWholeSource = sourceChecks.every(check => check.canResetSource);
            await database.applyShardZeroAndShardRepository('transaction', input.output_shard_id, repository =>
                (shouldResetWholeSource ?
                 repository.resetTransaction(sourceID) :
                 repository.updateTransactionOutput(sourceID, outputPosition, null))
                    .then(() => repository.clearTransactionObjectCache(sourceID)));
        }
        return transaction;
    }

    async doConsensusTransactionValidationWatchDog() {
        const now = Date.now();
        for (const [nodeID, slot] of Object.entries(this._transactionValidationState)) {
            if (now - slot.timestamp >= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX) {
                this._timeoutValidation(nodeID, slot);
            }
        }

        for (const [nodeID, waiter] of this._capacityWaiters) {
            if (waiter.expiresAt <= now) {
                this._capacityWaiters.delete(nodeID);
            }
        }
        // Forget old failures even when a peer disconnects before it can accept.
        const cutoff = now - MAX_VALIDATOR_RETRY_WAIT;
        for (const [nodeID, {retryAt}] of this._validatorBackoff) {
            if (retryAt <= cutoff) {
                this._validatorBackoff.delete(nodeID);
            }
        }

        // Decided rounds remain registered while committing and cleaning up.
        // They are no longer waiting for votes and must not time out again.
        // A paused first round keeps its original deadline and its votes.
        const rounds = Object.entries(this._consensusRoundState).filter(([, round]) => round.active || round.paused);
        const roundWait = config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX;
        // A transaction may disappear from the pending set through sync or
        // another payment's finalization without ever being selected again.
        for (const [id, expiresAt] of this._stalledTransactions) {
            if (!this._consensusRoundState[id] && now >= expiresAt) {
                this._stalledTransactions.delete(id);
            }
        }
        // Let an active follow-up round use its remaining time without treating
        // partial votes or split decisions as a completed transaction.
        const awaitingFollowUp = rounds.some(([id, round]) => round.active && round.consensus_round_count > 0 &&
            this._validationWatchDogState[id]?.timestamp > now - roundWait);
        if (this._lastTransactionValidatedTimestamp && now - this._lastTransactionValidatedTimestamp >= roundWait * 2 && !awaitingFollowUp) {
            for (const [transactionID, consensusData] of rounds) {
                this._logConsensusTimeout(transactionID, consensusData, 'network_restart');
                for (let consensusRoundResponseData of consensusData.consensus_round_response) {
                    for (let [nodeID, consensusNodeResponseData] of Object.entries(consensusRoundResponseData)) {
                        if (!consensusNodeResponseData.response) {
                            console.log(`[wallet-transaction-consensus] ${transactionID} was not validated on node ${nodeID} after ${Math.floor((Date.now() - consensusNodeResponseData.timestamp) / 1000)} seconds`);
                        }
                    }
                }
            }
            console.log(`[wallet-transaction-consensus] restarting network and consensus processes`);
            // A payment set aside stays set aside across this restart. The restart used to forget every wait
            // and every count of tries, so the wallet's oldest unanswerable payments were picked again each time and
            // nothing behind them was ever asked about. The rounds in flight got no verdict either: they are set aside
            // like any round the watchdog ends.
            for (const [transactionID, consensusData] of rounds) {
                if (consensusData.is_wallet_transaction) {
                    this._setAside(transactionID, 60 * 1000, true);
                }
            }
            const kept = {
                retryAt: this._transactionRetryValidation,
                attempt: this._transactionRetryAttempt,
                stalled: this._stalledTransactions
            };
            console.log('[wallet-transaction-consensus] set aside across the restart:', Object.keys(kept.retryAt).length);
            // reset internal state
            await network.stop();
            setTimeout(async() => {
                await network.initialize();
                this.clearState();
                this._transactionRetryValidation = kept.retryAt;
                this._transactionRetryAttempt    = kept.attempt;
                this._stalledTransactions        = kept.stalled;
            }, 5000);
            return;
        }

        for (const [transactionID, consensusData] of rounds) {
            if (this._validationWatchDogState[transactionID]) {
                if (now - this._validationWatchDogState[transactionID].timestamp >= roundWait) {
                    this._logConsensusTimeout(transactionID, consensusData, 'watchdog');
                    console.log('[wallet-transaction-consensus-watchdog] killed by watch dog txid: ', transactionID, ' - consensus round: ', consensusData.consensus_round_count);
                    // The early pause rules protect live votes. Once the deadline
                    // expires, even a near-complete or later round is a stalled retry.
                    if (consensusData.is_wallet_transaction) {
                        this._setAside(transactionID, 60 * 1000, true);
                    }
                    else {
                        this._transactionValidationRejected.add(transactionID);
                        this._rememberStall(transactionID, Math.max(now, this._transactionRetryValidation[transactionID] ?? 0));
                    }
                    consensusData.active = false;
                    consensusData.resolve?.();
                    delete this._consensusRoundState[transactionID];
                    delete this._validationWatchDogState[transactionID];
                    continue;
                }
            }
            else {
                this._validationWatchDogState[transactionID] = {timestamp: now + 60000};
            }

            if (consensusData.active && consensusData.requestPeerValidation) {
                const expired = this._expirePendingRequests(consensusData, now);
                this._logRoundProgress(transactionID, consensusData, now);
                if (expired || now - consensusData.timestamp >= VALIDATOR_REQUEST_WAIT) {
                    consensusData.timestamp = now;
                    consensusData.requestPeerValidation();
                }
            }
        }
    }

    _getActiveConsensusRoundTransactionIDs() {
        return _.keys(this._consensusRoundState).filter(transactionID => this._consensusRoundState[transactionID].active);
    }

    getActiveConsensusRoundCount() {
        return this._getActiveConsensusRoundTransactionIDs().length;
    }

    _getPendingTransactionExclusions(expire = true) {
        const now = Date.now();
        const excluded = new Set(Object.keys(this._consensusRoundState));
        for (const [id, incompleteWrite] of this._localRetries) {
            if (incompleteWrite) {
                excluded.add(id);
            }
        }
        // a payment set aside with a time to ask again comes back once that time has passed
        for (const transactionID of this._transactionValidationRejected) {
            const retryAt = this._transactionRetryValidation[transactionID];
            if (retryAt !== undefined && retryAt <= now) {
                if (expire) {
                    this._transactionValidationRejected.delete(transactionID);
                }
                continue;
            }
            excluded.add(transactionID);
        }
        for (const [transactionID, retryAt] of Object.entries(this._transactionRetryValidation)) {
            if (retryAt > now) {
                excluded.add(transactionID);
            }
        }
        return Array.from(excluded);
    }

    async _readPendingTransactionShards(readShard) {
        let failure;
        const rows = await database.applyShards(async shardID => {
            try {
                return await readShard(database.getRepository('transaction', shardID));
            }
            catch (error) {
                // applyShards normally treats a failed shard as an empty result.
                failure ??= new Error(`Pending transaction query failed on shard ${shardID}`, {cause: error});
                return [];
            }
        });
        if (failure) {
            console.log('[wallet-transaction-consensus-validation]', failure);
            throw failure;
        }
        return rows;
    }

    async _readWalletTransactions(reservations, excluded, settledInputsOnly = false) {
        const walletKeyIdentifier = wallet.defaultKeyIdentifier;
        const externalKeyIdentifiers = [...config.EXTERNAL_WALLET_KEY_IDENTIFIER];
        const prioritizeLocalWallet = config.CONSENSUS_VALIDATION_PRIORITIZE_LOCAL_WALLET;
        const readTransactionsForKeys = addressKeyIdentifiers => this._readPendingTransactionShards(async repository => {
            const candidates = [];
            for (const addressKeyIdentifier of addressKeyIdentifiers) {
                const transactions = await repository.getWalletUnstableTransactions(addressKeyIdentifier, excluded, settledInputsOnly);
                candidates.push(...transactions);
            }
            return candidates;
        });
        if (!prioritizeLocalWallet) {
            return readTransactionsForKeys([walletKeyIdentifier, ...externalKeyIdentifiers]);
        }

        const localTransactions = await readTransactionsForKeys([walletKeyIdentifier]);
        if (localTransactions.length > 0 || reservations !== this._validationReservations || externalKeyIdentifiers.length === 0) {
            return localTransactions;
        }
        return readTransactionsForKeys(externalKeyIdentifiers);
    }

    async _selectPendingTransaction(reservations) {
        console.log('[wallet-transaction-consensus-status] get wallet unstable transactions');
        // Keep one slot on the oldest work. Avoid spending every other slot
        // on its descendants when a payment with settled funding can run.
        // After a timeout give a settled payment one turn even when the
        // other slot is already on settled work. Then restore oldest-first.
        if (this._preferSettledAfterStall ||
            Object.values(this._consensusRoundState).some(round => round.active && !round.selectedForSettledInputs)) {
            this._preferSettledAfterStall = false;
            const ready = await this._findPendingTransaction(reservations, true, true);
            if (ready?.[0] || reservations !== this._validationReservations) {
                return ready;
            }
        }
        const selected = await this._findPendingTransaction(reservations, false);
        if (!selected?.[0] || !this._stalledTransactions.has(selected[0].transaction_id)) {
            return selected;
        }

        // One slot can always retry the oldest payment. When another stalled
        // first round occupies a slot, prefer new work for the remaining one.
        // If no alternative exists, use the retry instead of idling.
        const now = Date.now();
        const occupied = this._getActiveConsensusRoundTransactionIDs().some(id =>
            this._stalledTransactions.has(id) || this._isStalledFirstRound(this._consensusRoundState[id], now));
        if (!occupied) {
            return selected;
        }
        const alternative = await this._findPendingTransaction(reservations, true);
        return alternative?.[0] ? alternative : selected;
    }

    async _findPendingTransaction(reservations, freshOnly, settledInputsOnly = false) {
        // First seen first: a signed date is the sender's choice, so a
        // back-dated transaction must not jump the queue.
        const oldestTransaction = transactions => _.sortBy(transactions, ['create_date', 'transaction_date', 'transaction_id'])[0];

        const walletQueryStart = Date.now();
        let excluded = this._getPendingTransactionExclusions();
        if (freshOnly) {
            excluded = [...new Set([...excluded, ...this._stalledTransactions.keys()])];
        }
        // Read untried wallet payments first. The ordinary queue falls back
        // to eligible retries. The settled-input preference is for new work only.
        const tried = Object.keys(this._transactionRetryAttempt);
        const untried = tried.length ? [...new Set([...excluded, ...tried])] : excluded;
        let walletTransactions = await this._readWalletTransactions(reservations, untried, settledInputsOnly);
        if (reservations !== this._validationReservations) {
            return;
        }
        if (!walletTransactions.length && tried.length && !settledInputsOnly) {
            walletTransactions = await this._readWalletTransactions(reservations, excluded);
            if (reservations !== this._validationReservations) {
                return;
            }
        }

        if (!freshOnly && !walletTransactions.length && this._transactionValidationRejected.size &&
            wallet.defaultKeyIdentifier && Date.now() >= this._nextRejectedOutputCheck) {
            console.log('[wallet-transaction-consensus-validation] update rejected transaction using output status');
            const unstableOutputs = await this._readPendingTransactionShards(repository => repository.listTransactionOutput({
                address_key_identifier        : wallet.defaultKeyIdentifier,
                is_double_spend               : 0,
                'transaction_output.is_stable': 0,
                is_spent                      : 0
            }));
            if (reservations !== this._validationReservations) {
                return;
            }

            this._nextRejectedOutputCheck = Date.now() + 60000;
            let rejectionCleared = false;
            for (const {transaction_id} of unstableOutputs) {
                if (this._transactionValidationRejected.delete(transaction_id)) {
                    rejectionCleared = true;
                }
            }
            if (rejectionCleared) {
                excluded = this._getPendingTransactionExclusions();
                walletTransactions = await this._readWalletTransactions(reservations, excluded);
                if (reservations !== this._validationReservations) {
                    return;
                }
            }
        }

        console.log(`[wallet-transaction-consensus-validation] get wallet unstable transactions took ${Date.now() - walletQueryStart}ms and retrieved ${walletTransactions.length} candidates`);
        const pendingTransaction = oldestTransaction(walletTransactions);
        if (!pendingTransaction) {
            console.log('[wallet-transaction-consensus-validation] get all unstable transactions');
            const startTime = Date.now();
            const transactions = await this._readPendingTransactionShards(repository =>
                repository.findUnstableTransaction(settledInputsOnly ? untried : excluded, config.MODE_NODE_VALIDATION_FULL, settledInputsOnly));
            if (reservations !== this._validationReservations) {
                return;
            }
            console.log(`[wallet-transaction-consensus-validation] get unstable transactions took ${Date.now() - startTime}ms and retrieved ${transactions.length} candidates`);
            return [oldestTransaction(transactions), false, settledInputsOnly];
        }

        // Wallet keychain enrichment is local bookkeeping. Validate the
        // complete signed payment in _startConsensusRound even if keys are missing.
        return [pendingTransaction, true, settledInputsOnly];
    }

    _recordVoteProgress(transactionID, round) {
        round.lastVoteAt = Date.now();
        delete round.yieldTo;
        this._stalledTransactions.delete(transactionID);
    }

    _isStalledFirstRound(round, now) {
        if (round.consensus_round_count !== 0 || !round.requestPeerValidation) {
            return false;
        }
        const votes = firstRoundVotes(round);
        const timedOut = round.validatorExpired || round.roundStats?.validatorTimeouts > 0;
        if (votes) {
            // A busy validator pool can strand even 8/12 votes. Protect
            // rounds within priority range and require an actual validator
            // timeout before pausing a round beyond the first two votes.
            const since = Math.max(round.lastVoteAt ?? round.roundStartedAt, round.resumedAt ?? 0);
            const few = votes <= 2 && votes * 2 < config.CONSENSUS_ROUND_NODE_COUNT;
            const blocked = timedOut && config.CONSENSUS_ROUND_NODE_COUNT - votes > PRIORITY_VOTE_GAP;
            return now - since >= 2 * config.CONSENSUS_VALIDATION_WAIT_TIME_MAX && (few || blocked);
        }
        // A validator that exhausted its budget is evidence of slow work.
        // Admission delays alone still get two full windows to find peers.
        const windows = timedOut ? 1 : 2;
        return now - round.roundStartedAt >= windows * config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    }

    async _findHandoffTransaction(reservations, round) {
        // A round with substantial votes only yields to untried work with
        // settled funding. Apply the same test under the selection mutex.
        const requireSettled = firstRoundVotes(round) > 2;
        if (requireSettled || round.fundingBlocked) {
            const ready = await this._findPendingTransaction(reservations, true, true);
            if (requireSettled || ready?.[0] || reservations !== this._validationReservations) {
                return ready;
            }
        }
        return this._findPendingTransaction(reservations, true);
    }

    // Probe on the selection task, never block the watchdog on SQL.
    async _checkWalletBacklog(activeTransactionIDs) {
        const now = Date.now();
        if (this._walletBacklogCheck || now < this._nextWalletBacklogCheck ||
            activeTransactionIDs.length < config.CONSENSUS_VALIDATION_PARALLEL_PROCESS_MAX ||
            activeTransactionIDs.some(id => this._consensusRoundState[id].yieldTo)) {
            return;
        }
        const paused = this._pausedRound();
        const stalled = activeTransactionIDs.filter(id => {
            const round = this._consensusRoundState[id];
            // Keep at most one paused round. Zero-vote rounds can still
            // release a slot, including for the payment waiting to resume.
            return this._isStalledFirstRound(round, now) && (!paused || !round.lastVoteAt);
        });
        if (!stalled.length) {
            return;
        }
        const [id] = _.sortBy(stalled, [
            id => firstRoundVotes(this._consensusRoundState[id]),
            id => this._consensusRoundState[id].roundStartedAt
        ]);
        const round = this._consensusRoundState[id];
        this._nextWalletBacklogCheck = now + ROUND_PROGRESS_INTERVAL;
        // A payment may require a newer validator than the next one.
        // Permit a handoff even if no peer was eligible for this payment,
        // but don't rotate an offline wallet through its entire backlog.
        if (!network.registeredClients.length ||
            (!round.roundStats?.requests && !this._selectNodesForConsensusRound(1).length)) {
            return;
        }
        this._walletBacklogCheck = round;
        try {
            const waitingID = paused?.id ?? (await this._findHandoffTransaction(this._validationReservations, round))?.[0]?.transaction_id;
            if (this._consensusRoundState[id] !== round || !round.active || !this._isStalledFirstRound(round, Date.now())) {
                return;
            }
            if (waitingID) {
                round.yieldTo = waitingID;
                console.log('[wallet-transaction-consensus-status] draining stalled round', id, 'for', round.yieldTo);
                round.requestPeerValidation();
            }
        }
        catch (error) {
            console.log('[wallet-transaction-consensus-status] wallet backlog check failed', id);
        }
        finally {
            if (this._walletBacklogCheck === round) {
                this._walletBacklogCheck = null;
            }
        }
    }

    _yieldingWalletSlot(transactionID, round) {
        if (!round.yieldTo) {
            return false;
        }
        const replies = Object.values(round.consensus_round_response[round.consensus_round_count]);
        if (round.consensus_round_count !== 0 ||
            this.getActiveConsensusRoundCount() < config.CONSENSUS_VALIDATION_PARALLEL_PROCESS_MAX ||
            (!this._consensusRoundState[round.yieldTo]?.paused && this._getPendingTransactionExclusions().includes(round.yieldTo))) {
            delete round.yieldTo;
            return false;
        }
        // Stop refilling just this slot. Pending admissions and accepted
        // validators retain their normal deadlines and can still cast votes.
        if (replies.some(entry => !entry.response)) {
            return true;
        }
        if (replies.length) {
            // Leave the original promise, responses, peer exclusions and
            // watchdog in place. No votes ever move into a new attempt.
            round.active = false;
            round.paused = true;
            console.log('[wallet-transaction-consensus-status] paused stalled round', transactionID, 'votes', replies.length);
            this._scheduleValidation(this._validationReservations);
        }
        else {
            this._logConsensusTimeout(transactionID, round, 'wallet_backlog');
            round.active = false;
            this._setAside(transactionID, 60 * 1000, true);
            round.resolve();
        }
        return true;
    }

    _pausedRound() {
        for (const [id, round] of Object.entries(this._consensusRoundState)) {
            if (round.paused) {
                return {id, round};
            }
        }
    }

    _resumeRound({id, round}) {
        const now = Date.now();
        const started = this._validationWatchDogState[id]?.timestamp;
        if (!round.paused || this._consensusRoundState[id] !== round ||
            (started !== undefined && now - started >= config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX)) {
            return false;
        }
        delete round.paused;
        delete round.yieldTo;
        round.active = true;
        round.resumedAt = now;
        console.log('[wallet-transaction-consensus-status] resumed stalled round', id);
        return true;
    }

    _scheduleValidation(reservations) {
        setTimeout(() => {
            if (reservations === this._validationReservations) {
                this.doValidateTransaction();
            }
        }, 0);
    }

    async doValidateTransaction() {
        if (wallet.isGeneratingWalletAddresses) {
            console.log('[wallet-transaction-consensus-validation] wait for wallet address generation to finish');
            return;
        }

        // A state reset replaces the set and invalidates selections from before the reset.
        const reservations        = this._validationReservations;
        const activeTransactionIDs = this._getActiveConsensusRoundTransactionIDs();
        const limit                = config.CONSENSUS_VALIDATION_PARALLEL_PROCESS_MAX;
        if (activeTransactionIDs.length + reservations.size >= limit) {
            console.log('[wallet-transaction-consensus-validation] validation capacity reached', {
                limit,
                activeTransactionIDs,
                reservations: reservations.size
            });
            return this._checkWalletBacklog(activeTransactionIDs);
        }

        const reservation = Symbol();
        reservations.add(reservation);
        let transactionID;
        let consensusData;
        const prepareConsensusRound = async unlock => {
            let paused;
            try {
                if (reservations !== this._validationReservations) {
                    return;
                }

                // The first vacancy gives fresh work one turn. Recheck it
                // under the selection mutex in case it has already settled.
                // The next vacancy belongs to the original paused round.
                paused = this._pausedRound();
                if (paused && !paused.round.yieldTo) {
                    return;
                }
                const selection = paused ? await this._findHandoffTransaction(reservations, paused.round)
                                         : await this._selectPendingTransaction(reservations);
                if (!selection || reservations !== this._validationReservations) {
                    return;
                }

                const [transaction, isTransactionFundingWallet, selectedForSettledInputs] = selection;
                if (!transaction) {
                    console.log('[wallet-transaction-consensus-validation] no pending funds available for validation.');
                    if (!paused && reservations.size === 1 && this.getActiveConsensusRoundCount() === 0) {
                        this._lastTransactionValidatedTimestamp = undefined;
                    }
                    return;
                }

                transactionID = transaction.transaction_id;
                if (this._consensusRoundState[transactionID] || this._localRetries.get(transactionID) || this._transactionValidationRejected.has(transactionID) ||
                    this._transactionRetryValidation[transactionID] > Date.now()) {
                    console.log('[wallet-transaction-consensus-validation] transaction no longer eligible for validation', transactionID);
                    return;
                }

                if (!['0a0', '0b0', 'la0l', 'lb0l'].includes(transaction.version)) {
                    transaction.transaction_date = new Date(transaction.transaction_date * 1000);
                }
                else {
                    transaction.transaction_date = new Date(transaction.transaction_date);
                }

                console.log('[wallet-transaction-consensus-status] starting consensus round for ', transactionID);
                this._transactionRetryValidation[transactionID] = Date.now() + 60 * 1000;
                consensusData = {
                    selectedForSettledInputs,
                    is_wallet_transaction             : isTransactionFundingWallet,
                    consensus_round_validation_count  : 0,
                    consensus_round_invalid_count     : 0,
                    consensus_round_double_spend_count: 0,
                    consensus_round_not_found_count   : 0,
                    consensus_round_count             : 0,
                    consensus_round_response          : [{}],
                    consensus_round_node_discard      : new Set(),
                    timestamp                         : Date.now(),
                    active                            : true
                };
                // Publish the round before releasing the reservation and waking the next selection.
                this._consensusRoundState[transactionID] = consensusData;
                if (paused) {
                    delete paused.round.yieldTo;
                }
                return transaction;
            }
            finally {
                reservations.delete(reservation);
                // Resume even if the candidate disappeared, was deferred or
                // its database read failed. Claim the slot before unlocking.
                const resumed = !consensusData && paused && this._resumeRound(paused);
                unlock();
                if (resumed) {
                    paused.round.requestPeerValidation();
                }
            }
        };

        try {
            const pendingTransaction = await new Promise((resolve, reject) => {
                mutex.lock(['wallet-transaction-consensus-validation'], unlock => {
                    prepareConsensusRound(unlock).then(resolve, reject);
                });
            });

            if (!pendingTransaction || this._consensusRoundState[transactionID] !== consensusData) {
                return;
            }

            if (this._lastTransactionValidatedTimestamp === undefined && !network.hasOutboundConnectionsSlotAvailable()) {
                this._lastTransactionValidatedTimestamp = Date.now();
            }

            await this._startConsensusRound(transactionID);
            if (reservations !== this._validationReservations) {
                return;
            }
            if (!consensusData.locallyRejected) {
                await wallet._checkIfWalletUpdate(new Set(_.map(pendingTransaction.transaction_output_list, output => output.address_key_identifier)));
            }
            if (this._consensusRoundState[transactionID] === consensusData) {
                delete this._validationPrepareState[transactionID];
            }
            this._scheduleValidation(reservations);
        }
        catch {
            reservations.delete(reservation);
        }
        finally {
            if (consensusData && this._consensusRoundState[transactionID] === consensusData) {
                delete this._consensusRoundState[transactionID];
                delete this._validationWatchDogState[transactionID];
            }
        }
    }

}


export default new WalletTransactionConsensus();
