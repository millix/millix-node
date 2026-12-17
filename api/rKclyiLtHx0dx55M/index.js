import Endpoint from '../endpoint';
import wallet from '../../core/wallet/wallet';
import database from '../../database/database';
import _ from 'lodash';
import network from '../../net/network';
import logManager from '../../core/log-manager';
import genesisConfig from '../../core/genesis/genesis-config';
import config from '../../core/config/config';
import cache from '../../core/cache';
import mutex from '../../core/mutex';
import walletTransactionConsensus from '../../core/wallet/wallet-transaction-consensus';
import {sendApiError} from '../api-error';

// a wallet with more unspent outputs than this has its balance summed at most
// once every CAPPED_WALLET_CACHE_TIME instead of every WALLET_CACHE_TIME:
// summing that many outputs is slow
const MAX_UNSPENT_OUTPUT_COUNT  = 100000;
const WALLET_CACHE_TIME         = 15000;
const CAPPED_WALLET_CACHE_TIME  = 5 * 60 * 1000;
// the whole-ledger counts (every transaction, every unstable transaction) are
// served from the last count and counted again in the background once older
// than this: on a large ledger a count takes seconds and must never hold up
// the wallet's balance
const LEDGER_COUNT_TIME         = 60 * 1000;
const WALLET_CACHE_KEY_LIST     = [
    'wallet_spent_output_count_and_balance',
    'wallet_balance',
    'count_wallet_total',
    'count_wallet_unstable'
];


/**
 * api get_stat_summary
 */
class _rKclyiLtHx0dx55M extends Endpoint {
    constructor() {
        super('rKclyiLtHx0dx55M');
        this.lastWalletId      = '';
        this.lastKeyIdentifier = undefined;
        this.ledgerCounts      = {};
    }

    getCachedIfPresent(key, getter, cacheTime = WALLET_CACHE_TIME, onUpdate = null) {
        return cache.getCachedIfPresent('api_stats', key, getter, cacheTime, onUpdate);
    }

    refreshCacheTime(key, cacheTime = WALLET_CACHE_TIME) {
        return cache.refreshCacheTime('api_stats', key, cacheTime);
    }

    // the wallet's cache keys carry the key identifier they were counted for,
    // so a count that finishes after the wallet's key changed is never served
    // for the new key
    walletCacheKey(key, keyIdentifier = wallet.defaultKeyIdentifier) {
        return `${key}_${keyIdentifier}`;
    }

    clearCacheItem(key) {
        const store = cache.cache['api_stats'];
        _.each(_.keys(store), cacheKey => {
            if (cacheKey === key || cacheKey.startsWith(`${key}_`)) {
                cache.removeCacheItem('api_stats', cacheKey);
            }
        });
    }

    clearCache() {
        WALLET_CACHE_KEY_LIST.forEach(key => this.clearCacheItem(key));
        // the ledger counts are kept, and counted again on the next ask
        _.each(_.values(this.ledgerCounts), item => item.stale = true);
    }

    /**
     * a whole-ledger count: the first ask waits for it (once, however many
     * ask at the same time); after that the last count is answered at once and
     * counted again in the background when it is older than LEDGER_COUNT_TIME
     * or the cache was cleared
     */
    getLedgerCount(key, getter) {
        const item    = this.ledgerCounts[key] || (this.ledgerCounts[key] = {});
        const refresh = () => {
            if (!item.pending) {
                item.pending = getter().then(value => {
                    item.value   = value;
                    item.time    = Date.now();
                    item.pending = null;
                    return value;
                }, err => {
                    item.pending = null;
                    throw err;
                });
            }
            return item.pending;
        };
        if (item.time === undefined) {
            return refresh();
        }
        if (item.stale || Date.now() - item.time > LEDGER_COUNT_TIME) {
            item.stale = false;
            refresh().catch(_ => _);
        }
        return Promise.resolve(item.value);
    }

