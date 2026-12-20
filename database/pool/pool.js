import {Worker} from 'worker_threads';
import os from 'os';
import path from 'path';
import {performance} from 'perf_hooks';
import {describeOperation} from './sqlite-operation';
import WriteRevision from '../write-revision';

const WRITE_WAIT_WARN_MS = 250;
const SLOW_OPERATION_MS = 1000;
const LOG_INTERVAL_MS = 5000;
const RUNNING_REPEAT_MS = 30000;
const BACKGROUND_READ_GRACE_MS = 50;

function isRead(type, sql) {
    // get/all can execute writes with RETURNING, including after a CTE.
    // Route ambiguous statements to the writer.
    return (type === 'get' || type === 'all') &&
        (/^\s*SELECT\b/i.test(sql) || (/^\s*WITH\b/i.test(sql) && !/\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i.test(sql)));
}

export class Pool {
    static WORKER_MAX = 32;

    constructor(databaseFolder, databaseName, initScriptFile, size) {
        this.initialized    = false;
        this.closed         = false;
        this.databaseFolder = databaseFolder;
        this.databaseName   = databaseName;
        this.initScriptFile = initScriptFile;
        this.workerList     = [];
        this.queue          = [];
        this.size           = size || Math.min(os.cpus().length, Pool.WORKER_MAX);
        this.writeQueue     = this.size === 1 ? this.queue : [];
        this.attachments    = [];
        this.lastQueueLog   = -Infinity;
        this.lastSlowLog    = {writer: -Infinity, reader: -Infinity};
        this.jobNumber      = 0;
        this._writes        = new WriteRevision();
    }

    get writeRevision() {
        return this._writes.current;
    }

    initialize() {
        if (!this.initialized) {
            this.initialized = true;
            this.opening = this._open();
        }
        return this.opening;
    }

    async _open() {
        // Only the first connection may need to create the database.
        try {
            for (let i = 0; i < this.size; i++) {
                await this._createWorker(i);
            }
            // One sampler per pool, independent of the number of queries.
            // A stalled worker cannot report its own progress.
            this.slowTimer = setInterval(() => {
                for (const worker of this.workerList) {
                    if (worker?.job) {
                        this._logSlowOperation(worker, 'running');
                    }
                }
            }, SLOW_OPERATION_MS);
            this.slowTimer.unref();
            this.drainQueue();
        }
        catch (error) {
            this._fail(error);
            throw error;
        }
    }

    _getParameterAndCallback(...parameters) {
        if (parameters.length === 1) {
            return {
                callback  : parameters[0],
                parameters: undefined
            };
        }
        else {
            return {
                callback  : parameters[1],
                parameters: parameters[0]
            };
        }
    }

    _execSQL(type, job, ...data) {
        const {
                  callback,
                  parameters
              } = this._getParameterAndCallback(...data);

        if (this.initialized === false || this.closed === true) {
            return callback({
                error  : 'database_closed',
                message: 'database closed'
            });
        }
        job.parameters = parameters;
        this._addJob(type, job).then(result => callback(null, result.data), callback);
    }

    all(sql, ...parameters) {
        this._execSQL('all', {sql}, ...parameters);
    }

    allBackground(sql, ...parameters) {
        this._execSQL('all', {sql, background: true}, ...parameters);
    }

    get(sql, ...parameters) {
        this._execSQL('get', {sql}, ...parameters);
    }

    run(sql, ...parameters) {
        this._execSQL('run', {sql}, ...parameters);
    }

    exec(sql, ...parameters) {
        this._execSQL('exec', {sql}, ...parameters);
    }

    runTransaction(statements, {deferLock = false} = {}) {
        return new Promise((resolve, reject) => {
            this._execSQL('transaction', {deferLock}, statements, (error, changes) => error ? reject(error) : resolve(changes));
        });
    }

    serialize(callback) {
        callback();
    }

    close(callback) {
        if (!this.closed) {
            this.closed = true;
            this.closing = this.initialized ? this._addJob('close', {}) : Promise.resolve();
        }
        Promise.resolve(this.closing).then(() => callback(), callback);
    }

