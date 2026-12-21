import database from '../../database/database';
import config, {SHARD_ZERO_NAME} from '../config/config';
import console from '../console';
import _ from 'lodash';
import {finalConflictPlan} from './spend-rules';
import walletTransactionConsensus from './wallet-transaction-consensus';

const PAGE_SIZE = 5000;
const PAGES_PER_RUN = 6;
// findings logged one by one in each pass; the rest are only counted
const LOGGED_MAX = 50;
// doubly spent outputs kept with their cleanup plan in each pass's report
const PLAN_MAX = 1000;
// outputs waiting to be settled (_resolveQueued); the rest wait for the next pass
const RESOLVE_QUEUE_MAX = 1000;

/**
 * Looks for the two traces of a late double spend (see
 * test/consensus-late-spend.test.js): an output that two final transactions
 * both spend, or one final transaction and a spend dated before it that is
 * not final here, and an input that claims a date other than the real date
 * of the output it spends.
 *
 * Each run reads a few pages of each shard and picks up where the last run
 * stopped. A shard that reaches shard zero covers shard zero's spends too;
 * shard zero is read on its own only when no shard reaches it. It logs the
 * first findings of a pass, then a summary when the pass ends.
 *
 * Each such output comes with a plan: the spend to keep and the spends to
 * invalidate (spend-rules finalConflictPlan), or none when this node saw no
 * spend of it in time. With LEDGER_AUDIT_RESOLVE on, each output with a plan
 * is settled again (walletTransactionConsensus.resolveOutput): the first
 * spend in the rules' order that validates with finality here set aside
 * goes to a peer vote, and on a valid vote the final spends it beats give
 * way. The votes are listed in the report (resolution_list). An output with
 * no plan is only reported; invalidate_transaction is left to the operator.
 */
export class LedgerAudit {
    constructor() {
        this._passes = new Map();
        this._reports = new Map();
        // outputs to settle again, by output, oldest first
        this._queue = new Map();
    }

    // the last completed pass of each shard
    getReport() {
        return Object.fromEntries(this._reports);
    }

    // how far the pass under way on each shard has come
    getProgress() {
        return Object.fromEntries([...this._passes].map(([id, pass]) => [id, {
            pages     : pass.pages,
            conflicts : pass.conflicts,
            undecided : pass.undecided,
            misdated  : pass.misdated,
            started_at: pass.started_at
        }]));
    }

    _targets() {
        const targets = Object.keys(database.shards || {})
                              .filter(id => id !== SHARD_ZERO_NAME)
                              .map(id => ({id, repository: database.getRepository('transaction', id)}))
                              .filter(target => target.repository)
                              .map(target => ({...target, withShardZero: !!target.repository.database?.shardZero}));
        if (!targets.some(target => target.withShardZero)) {
            const repository = database.getRepository('transaction', SHARD_ZERO_NAME);
            if (repository) {
                targets.unshift({id: SHARD_ZERO_NAME, repository, withShardZero: false});
            }
        }
        return targets;
    }

    _pass(id) {
        if (!this._passes.has(id)) {
            this._passes.set(id, {cursor: '', pages: 0, conflicts: 0, undecided: 0, misdated: 0, logged: 0, plans: [], started_at: Date.now()});
        }
        return this._passes.get(id);
    }

    _log(pass, id, message, finding) {
        if (pass.logged < LOGGED_MAX) {
            pass.logged++;
            console.log(`[ledger-audit] ${message}`, id, JSON.stringify(finding));
        }
    }

    // the conflict with each spender's signed date and first-seen time on
    // this node, the spend to keep and the spends to invalidate. A spend not
    // final here counts only when dated before a final one: one dated after
    // them all ranks after them anyway.
    async _plan(conflict) {
        const finals = conflict.transaction_id_list;
        const others = (conflict.contender_id_list || []).filter(id => !finals.includes(id));
        const standing = await walletTransactionConsensus._readSpendStanding([...finals, ...others]);
        const latest = Math.max(...finals.map(id => standing.get(id).date ?? -Infinity));
        const contenders = others.filter(id => standing.get(id).date !== null && standing.get(id).date < latest);
        const spends = [...finals, ...contenders].map(transactionID => ({transactionID, ...standing.get(transactionID)}));
        // a spend with no stored date counts as late
        const plan = finalConflictPlan(spends.map(({transactionID, date, firstSeen}) => ({
            transactionID,
            time: date === null ? NaN : date * 1000,
            firstSeen
        })));
        return {
            ...conflict,
            contender_id_list: contenders,
            spender_list: spends.map(({transactionID, date, firstSeen}) => ({
                transaction_id  : transactionID,
                transaction_date: date,
                first_seen      : firstSeen
            })),
            keep        : plan?.keep ?? null,
            invalidate  : plan?.invalidate ?? []
        };
    }

