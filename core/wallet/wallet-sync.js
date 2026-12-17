import config, {SHARD_ZERO_NAME} from '../config/config';
import fs from 'fs';
import path from 'path';
import WalletSyncQueue, {WalletSyncCancellation} from './wallet-sync-queue';
import peer from '../../net/peer';
import network from '../../net/network';
import SqliteStore from '../../database/queue-sqlite';
import database from '../../database/database';
import wallet from './wallet';
import async from 'async';
import _ from 'lodash';
import eventBus from '../event-bus';

// Cold SQLite pages can require a random header lookup per output. Return
// the connection to the pool between small batches, even on a forced scan.
const SQLITE_SPEND_QUEUE_PAGE_SIZE = 32;
const SPEND_QUEUE_PAGE_SIZE = 200;
const SPEND_QUEUE_PAGE_DELAY = 10;
const SPEND_QUEUE_RETRY_DELAYS = [250, 1000, 4000];

export class WalletSync {

    constructor() {
        this.queue                       = null;
        this.transactionSpendQueue       = null;
        this.transactionSpendWalletQueue = null;
        this.pendingTransactions         = {};
        this.scheduledQueueAdd           = {};
        this.CARGO_MAX_LENGHT            = config.NODE_CONNECTION_OUTBOUND_MAX * 10;
        this.session                     = null;
        this.closing                     = Promise.resolve();
        this.generation                  = 0;
    }

