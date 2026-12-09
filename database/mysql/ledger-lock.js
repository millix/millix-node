// The order of the enterprise version's writers inside the node.
//
// On SQLite one mutex lets one transaction be stored at a time (core/mutex,
// 'transaction_<shard>'). On MySQL the server takes many writers, so that
// mutex gives way to this lock, which keeps apart only what has to be kept
// apart. A holder names keys, each held alone (exclusive) or with others
// (shared); two holders wait for each other only when they name the same
// key and one of them wants it alone. Waiters are served in the order they
// came, and nobody passes a waiter it would have to wait for.
//
// It orders the writers of one node, which is all a ledger database has. The
// rows themselves are kept right by the server (scripts/mysql/procedure.sql):
// this lock only spares it the work of ending one of two writers that wait
// for each other.

// how far down the line a release looks for waiters it can let go
const SCAN_MAX = 512;

export class LedgerLock {
    constructor() {
        // key → {shared: holders that share it, exclusive: held alone}
        this.held    = new Map();
        this.waiting = [];
    }

    _isFree(key, alone) {
        const state = this.held.get(key);
        return !state || (!alone && !state.exclusive);
    }

    _canStart(entry, ahead) {
        for (const key of entry.exclusive) {
            if (!this._isFree(key, true) || ahead.shared.has(key) || ahead.exclusive.has(key)) {
                return false;
            }
        }
        for (const key of entry.shared) {
            if (!this._isFree(key, false) || ahead.exclusive.has(key)) {
                return false;
            }
        }
        return true;
    }

    _start(entry) {
        for (const key of entry.exclusive) {
            this.held.set(key, {
                shared   : 0,
                exclusive: true
            });
        }
        for (const key of entry.shared) {
            const state = this.held.get(key);
            if (state) {
                state.shared++;
            }
            else {
                this.held.set(key, {
                    shared   : 1,
                    exclusive: false
                });
            }
        }
        let released = false;
        entry.resolve(() => {
            if (released) {
                return;
            }
            released = true;
            for (const key of entry.exclusive) {
                this.held.delete(key);
            }
            for (const key of entry.shared) {
                const state = this.held.get(key);
                if (state && --state.shared <= 0) {
                    this.held.delete(key);
                }
            }
            this._next();
        });
    }

    _next() {
        const ahead = {
            shared   : new Set(),
            exclusive: new Set()
        };
        for (let i = 0; i < this.waiting.length && i < SCAN_MAX; i++) {
            const entry = this.waiting[i];
            if (this._canStart(entry, ahead)) {
                this.waiting.splice(i, 1);
                i--;
                this._start(entry);
            }
            else {
                entry.shared.forEach(key => ahead.shared.add(key));
                entry.exclusive.forEach(key => ahead.exclusive.add(key));
            }
        }
    }

    /**
     * resolves, once the keys are free, a function that gives them back
     * @param exclusive keys held alone
     * @param shared keys held with others that share them
     */
    acquire({exclusive = [], shared = []}) {
        const alone = new Set(exclusive);
        const entry = {
            exclusive: alone,
            shared   : new Set(shared.filter(key => !alone.has(key)))
        };
        return new Promise(resolve => {
            entry.resolve = resolve;
            if (this.waiting.length < SCAN_MAX) {
                // it starts at once unless a holder, or a waiter that came
                // before it, is in its way
                const ahead = {
                    shared   : new Set(),
                    exclusive: new Set()
                };
                for (const waiter of this.waiting) {
                    waiter.shared.forEach(key => ahead.shared.add(key));
                    waiter.exclusive.forEach(key => ahead.exclusive.add(key));
                }
                if (this._canStart(entry, ahead)) {
                    return this._start(entry);
                }
            }
            this.waiting.push(entry);
        });
    }

    get waitingCount() {
        return this.waiting.length;
    }
}

export default new LedgerLock();