    _addJob(type, data) {
        const read = isRead(type, data.sql);
        const enqueue = () => new Promise((resolve, reject) => {
            const job = {
                resolve, reject, message: {type, data}, id: ++this.jobNumber,
                read, queuedAt: performance.now()
            };
            if (job.read) {
                job.background = data.background;
                this.queue.push(job);
            }
            else {
                // Attachments are connection-local. Place a barrier in both
                // queues so changes and shutdown wait for all preceding work.
                job.broadcast = type === 'close' || ((type === 'run' || type === 'exec') &&
                    /^\s*(?:ATTACH|DETACH)\b[^;]*;?\s*$/i.test(data.sql));
                if (job.broadcast && this.size > 1) {
                    this.queue.push(job);
                }
                this.writeQueue.push(job);
            }
            this.drainQueue();
        });
        return read ? enqueue() : this._writes.track(enqueue);
    }

    drainQueue() {
        if (this.broadcasting || this.workerList.length < this.size || this.workerList.includes(null)) {
            return;
        }

        // Connection zero owns all writes, including the complete transaction
        // through COMMIT or ROLLBACK. Other connections can read during writes.
        // On a single connection both queues are the same FIFO.
        const writer = this.workerList[0];
        const next = this.writeQueue[0];
        if (next?.broadcast && next === this.queue[0] && this.workerList.every(worker => !worker.job)) {
            this.writeQueue.shift();
            if (this.size > 1) {
                this.queue.shift();
            }
            this.broadcasting = true;
            this._broadcast(next.message).then(next.resolve, next.reject).finally(() => {
                this.broadcasting = false;
                this.drainQueue();
            });
            return;
        }

        if (next && !next.broadcast && !writer.job) {
            this._dispatch(writer, this.writeQueue.shift());
        }
        // Prefer readers, but don't waste the writer connection when idle.
        for (let i = this.size - 1; i >= 0 && this.queue.length && !this.queue[0].broadcast; i--) {
            const worker = this.workerList[i];
            if (!worker.job) {
                const job = this._nextRead(i);
                if (!job) break;
                this._dispatch(worker, job);
            }
        }
    }

    _nextRead(index) {
        const head = this.queue[0];
        if (!head.background) {
            return this.queue.shift();
        }

        // A single-worker pool drains its shared FIFO above. On larger
        // pools keep scans off the writer and run just one page at a time.
        const available = index !== 0 && !this.workerList.some(worker => worker.job?.background);
        const grace = BACKGROUND_READ_GRACE_MS - (performance.now() - head.queuedAt);
        if (!available || grace > 0) {
            // Stop at the first ATTACH, DETACH or close barrier.
            const next = this.queue.findIndex(job => !job.background);
            if (next > 0 && this.queue[next].read) {
                return this.queue.splice(next, 1)[0];
            }
            if (!available) return;

            // Even with idle readers, avoid competing for disk during a
            // burst of validation reads. Continuous traffic must still let
            // a page through once the grace period expires.
            if (this.workerList.some(worker => worker.job?.read)) {
                this.backgroundTimer ??= setTimeout(() => {
                    this.backgroundTimer = undefined;
                    this.drainQueue();
                }, Math.ceil(grace));
                return;
            }
        }
        clearTimeout(this.backgroundTimer);
        this.backgroundTimer = undefined;
        return this.queue.shift();
    }

    // Measure connection occupancy from dispatch through the worker reply.
    // This includes worker and message delays. Queue time is separate.
    _logSlowOperation(worker, state, error, workerMs) {
        const job = worker.job;
        if (job?.startedAt === undefined) {
            return;
        }
        const now = performance.now();
        const executionMs = Math.round(now - job.startedAt);
        // Worker errors can lose their code during structured cloning.
        // Keep the operation and job number for each unrecovered lock,
        // even when a different slow statement used the normal log slot.
        const code = error?.code || error?.message?.split(':', 1)[0];
        const locked = code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED';
        if (!locked && executionMs < SLOW_OPERATION_MS) {
            return;
        }
        const role = worker === this.workerList[0] ? 'writer' : 'reader';
        // Reader bursts must not hide a blocked writer. Always close out a
        // previously reported job, even if the last running sample was recent.
        if (state === 'running' && job.reportedAt !== undefined && now - job.reportedAt < RUNNING_REPEAT_MS) {
            return;
        }
        if (!locked && (state === 'running' || job.reportedAt === undefined) && now - this.lastSlowLog[role] < LOG_INTERVAL_MS) {
            return;
        }
        job.reportedAt = this.lastSlowLog[role] = now;
        console.warn('[pool-worker] sqlite slow operation', {
            database: path.basename(this.databaseName), job: job.id, role, state, ...(locked ? {code} : {}),
            ...describeOperation(job.message), waitMs: job.waitMs, executionMs,
            ...(workerMs !== undefined && {workerMs}),
            pendingWrites: this.size === 1 ? this.queue.filter(item => !item.read).length : this.writeQueue.length
        });
    }