    async initialize() {
        const generation = this.generation;
        await this.closing;
        if (generation !== this.generation || this.session) return this.session;

        if (!fs.existsSync(config.DATABASE_CONNECTION.FOLDER)) {
            fs.mkdirSync(config.DATABASE_CONNECTION.FOLDER);
        }

        const signal = new WalletSyncCancellation();
        const session = this.session = {signal};
        const transactionQueue = this.queue = new WalletSyncQueue((batch, done) => {
            async.eachSeries(batch, (job, callback) => {
                if (signal.aborted || !job.transaction_id) {
                    return callback();
                }

                this.pendingTransactions[job.transaction_id] = true;

                if (job.attempt >= config.TRANSACTION_RETRY_SYNC_MAX) {
                    this.removeTransactionSync(job.transaction_id, {
                        id  : 'transaction_' + job.transaction_id,
                        data: job
                    });
                    return callback();
                }

                database.firstShards((shardID) => {
                    const transactionRepository = database.getRepository('transaction', shardID);
                    return new Promise((resolve, reject) => transactionRepository.hasTransaction(job.transaction_id)
                                                                                 .then(hasTransaction => hasTransaction ? resolve(hasTransaction) : reject()));
                }).then(hasTransaction => {
                    if (!signal.aborted && !(hasTransaction && wallet.isProcessingTransaction(job.transaction_id))) {
                        return peer.transactionSyncRequest(job.transaction_id, job);
                    }
                })
                        .then(() => callback())
                        .catch(() => {
                            if (!signal.aborted) {
                                this.addSchedule(job.transaction_id, {
                                    ...job,
                                    dispatch_request: true,
                                    queued          : true,
                                    attempt         : job.attempt + 1
                                }, config.NETWORK_LONG_TIME_WAIT_MAX * 2);
                            }
                            callback();
                        });

            }, () => {
                if (!signal.aborted) done();
            });
        }, {
            id                      : 'transaction_id',
            store                   : new SqliteStore({
                dialect     : 'sqlite',
                path        : path.join(config.DATABASE_CONNECTION.FOLDER, config.DATABASE_CONNECTION.FILENAME_TRANSACTION_QUEUE),
                setImmediate: global.setImmediate
            }),
            batchSize               : this.CARGO_MAX_LENGHT,
            precondition            : function(cb) {
                if (network.registeredClients.length > 0) {
                    cb(null, true);
                }
                else {
                    cb(null, false);
                }
            },
            priority                : function(entry, cb) {
                return cb(null, entry.priority || 0);
            },
            setImmediate            : global.setImmediate,
            preconditionRetryTimeout: 10 * 1000 // If we go offline, retry
            // every 10s
        }, signal);

        const walletQueue = this.transactionSpendWalletQueue = new WalletSyncQueue((batch, done) => {
            console.log('[wallet-sync] wallet transaction output spend sync stats ', walletQueue.getStats());
            if (batch.length === 0) {
                return this._finishSpendBatch(walletQueue, [], done, signal);
            }

            const transactionOutputToSyncList = [];
            async.eachSeries(batch, (job, callback) => {
                if (signal.aborted || !job.transaction_output_id) {
                    return callback();
                }
                let [transactionID, outputShardID, outputPosition] = job.transaction_output_id.split('_');
                if (transactionID === undefined || outputShardID === undefined || outputPosition === undefined) {
                    return callback(); //something was wrong skip this output.
                }

                // convert to integer
                try {
                    outputPosition = parseInt(outputPosition);
                }
                catch (e) {
                    return callback(); //something was wrong skip this output.
                }

                database.applyShards(shardID => {
                    const transactionRepository = database.getRepository('transaction', shardID);
                    return transactionRepository.listTransactionSpendingOutput({
                        output_transaction_id: transactionID,
                        output_position      : outputPosition
                    }).then(transactionSpendingOutputList => {
                        let spendingTransaction = undefined;
                        for (let transactionSpendingOutput of transactionSpendingOutputList) {
                            if (transactionSpendingOutput.status !== 3 && (transactionSpendingOutput.is_stable === 0 || transactionSpendingOutput.is_double_spend === 0)) {
                                spendingTransaction = spendingTransaction === undefined ? spendingTransaction : _.minBy([
                                    spendingTransaction,
                                    transactionSpendingOutput
                                ], t => t.transaction_date.getTime());
                            }
                        }
                        return !!spendingTransaction ? [spendingTransaction] : [];
                    });
                }).then(spendingTransactionList => {
                    if (signal.aborted) return callback();
                    // skip if we already know that the tx is spent
                    if (spendingTransactionList.length > 0) {
                        return database.applyShardZeroAndShardRepository('transaction', outputShardID, transactionRepository => {
                            return transactionRepository.updateTransactionOutput(transactionID, outputPosition, _.minBy(spendingTransactionList, t => t.transaction_date.getTime()));
                        }).then(() => {
                            callback();
                        });
                    }

                    transactionOutputToSyncList.push({
                        transaction_id       : transactionID,
                        output_position      : outputPosition,
                        transaction_output_id: job.transaction_output_id
                    });
                    callback();
                });
            }, () => {
                const transactionOutputToQueue = [];
                async.eachSeries(transactionOutputToSyncList, (transactionOutput, callback) => {
                    if (signal.aborted) return callback();
                    peer.transactionOutputSpendRequest(transactionOutput.transaction_id, transactionOutput.output_position)
                        .then(data => {
                            if (!signal.aborted) _.each(data.transaction_list, transaction => eventBus.emit('transaction_new', transaction));
                        })
                        .catch(_ => _)
                        .then(() => {
                            transactionOutputToQueue.push({
                                transaction_output_id: transactionOutput.transaction_output_id
                            });
                            callback();
                        });
                }, () => this._finishSpendBatch(walletQueue, transactionOutputToQueue, done, signal));
            });
        }, {
            id                      : 'transaction_output_id',
            store                   : new SqliteStore({
                clear       : true,
                dialect     : 'sqlite',
                path        : path.join(config.DATABASE_CONNECTION.FOLDER, config.DATABASE_CONNECTION.FILENAME_TRANSACTION_SPEND_WALLET_QUEUE),
                setImmediate: global.setImmediate
            }),
            batchSize               : 100,
            precondition            : function(cb) {
                if (network.registeredClients.length > 0) {
                    cb(null, true);
                }
                else {
                    cb(null, false);
                }
            },
            priority                : function(entry, cb) {
                return cb(null, entry.priority || 0);
            },
            setImmediate            : global.setImmediate,
            preconditionRetryTimeout: 10 * 1000 // If we go offline, retry
            // every 10s
        }, signal);

        const spendQueue = this.transactionSpendQueue = new WalletSyncQueue((batch, done) => {
            console.log('[wallet-sync] transaction output spend sync stats ', spendQueue.getStats());
            if (batch.length === 0) {
                return this._finishSpendBatch(spendQueue, [], done, signal);
            }
            const transactionOutputToSyncList = [];
            async.eachSeries(batch, (job, callback) => {
                if (signal.aborted || !job.transaction_output_id) {
                    return callback();
                }
                let [transactionID, outputShardID, outputPosition] = job.transaction_output_id.split('_');
                if (transactionID === undefined || outputShardID === undefined || outputPosition === undefined) {
                    return callback(); //something was wrong skip this output.
                }

                // convert to integer
                try {
                    outputPosition = parseInt(outputPosition);
                }
                catch (e) {
                    return callback(); //something was wrong skip this output.
                }

                database.applyShards(shardID => {
                    const transactionRepository = database.getRepository('transaction', shardID);
                    return transactionRepository.listTransactionSpendingOutput({
                        output_transaction_id: transactionID,
                        output_position      : outputPosition
                    }).then(transactionSpendingOutputList => {
                        let spendingTransaction = undefined;
                        for (let transactionSpendingOutput of transactionSpendingOutputList) {
                            if (transactionSpendingOutput.status !== 3 && (transactionSpendingOutput.is_stable === 0 || transactionSpendingOutput.is_double_spend === 0)) {
                                spendingTransaction = spendingTransaction === undefined ? spendingTransaction : _.minBy([
                                    spendingTransaction,
                                    transactionSpendingOutput
                                ], t => t.transaction_date.getTime());
                            }
                        }
                        return !!spendingTransaction ? [spendingTransaction] : [];
                    });
                }).then(spendingTransactionList => {
                    if (signal.aborted) return callback();
                    // skip if we already know that the tx is spent
                    if (spendingTransactionList.length > 0) {
                        return database.applyShardZeroAndShardRepository('transaction', outputShardID, transactionRepository => {
                            return transactionRepository.updateTransactionOutput(transactionID, outputPosition, _.minBy(spendingTransactionList, t => t.transaction_date.getTime()));
                        }).then(() => {
                            callback();
                        });
                    }

                    transactionOutputToSyncList.push({
                        transaction_id       : transactionID,
                        output_position      : outputPosition,
                        transaction_output_id: job.transaction_output_id
                    });
                    callback();
                });
            }, () => {
                const transactionOutputToQueue = [];
                async.eachSeries(transactionOutputToSyncList, (transactionOutput, callback) => {
                    if (signal.aborted) return callback();
                    peer.transactionOutputSpendRequest(transactionOutput.transaction_id, transactionOutput.output_position, true)
                        .then(_ => callback())
                        .catch(() => {
                            transactionOutputToQueue.push({
                                transaction_output_id: transactionOutput.transaction_output_id
                            });
                            callback();
                        });
                }, () => this._finishSpendBatch(spendQueue, transactionOutputToQueue, done, signal));
            });
        }, {
            id                      : 'transaction_output_id',
            store                   : new SqliteStore({
                clear       : true,
                dialect     : 'sqlite',
                path        : path.join(config.DATABASE_CONNECTION.FOLDER, config.DATABASE_CONNECTION.FILENAME_TRANSACTION_SPEND_QUEUE),
                setImmediate: global.setImmediate
            }),
            batchSize               : 100,
            precondition            : function(cb) {
                if (network.registeredClients.length > 0) {
                    cb(null, true);
                }
                else {
                    cb(null, false);
                }
            },
            priority                : function(entry, cb) {
                return cb(null, entry.priority || 0);
            },
            setImmediate            : global.setImmediate,
            preconditionRetryTimeout: 10 * 1000 // If we go offline, retry
            // every 10s
        }, signal);

        const unresolvedQueue = this.unresolvedTransactionQueue = new WalletSyncQueue(() => {
        }, {
            id          : 'id',
            store       : new SqliteStore({
                dialect     : 'sqlite',
                path        : path.join(config.DATABASE_CONNECTION.FOLDER, config.DATABASE_CONNECTION.FILENAME_TRANSACTION_UNRESOLVED_QUEUE),
                setImmediate: global.setImmediate
            }),
            setImmediate: global.setImmediate
        }, signal);

        Object.assign(session, {transactionQueue, walletQueue, spendQueue, unresolvedQueue});
        return session;
    }

