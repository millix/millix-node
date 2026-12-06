import {EventEmitter} from 'events';
import Queue from 'better-queue';

export class WalletSyncCancellation extends EventEmitter {
    constructor() {
        super();
        this.aborted = false;
    }

    abort() {
        if (this.aborted) return;
        this.aborted = true;
        this.emit('abort');
    }

    wait(milliseconds) {
        if (this.aborted) return Promise.resolve();
        return new Promise(resolve => {
            const finish = () => {
                clearTimeout(timer);
                this.removeListener('abort', finish);
                resolve();
            };
            const timer = setTimeout(finish, milliseconds);
            this.once('abort', finish);
        });
    }
}

// Keep bulk admissions and the queue's live read/merge/write path in order.
// The consumer still takes and releases jobs through better-queue.
export default class WalletSyncQueue extends Queue {
    constructor(process, options, signal) {
        super(process, options);
        this.signal = signal;
        this.admissions = Promise.resolve();
        this.ready = new Promise(resolve => {
            const abort = () => resolve(false);
            signal.once('abort', abort);
            this._store.ready.then(ready => {
                signal.removeListener('abort', abort);
                resolve(ready);
            });
        });
    }

    _admit(write) {
        const admission = this.admissions.then(async () => {
            if (!this.signal.aborted && await this.ready && !this.signal.aborted) {
                return write();
            }
            return 0;
        });
        this.admissions = admission.catch(() => {});
        return admission;
    }

    _queueTask(id, task, ticket) {
        if (!this.signal.aborted) super._queueTask(id, task, ticket);
    }

    enqueue(task) {
        return this._admit(() => new Promise((resolve, reject) => {
            const id = task[this.id];
            const abort = () => resolve(0);
            this.signal.once('abort', abort);
            this.push(task)
                .once('queued', () => {
                    this.signal.removeListener('abort', abort);
                    delete this._tickets[id];
                    delete this._queuedTime[id];
                    delete this._retries[id];
                    resolve(1);
                })
                .once('failed', error => {
                    this.signal.removeListener('abort', abort);
                    reject(new Error(String(error)));
                });
        }));
    }

    enqueueBatch(tasks) {
        if (!tasks.length) return Promise.resolve(0);
        return this._admit(() => new Promise((resolve, reject) => {
            const jobs = tasks.map(task => ({id: task[this.id], task, priority: task.priority || 0}));
            this._store.putTasksIfAbsent(jobs, (error, inserted) => {
                if (error) return reject(error);
                if (inserted && !this.signal.aborted) {
                    this.length += inserted;
                    this._queuedPeak = Math.max(this._queuedPeak, this.length);
                    this._calledDrain = false;
                    this._calledEmpty = false;
                    this._hasMore = true;
                    this._processNextAfterTimeout();
                }
                resolve(inserted);
            });
        }));
    }

    async existingIDs(ids) {
        if (!await this.ready || this.signal.aborted) return [];
        return new Promise((resolve, reject) => {
            this._store.getExistingTaskIDs(ids, (error, rows) =>
                error ? reject(error) : resolve(rows.map(row => row.id)));
        });
    }

    async getTask(id) {
        if (!await this.ready || this.signal.aborted) return undefined;
        return new Promise((resolve, reject) => {
            this._store.getTask(id, (error, task) => error ? reject(error) : resolve(task));
        });
    }
}