    /**
     * the wallet's unspent output count, stable and unstable balance, summed
     * from the wallet's own outputs. null when the wallet's key identifier is
     * not known yet: counting without it would count every output in the
     * ledger (database.buildQuery leaves an undefined value out of the query)
     */
    getWalletBalance(keyIdentifier) {
        if (keyIdentifier === undefined || keyIdentifier === null) {
            return Promise.resolve([
                null,
                null,
                null
            ]);
        }
        return this.getCachedIfPresent(this.walletCacheKey('wallet_spent_output_count_and_balance', keyIdentifier), () => database.applyShards((shardID) => {
            const transactionRepository = database.getRepository('transaction', shardID);
            return transactionRepository.countTransactionOutputs({
                address_key_identifier: keyIdentifier,
                is_spent              : 0,
                is_double_spend       : 0,
                'status!'             : 3
            });
        }).then(unspentOutputCountList => {
            const unspentOutputCount = _.sum(unspentOutputCountList);
            return this.getCachedIfPresent(this.walletCacheKey('wallet_balance', keyIdentifier), () => database.applyShards((shardID) => {
                const transactionRepository = database.getRepository('transaction', shardID);
                return transactionRepository.getWalletBalance(keyIdentifier, true);
            }).then(stableBalances => database.applyShards((shardID) => {
                const transactionRepository = database.getRepository('transaction', shardID);
                return transactionRepository.getWalletBalance(keyIdentifier, false);
            }).then(unstableBalances => ([
                _.sum(stableBalances),
                _.sum(unstableBalances)
            ]))), unspentOutputCount <= MAX_UNSPENT_OUTPUT_COUNT ? WALLET_CACHE_TIME : CAPPED_WALLET_CACHE_TIME)
                       .then(([stableBalance, unstableBalance]) => ([
                           unspentOutputCount,
                           stableBalance,
                           unstableBalance
                       ]));
        }), CAPPED_WALLET_CACHE_TIME, ([unspentOutputCount]) => {
            if (unspentOutputCount <= MAX_UNSPENT_OUTPUT_COUNT) {
                this.refreshCacheTime(this.walletCacheKey('wallet_spent_output_count_and_balance', keyIdentifier), WALLET_CACHE_TIME);
            }
        });
    }

    /**
     * returns the node stat summary
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        const walletID      = wallet.getDefaultActiveWallet();
        const keyIdentifier = wallet.defaultKeyIdentifier;
        if (this.lastWalletId !== walletID || this.lastKeyIdentifier !== keyIdentifier) {
            this.lastWalletId      = walletID;
            this.lastKeyIdentifier = keyIdentifier;
            this.clearCache();
        }
        const walletReady = keyIdentifier !== undefined && keyIdentifier !== null;
        database.getRepository('address');
        mutex.lock(['get_stat_summary'], unlock => {
            // the lock is released once, whether the answer was sent or failed
            let released  = false;
            const release = () => {
                if (!released) {
                    released = true;
                    unlock();
                }
            };
            // what was being done, for the answer when it fails
            let stage     = 'counting the wallet balance';
            this.getWalletBalance(keyIdentifier)
                .then(([unspentOutputCount, stable, unstable]) => {
                    stage = 'counting the wallet transactions';
                    return (walletReady ? this.getCachedIfPresent(this.walletCacheKey('count_wallet_total', keyIdentifier), () => wallet.getTransactionCount()) : Promise.resolve(null))
                        .then(transactionCount => {
                            stage                       = 'counting the wallet pending transactions';
                            const transactionRepository = database.getRepository('transaction', genesisConfig.genesis_shard_id);
                            return (walletReady ? this.getCachedIfPresent(this.walletCacheKey('count_wallet_unstable', keyIdentifier), () => transactionRepository.countWalletUnstableTransactions(keyIdentifier)) : Promise.resolve(null))
                                .then(pendingTransactionCount => {
                                    stage = 'counting unstable transactions';
                                    return this.getLedgerCount('count_unstable', () => transactionRepository.countAllUnstableTransactions())
                                               .then(countAllUnstableTransactions => {
                                                   stage = 'counting all transactions';
                                                   return this.getLedgerCount('count_all', () => transactionRepository.countAllTransactions())
                                                              .then(countAllTransactions => {
                                                                  release();
                                                                  stage = 'sending the answer';
                                                                  res.send({
                                                                      balance    : {
                                                                          stable,
                                                                          unstable
                                                                      },
                                                                      network    : {
                                                                          online                : network.initialized,
                                                                          peer_count            : network.registeredClients.length,
                                                                          node_id               : network.nodeID,
                                                                          node_port             : config.NODE_PORT,
                                                                          node_bind_ip          : config.NODE_BIND_IP,
                                                                          node_is_public        : network.nodeIsPublic === undefined ? 'unknown' : network.nodeIsPublic,
                                                                          node_public_ip        : network.nodePublicIp,
                                                                          node_network_addresses: network.networkInterfaceAddresses
                                                                      },
                                                                      log        : {
                                                                          log_count    : logManager.lastIdx,
                                                                          backlog_count: logManager.backLogSize
                                                                      },
                                                                      transaction: {
                                                                          transaction_count                : countAllTransactions,
                                                                          transaction_unstable_count       : countAllUnstableTransactions,
                                                                          transaction_wallet_count         : transactionCount,
                                                                          transaction_wallet_unstable_count: pendingTransactionCount,
                                                                          transaction_wallet_unspent_count : unspentOutputCount,
                                                                          transaction_validation_count     : walletTransactionConsensus.transactionValidationCount,
                                                                          backlog                          : walletTransactionConsensus.getBacklogStats()
                                                                      }
                                                                  });
                                                              });
                                               });
                                });
                        });
                }).catch(e => {
                release();
                sendApiError(res, `stat summary failed while ${stage}`, e);
            });
        });
    }
}


export default new _rKclyiLtHx0dx55M();