    _finishSpendBatch(queue, tasks, done, signal) {
        signal.wait(60000).then(() => {
            if (signal.aborted) return;
            done();
            tasks.forEach(task => this._enqueueLive(queue, task));
        });
    }

    _enqueueLive(queue, task) {
        return queue.enqueue(task).catch(error => {
            console.error('[wallet-sync] failed to queue task', error);
            return 0;
        });
    }

    syncTransactionSpendingOutputs(transaction, isModeFullSync) {
        const walletKeyIdentifierSet = new Set([
            wallet.getKeyIdentifier(),
            ...config.EXTERNAL_WALLET_KEY_IDENTIFIER
        ]);
        for (const output of transaction.transaction_output_list) {
            const queue = walletKeyIdentifierSet.has(output.address_key_identifier) ? this.transactionSpendWalletQueue :
                          isModeFullSync ? this.transactionSpendQueue : null;
            if (queue) this._enqueueLive(queue, {
                transaction_output_id: `${transaction.transaction_id}_${transaction.shard_id}_${output.output_position}`
            });
        }
    }

    add(transactionID, options) {
        const session = this.session;
        if (!session) return;
        this.getTransactionUnresolvedData(transactionID).then(async unresolvedTransaction => {
            if (session.signal.aborted) return;
            const {
                      delay,
                      priority
                  }         = options || {};
            const attempt   = options && options.attempt ? options.attempt + 1 : 1;
            const timestamp = options && options.timestamp ? options.timestamp : Date.now();

            if (unresolvedTransaction && (!unresolvedTransaction.data.transaction_sync_rejected || !(priority > 0 && attempt < config.TRANSACTION_RETRY_SYNC_MAX))) {
                return;
            }
            else if (wallet.isProcessingTransaction(transactionID) || await this.hasPendingTransaction(transactionID) ||
                     session.signal.aborted) {
                return;
            }

            if (attempt >= config.TRANSACTION_RETRY_SYNC_MAX) {
                this.removeTransactionSync(transactionID, {
                    id  : 'transaction_' + transactionID,
                    data: {
                        transaction_id  : transactionID,
                        dispatch_request: true,
                        priority        : priority === undefined ? -1 : priority,
                        timestamp,
                        attempt
                    }
                });
            }
            else if (delay && delay > 0) {
                this.addSchedule(transactionID, {
                    transaction_id  : transactionID,
                    dispatch_request: true,
                    timestamp,
                    attempt,
                    priority
                }, delay);
            }
            else {
                this.removeSchedule(transactionID);
                this.pendingTransactions[transactionID] = true;
                const task = {
                    transaction_id  : transactionID,
                    dispatch_request: true,
                    timestamp,
                    attempt,
                    priority
                };
                this._enqueueLive(session.transactionQueue, task).then(queued => {
                    if (!queued && this.session === session) delete this.pendingTransactions[transactionID];
                });
            }
        }).catch(error => console.error('[wallet-sync] failed to schedule transaction', error));
    }