    // a plan this node's ledger disagrees with: another final spend, or a
    // spend to keep that is not final here
    _needsResolution(plan) {
        return plan.keep !== null && (plan.transaction_id_list.length > 1 || !plan.transaction_id_list.includes(plan.keep));
    }

    _enqueue(plan) {
        const key = `${plan.output_transaction_id}_${plan.output_position}`;
        if (config.LEDGER_AUDIT_RESOLVE && this._needsResolution(plan) && !this._queue.has(key) && this._queue.size < RESOLVE_QUEUE_MAX) {
            this._queue.set(key, _.pick(plan, ['output_transaction_id', 'output_position']));
        }
    }

    // Settles the queued outputs again (walletTransactionConsensus
    // .resolveOutput), in order, within timeLimit and while fewer than
    // LEDGER_AUDIT_RESOLVE_MAX votes are under way. What is left waits for
    // the next run.
    async _resolveQueued({timeLimit = config.CONSENSUS_VALIDATION_WAIT_TIME_MAX} = {}) {
        if (!config.LEDGER_AUDIT_RESOLVE || !walletTransactionConsensus._consensusRoundState) {
            return;
        }
        const timing = {proxyTimeStart: Date.now(), proxyTimeLimit: timeLimit};
        const verdicts = new Map();
        for (const [key, output] of this._queue) {
            if (Date.now() - timing.proxyTimeStart >= timeLimit) {
                return;
            }
            let settlement;
            try {
                settlement = await walletTransactionConsensus.resolveOutput(output, {reason: 'ledger_audit', verdicts, timing});
            }
            catch (error) {
                console.error('[ledger-audit] could not settle an output', key, error);
                this._queue.delete(key);
                continue;
            }
            // out of time before a verdict: again on the next run
            if (settlement.undecided && Date.now() - timing.proxyTimeStart >= timeLimit) {
                return;
            }
            if (['busy', 'not_ready', 'disabled'].includes(settlement.outcome)) {
                return;
            }
            // a round of the winner is under way: again on the next run
            if (settlement.outcome === 'in_round') {
                continue;
            }
            this._queue.delete(key);
            if (settlement.needed) {
                console.log('[ledger-audit] output settled again', key, JSON.stringify(_.pick(settlement, ['winner', 'outcome'])));
            }
        }
    }

    // the spend rules winners sent to a peer vote this run, and the outputs
    // still waiting to be settled
    getResolution() {
        return {resolution_list: walletTransactionConsensus.getRedecisionList(), resolution_queue: this._queue.size};
    }

    async _doLedgerAudit({pages = PAGES_PER_RUN, pageSize = PAGE_SIZE} = {}) {
        for (const {id, repository, withShardZero} of this._targets()) {
            const pass = this._pass(id);
            try {
                for (let page = 0; page < pages; page++) {
                    const {next, conflicts, misdated} = await repository.auditSpendPage(pass.cursor, pageSize, withShardZero);
                    const plans = [];
                    for (const conflict of conflicts) {
                        plans.push(await this._plan(conflict));
                    }
                    pass.pages++;
                    pass.conflicts += conflicts.length;
                    pass.undecided += plans.filter(plan => plan.keep === null).length;
                    pass.misdated += misdated.length;
                    pass.plans.push(...plans.slice(0, PLAN_MAX - pass.plans.length));
                    plans.forEach(plan => {
                        this._log(pass, id, plan.transaction_id_list.length > 1 ? 'output spent by more than one final transaction'
                                                                                 : 'output spent by a final transaction and an earlier spend', plan);
                        this._enqueue(plan);
                    });
                    misdated.forEach(input => this._log(pass, id, 'input date is not the date of its source', input));
                    if (next === null) {
                        const report = {
                            pages      : pass.pages,
                            conflicts  : pass.conflicts,
                            undecided  : pass.undecided,
                            misdated   : pass.misdated,
                            started_at : pass.started_at,
                            finished_at: Date.now()
                        };
                        // the plans are in the report, not the summary line
                        this._reports.set(id, {...report, plan_list: pass.plans});
                        this._passes.delete(id);
                        console.log('[ledger-audit] pass complete', id, JSON.stringify(report));
                        break;
                    }
                    pass.cursor = next;
                }
            }
            catch (error) {
                // The next run retries the same page.
                console.error('[ledger-audit] page failed', id, error);
            }
        }
        await this._resolveQueued();
    }
}

export default new LedgerAudit();