    _dispatch(worker, job) {
        if (job.queuedAt !== undefined) {
            job.startedAt = performance.now();
            job.waitMs = Math.round(job.startedAt - job.queuedAt);
            if (!job.read && job.waitMs >= WRITE_WAIT_WARN_MS && job.startedAt - this.lastQueueLog >= LOG_INTERVAL_MS) {
                this.lastQueueLog = job.startedAt;
                console.warn('[pool-worker] sqlite write queue', {
                    database: path.basename(this.databaseName), job: job.id, ...describeOperation(job.message),
                    waitMs: job.waitMs, pending: this.writeQueue.length
                });
            }
        }
        worker.job = job;
        worker.closing = job.message.type === 'close';
        try {
            worker.postMessage(job.message);
        }
        catch (error) {
            worker.job = null;
            job.reject(error);
            queueMicrotask(() => this.drainQueue());
        }
    }

    _sendJobToWorker(worker, message) {
        return new Promise((resolve, reject) => this._dispatch(worker, {message, resolve, reject}));
    }

    async _broadcast(message) {
        const results = await Promise.allSettled(this.workerList.map(worker => this._sendJobToWorker(worker, message)));
        const failure = results.find(result => result.status === 'rejected');
        if (message.type === 'close') {
            clearInterval(this.slowTimer);
            this.workerList = [];
        }
        else if (!failure) {
            this.attachments.push(message);
        }
        else if (results.some(result => result.status === 'fulfilled')) {
            // A partial ATTACH leaves workers with different schemas. Do not
            // serve further reads or writes on that pool.
            this._fail(failure.reason);
        }
        if (failure) {
            throw failure.reason;
        }
        return {};
    }

    _fail(error) {
        clearInterval(this.slowTimer);
        clearTimeout(this.backgroundTimer);
        this.failure = error;
        this.closed = true;
        for (const job of new Set([...this.queue, ...this.writeQueue])) {
            job.reject(error);
        }
        this.queue.length = this.writeQueue.length = 0;
        for (const worker of this.workerList) {
            worker?.terminate();
        }
        this.workerList = [];
    }

    async _createWorker(index) {
        const worker = new Worker(new URL("./worker.mjs", import.meta.url));
        let error;
        worker
            .on('message', result => {
                const job = worker.job;
                this._logSlowOperation(worker, result.err ? 'failed' : 'completed', result.err, result.workerMs);
                worker.job = null;
                if (result.err) {
                    job.reject(result.err);
                }
                else {
                    job.resolve(result);
                }
                this.drainQueue();
            })
            .on('error', err => {
                error = err;
            })
            .on('exit', code => {
                this._logSlowOperation(worker, 'aborted');
                worker.job?.reject(error || new Error(`SQLite worker exited with code ${code}`));
                if (this.workerList[index] !== worker || worker.closing) {
                    return;
                }
                // Never replay the in-flight job. Reopen the same worker slot
                // and restore its shard attachments before taking new work.
                this.workerList[index] = null;
                this._createWorker(index).then(() => this.drainQueue(), err => this._fail(err));
            });

        try {
            await this._sendJobToWorker(worker, {
                type: 'init',
                data: {
                    database_folder : this.databaseFolder,
                    database_name   : this.databaseName,
                    init_script_file: this.initScriptFile
                }
            });
            for (const message of this.attachments) {
                await this._sendJobToWorker(worker, message);
            }
            if (this.failure) {
                throw this.failure;
            }
            this.workerList[index] = worker;
        }
        catch (error) {
            worker.terminate();
            throw error;
        }
    }
}