    addSchedule(transactionID, data = {}, delay) {
        const session = this.session;
        if (!session) return;
        this.removeSchedule(transactionID);
        this.scheduledQueueAdd[transactionID] = setTimeout(async () => {
            delete this.scheduledQueueAdd[transactionID];
            if (!data.dispatch_request && await this.hasPendingTransaction(transactionID)) return;
            if (session.signal.aborted) return;

            this.pendingTransactions[transactionID] = true;
            const queued = await this._enqueueLive(session.transactionQueue, data);
            if (!queued && this.session === session) delete this.pendingTransactions[transactionID];
        }, delay);
    }

    removeSchedule(transactionID) {
        this.scheduledQueueAdd[transactionID] && clearTimeout(this.scheduledQueueAdd[transactionID]);
        delete this.scheduledQueueAdd[transactionID];
    }

    async hasPendingTransaction(transactionID) {
        if (this.pendingTransactions[transactionID]) return true;
        const queue = this.queue;
        if (!queue) return false;
        try {
            return (await queue.existingIDs([transactionID])).length > 0 || !!this.pendingTransactions[transactionID];
        }
        catch (error) {
            console.error('[wallet-sync] failed to check pending transaction', error);
            return false;
        }
    }

    clearTransactionSync(transactionID) {
        this.queue?.cancel(transactionID);
        delete this.pendingTransactions[transactionID];
    }

