import database from '../../database/database';
import {SHARD_ZERO_NAME} from '../config/config';
import console from '../console';
import {finalConflictPlan} from './spend-rules';
import walletTransactionConsensus from './wallet-transaction-consensus';

const PAGE_SIZE = 5000;
const PAGES_PER_RUN = 6;
// findings logged one by one in each pass; the rest are only counted
const LOGGED_MAX = 50;
// doubly spent outputs kept with their cleanup plan in each pass's report
const PLAN_MAX = 1000;

/**
 * Looks for the two traces of a late double spend (see
 * test/consensus-late-spend.test.js): an output that two final transactions
 * both spend, and an input that claims a date other than the real date of
 * the output it spends. It never changes the ledger.
 *
 * Each run reads a few pages of each shard and picks up where the last run
 * stopped. A shard that reaches shard zero covers shard zero's spends too;
 * shard zero is read on its own only when no shard reaches it. It logs the
 * first findings of a pass, then a summary when the pass ends.
 *
 * Each doubly spent output comes with a plan: the spend to keep and the
 * spends to invalidate (spend-rules finalConflictPlan), or none when this
 * node saw no spend of it in time. Invalidating is left to the operator.
 */
export class LedgerAudit {
    constructor() {
        this._passes = new Map();
        this._reports = new Map();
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
    // this node, the spend to keep and the spends to invalidate
    async _plan(conflict) {
        const standing = await walletTransactionConsensus._readSpendStanding(conflict.transaction_id_list);
        const spends = conflict.transaction_id_list.map(transactionID => ({transactionID, ...standing.get(transactionID)}));
        // a spend with no stored date counts as late
        const plan = finalConflictPlan(spends.map(({transactionID, date, firstSeen}) => ({
            transactionID,
            time: date === null ? NaN : date * 1000,
            firstSeen
        })));
        return {
            ...conflict,
            spender_list: spends.map(({transactionID, date, firstSeen}) => ({
                transaction_id  : transactionID,
                transaction_date: date,
                first_seen      : firstSeen
            })),
            keep        : plan?.keep ?? null,
            invalidate  : plan?.invalidate ?? []
        };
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
                    plans.forEach(plan => this._log(pass, id, 'output spent by more than one final transaction', plan));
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
    }
}

export default new LedgerAudit();
