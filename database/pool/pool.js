import {Worker} from 'worker_threads';
import os from 'os';
import path from 'path';
import {performance} from 'perf_hooks';

const WRITE_WAIT_WARN_MS = 250;
const WRITE_WAIT_LOG_INTERVAL_MS = 5000;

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

    _execSQL(type, sql, ...data) {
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
        this._addJob(type, {sql, parameters}).then(result => callback(null, result.data), callback);
    }

    all(sql, ...parameters) {
        this._execSQL('all', sql, ...parameters);
    }

    get(sql, ...parameters) {
        this._execSQL('get', sql, ...parameters);
    }

    run(sql, ...parameters) {
        this._execSQL('run', sql, ...parameters);
    }

    exec(sql, ...parameters) {
        this._execSQL('exec', sql, ...parameters);
    }

    runTransaction(statements) {
        return new Promise((resolve, reject) => {
            this._execSQL('transaction', undefined, statements, (error, changes) => error ? reject(error) : resolve(changes));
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
        return new Promise((resolve, reject) => {
            const job = {resolve, reject, message: {type, data}};
            if (isRead(type, data.sql)) {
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
                job.queuedAt = performance.now();
                this.writeQueue.push(job);
            }
            this.drainQueue();
        });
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
                this._dispatch(worker, this.queue.shift());
            }
        }
    }

    _dispatch(worker, job) {
        if (job.queuedAt !== undefined) {
            const now = performance.now();
            const waitMs = Math.round(now - job.queuedAt);
            if (waitMs >= WRITE_WAIT_WARN_MS && now - this.lastQueueLog >= WRITE_WAIT_LOG_INTERVAL_MS) {
                this.lastQueueLog = now;
                console.warn('[pool-worker] sqlite write queue', {
                    database: path.basename(this.databaseName), operation: job.message.type,
                    waitMs, pending: this.writeQueue.length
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