    clearUnresolvedTransactionSync(transactionID) {
        return new Promise((resolve, reject) => {
            if (!this.unresolvedTransactionQueue) {
                return resolve();
            }
            this.unresolvedTransactionQueue.cancel('transaction_' + transactionID, error => error ? reject(error) : resolve());
        });
    }

    removeTransactionSync(transactionID, data) {
        this.removeSchedule(transactionID);
        this.clearTransactionSync(transactionID);

        if (!data) {
            data = {
                id  : 'transaction_' + transactionID,
                data: {
                    transaction_id           : transactionID,
                    transaction_sync_rejected: true
                }
            };
        }

        if (this.unresolvedTransactionQueue) this._enqueueLive(this.unresolvedTransactionQueue, data);
    }

    close() {
        this.generation++;
        const session = this.session;
        if (!session) return this.closing;

        this.session = null;
        session.signal.abort();
        Object.values(this.scheduledQueueAdd).forEach(clearTimeout);
        this.scheduledQueueAdd = {};
        this.pendingTransactions = {};
        this.queue = this.transactionSpendWalletQueue = this.transactionSpendQueue = this.unresolvedTransactionQueue = null;

        const queues = [session.transactionQueue, session.walletQueue, session.spendQueue, session.unresolvedQueue];
        this.closing = Promise.resolve(session.backfill)
            .then(() => Promise.all(queues.map(queue => new Promise(resolve => {
                queue.destroy(error => {
                    if (error) console.error('[wallet-sync] failed to close queue', error);
                    resolve();
                });
            }))));
        return this.closing;
    }

    getTransactionSyncData(transactionID) {
        return this.queue?.getTask(transactionID).catch(() => undefined) || Promise.resolve();
    }

    getTransactionData(transactionID) {
        return this.getTransactionSyncData(transactionID)
                   .then((data) => {
                       if (data) {
                           return {
                               type: 'sync',
                               data
                           };
                       }
                       else {
                           return this.getTransactionUnresolvedData(transactionID)
                                      .then(data => {
                                          if (data) {
                                              return {
                                                  type: 'unresolved',
                                                  data
                                              };
                                          }
                                          else {
                                              return null;
                                          }
                                      });
                       }
                   });
    }

    getTransactionUnresolvedData(transactionID) {
        return this.unresolvedTransactionQueue?.getTask('transaction_' + transactionID).catch(() => undefined) || Promise.resolve();
    }

    startSpendQueueBackfill(session = this.session) {
        if (!session || this.session !== session || session.backfill) return;

        const walletKey = wallet.getKeyIdentifier();
        const force = config.FORCE_QUEUE_UPDATE;
        if (!walletKey && !force) {
            console.log('[wallet-sync] skipping startup spend scan: wallet key unavailable');
            return;
        }

        const outputKeys = new Set([walletKey, ...config.EXTERNAL_WALLET_KEY_IDENTIFIER].filter(Boolean));
        const {signal} = session;
        session.backfill = this._backfillSpendQueues(session, walletKey, outputKeys, force, signal)
                               .catch(error => {
                                   if (!signal.aborted) console.error('[wallet-sync] startup spend scan failed', error);
                               });
    }

