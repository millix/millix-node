import database from '../../database/database';
import {SHARD_ZERO_NAME} from '../config/config';
import console from '../console';

const PAGE_SIZE = 5000;
const PAGES_PER_RUN = 6;
// findings logged one by one in each pass; the rest are only counted
const LOGGED_MAX = 50;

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
            this._passes.set(id, {cursor: '', pages: 0, conflicts: 0, misdated: 0, logged: 0, started_at: Date.now()});
        }
        return this._passes.get(id);
    }

    _log(pass, id, message, finding) {
        if (pass.logged < LOGGED_MAX) {
            pass.logged++;
            console.log(`[ledger-audit] ${message}`, id, JSON.stringify(finding));
        }
    }

    async _doLedgerAudit({pages = PAGES_PER_RUN, pageSize = PAGE_SIZE} = {}) {
        for (const {id, repository, withShardZero} of this._targets()) {
            const pass = this._pass(id);
            try {
                for (let page = 0; page < pages; page++) {
                    const {next, conflicts, misdated} = await repository.auditSpendPage(pass.cursor, pageSize, withShardZero);
                    pass.pages++;
                    pass.conflicts += conflicts.length;
                    pass.misdated += misdated.length;
                    conflicts.forEach(conflict => this._log(pass, id, 'output spent by more than one final transaction', conflict));
                    misdated.forEach(input => this._log(pass, id, 'input date is not the date of its source', input));
                    if (next === null) {
                        const report = {
                            pages      : pass.pages,
                            conflicts  : pass.conflicts,
                            misdated   : pass.misdated,
                            started_at : pass.started_at,
                            finished_at: Date.now()
                        };
                        this._reports.set(id, report);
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
