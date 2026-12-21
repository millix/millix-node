import Endpoint from '../endpoint';
import wallet from '../../core/wallet/wallet';
import database from '../../database/database';
import _ from 'lodash';
import network from '../../net/network';
import logManager from '../../core/log-manager';
import genesisConfig from '../../core/genesis/genesis-config';
import config from '../../core/config/config';
import cache from '../../core/cache';
import walletTransactionConsensus from '../../core/wallet/wallet-transaction-consensus';
import {sendApiError} from '../api-error';

const MAX_UNSPENT_OUTPUT_COUNT = 100000;
const WALLET_CACHE_TIME        = 15000;
const CAPPED_WALLET_CACHE_TIME = 5 * 60 * 1000;
const LEDGER_COUNT_TIME        = 60 * 1000;
const SUMMARY_WAIT_MS          = 250;
const IDENTITY_WAIT_MS         = 5000;
const BALANCE_KEY              = 'wallet_spent_output_count_and_balance';

function withDeadline(read, wait, onTimeout) {
    let timer;
    const deadline = new Promise(resolve => {
        timer = setTimeout(resolve, wait);
    }).then(onTimeout);
    return Promise.race([read, deadline]).finally(() => clearTimeout(timer));
}

// Share the bounded wait as well as the database work. After the deadline
// subsequent polls get the fallback immediately, without adding waiters to
// a slow query. Only completion of the query allows another read.
function refresh(item, stage, getter) {
    if (item.pending) {
        return item.pending;
    }
    let timedOut = false;
    const read = Promise.resolve().then(getter).then(value => {
        item.value = value;
        item.time  = Date.now();
        return value;
    }).catch(reason => {
        if (timedOut) {
            console.log(`[api] stat summary failed while ${stage}`, reason);
        }
        throw {stage, reason};
    }).finally(() => {
        item.pending = null;
    });
    item.pending = withDeadline(read, SUMMARY_WAIT_MS, () => {
        timedOut = true;
        console.log(`[api] stat summary still ${stage} after ${SUMMARY_WAIT_MS}ms`);
        return item.value ?? null;
    });
    return item.pending;
}

/**
 * api get_stat_summary
 */
class _rKclyiLtHx0dx55M extends Endpoint {
    constructor() {
        super('rKclyiLtHx0dx55M');
        this.lastWalletId      = '';
        this.lastKeyIdentifier = undefined;
        this.walletStats       = {};
        this.ledgerCounts      = {};
    }

    // The identity lookup also uses the database, before handler() runs.
    // Fail the request if it stalls. A late key cannot authorize a second response.
    getNodePublicKey(nodeID) {
        return withDeadline(super.getNodePublicKey(nodeID), IDENTITY_WAIT_MS, () => {
            throw new Error('node public key lookup timed out');
        });
    }

    clearWalletBalance() {
        const balance = this.walletStats[BALANCE_KEY];
        // Keep the five-minute limit on expensive sums even on a busy wallet.
        if (balance && !balance.capped) {
            cache.removeCacheItem('api_stats', balance.cacheKey);
        }
    }

    clearCache() {
        for (const item of Object.values(this.walletStats)) {
            cache.removeCacheItem('api_stats', item.cacheKey);
        }
        this.walletStats = {};
        for (const item of Object.values(this.ledgerCounts)) {
            item.stale = true;
        }
    }

    getLedgerCount(key, stage, getter) {
        const item = this.ledgerCounts[key] ??= {};
        if (item.time === undefined) {
            return refresh(item, stage, getter);
        }
        if (!item.pending && (item.stale || Date.now() - item.time > LEDGER_COUNT_TIME)) {
            item.stale = false;
            refresh(item, stage, getter).catch(({reason}) => console.log(`[api] stat summary failed while ${stage}`, reason));
        }
        return item.value;
    }

    getWalletStat(key, keyIdentifier, stage, getter) {
        // An undefined key would be left out of the query, counting every
        // output in the ledger.
        if (keyIdentifier === undefined || keyIdentifier === null) {
            return null;
        }
        const item = this.walletStats[key] ??= {cacheKey: `${key}_${keyIdentifier}`};
        const cached = cache.getCacheItem('api_stats', item.cacheKey);
        if (cached !== null) {
            return cached;
        }
        return refresh(item, stage, async() => {
            const value = await getter();
            // A read started before a wallet switch or cache reset must
            // never repopulate the new wallet's cache.
            if (this.walletStats[key] === item) {
                item.capped = key === BALANCE_KEY && value[0] > MAX_UNSPENT_OUTPUT_COUNT;
                cache.setCacheItem('api_stats', item.cacheKey, value, item.capped ? CAPPED_WALLET_CACHE_TIME : WALLET_CACHE_TIME);
            }
            return value;
        });
    }

    getWalletBalance(keyIdentifier) {
        const sumShards = read => database.applyShards(shardID => read(database.getRepository('transaction', shardID))).then(_.sum);
        return Promise.all([
            sumShards(repository => repository.countTransactionOutputs({
                address_key_identifier: keyIdentifier,
                is_spent              : 0,
                is_double_spend       : 0,
                'status!'             : 3
            })),
            sumShards(repository => repository.getWalletBalance(keyIdentifier, true)),
            sumShards(repository => repository.getWalletBalance(keyIdentifier, false))
        ]);
    }

    async handler(app, req, res) {
        try {
            const walletID      = wallet.getDefaultActiveWallet();
            const keyIdentifier = wallet.defaultKeyIdentifier;
            if (this.lastWalletId !== walletID || this.lastKeyIdentifier !== keyIdentifier) {
                this.lastWalletId      = walletID;
                this.lastKeyIdentifier = keyIdentifier;
                this.clearCache();
            }
            const repository = database.getRepository('transaction', genesisConfig.genesis_shard_id);
            const [balance, transactionCount, pendingTransactionCount, unstableCount, totalCount] = await Promise.all([
                this.getWalletStat(BALANCE_KEY, keyIdentifier, 'counting the wallet balance',
                    () => this.getWalletBalance(keyIdentifier)),
                this.getWalletStat('count_wallet_total', keyIdentifier, 'counting the wallet transactions',
                    () => wallet.getTransactionCount(keyIdentifier)),
                this.getWalletStat('count_wallet_unstable', keyIdentifier, 'counting the wallet pending transactions',
                    () => repository.countWalletUnstableTransactions(keyIdentifier)),
                this.getLedgerCount('count_unstable', 'counting unstable transactions', () => repository.countAllUnstableTransactions()),
                this.getLedgerCount('count_all', 'counting all transactions', () => repository.countAllTransactions())
            ]);
            const [unspentOutputCount, stable, unstable] = balance ?? [null, null, null];
            res.send({
                balance    : {stable, unstable},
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
                    transaction_count                : totalCount,
                    transaction_unstable_count       : unstableCount,
                    transaction_wallet_count         : transactionCount,
                    transaction_wallet_unstable_count: pendingTransactionCount,
                    transaction_wallet_unspent_count : unspentOutputCount,
                    transaction_validation_count     : walletTransactionConsensus.transactionValidationCount,
                    backlog                          : walletTransactionConsensus.getBacklogStats()
                }
            });
        }
        catch (error) {
            sendApiError(res, `stat summary failed while ${error?.stage || 'sending the answer'}`, error?.stage ? error.reason : error);
        }
    }
}


export default new _rKclyiLtHx0dx55M();