    async _backfillSpendQueues(session, walletKey, outputKeys, force, signal) {
        const startedAt = Date.now();
        const sources = force ? ['inputs', 'outputs'] : ['wallet'];
        const pageSize = config.DATABASE_ENGINE === 'sqlite' ? SQLITE_SPEND_QUEUE_PAGE_SIZE : SPEND_QUEUE_PAGE_SIZE;
        console.log('[wallet-sync] starting spend queue backfill', {force});
        try {
            // Give service startup and event handlers a turn before the first read.
            await signal.wait(SPEND_QUEUE_PAGE_DELAY);
            const shardIDs = Object.keys(database.shards);
            const rootIndex = shardIDs.indexOf(SHARD_ZERO_NAME);
            if (rootIndex !== -1) {
                shardIDs.splice(rootIndex, 1);
                shardIDs.unshift(SHARD_ZERO_NAME);
            }
            for (const shardID of shardIDs) {
                if (signal.aborted) break;
                const shardStartedAt = Date.now();
                let queued = 0;
                try {
                    const repository = database.getRepository('transaction', shardID);
                    for (const source of sources) {
                        if (signal.aborted) break;
                        const end = await this._retrySpendPage(() => repository.getSpendQueueEnd(source, walletKey), signal);
                        if (!end) continue;
                        let after;
                        while (!signal.aborted) {
                            const page = await this._retrySpendPage(() => source === 'wallet'
                                ? repository.getWalletSpendQueuePage(walletKey, after, end, pageSize)
                                : repository.getSpendQueuePage(source, after, end, pageSize), signal);
                            if (signal.aborted || !page.length) break;
                            const batches = await this._getSpendQueueBatches(session, source, page, outputKeys, signal);
                            for (const [queue, tasks] of batches) {
                                queued += await this._retrySpendPage(() => queue.enqueueBatch(tasks), signal);
                            }
                            const {cursor, cursor_date} = page[page.length - 1];
                            after = {cursor, cursor_date};
                            await signal.wait(SPEND_QUEUE_PAGE_DELAY);
                            if (page.length < pageSize) break;
                        }
                    }
                }
                catch (error) {
                    if (!signal.aborted) console.error('[wallet-sync] spend queue backfill failed for shard', shardID, error);
                }
                console.log('[wallet-sync] spend queue backfill shard', shardID, {queued, elapsedMs: Date.now() - shardStartedAt});
            }
        }
        finally {
            console.log('[wallet-sync] spend queue backfill', signal.aborted ? 'cancelled' : 'finished', {elapsedMs: Date.now() - startedAt});
        }
    }

    async _getSpendQueueBatches(session, source, page, outputKeys, signal) {
        if (source === 'inputs') {
            const ids = [...new Set(page.map(row => row.missing_transaction_id).filter(Boolean))];
            const unresolvedIDs = await this._retrySpendPage(() => session.unresolvedQueue.existingIDs(ids.map(id => 'transaction_' + id)), signal);
            const unresolved = new Set(unresolvedIDs);
            const now = Date.now();
            const tasks = ids.filter(id => !unresolved.has('transaction_' + id) &&
                                          !this.pendingTransactions[id] && !wallet.isProcessingTransaction(id))
                             .map(transaction_id => ({transaction_id, timestamp: now, attempt: 1, dispatch_request: true}));
            return [[session.transactionQueue, tasks]];
        }

        const walletTasks = [];
        const otherTasks = [];
        for (const row of page) {
            if (!row.eligible) continue;
            const tasks = source === 'wallet' || outputKeys.has(row.address_key_identifier) ? walletTasks : otherTasks;
            tasks.push({transaction_output_id: `${row.transaction_id}_${row.shard_id}_${row.output_position}`});
        }
        return [[session.walletQueue, walletTasks], [session.spendQueue, otherTasks]];
    }

    async _retrySpendPage(operation, signal) {
        for (let attempt = 0; ; attempt++) {
            if (signal.aborted) throw new Error('spend queue backfill cancelled');
            try {
                return await operation();
            }
            catch (error) {
                // SQLite errors crossing the database worker boundary retain their
                // message, but structured cloning drops the custom code property.
                const code = error?.code || error?.message?.split(':', 1)[0];
                if (!['SQLITE_BUSY', 'SQLITE_LOCKED'].includes(code) || attempt === SPEND_QUEUE_RETRY_DELAYS.length) throw error;
                await signal.wait(SPEND_QUEUE_RETRY_DELAYS[attempt]);
            }
        }
    }

}


export default new WalletSync();
