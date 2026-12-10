// Cloud sync: a node pays a host CLOUD_SYNC_PRICE once and copies every
// hibernated transaction (status 2) of the host's shard into its own ledger,
// a page at a time from a cursor, whether it keeps its ledger in SQLite or in
// MySQL. The host offers it with a ledger_sync cloud offer (its payment
// address in the offer's sync terms) and serves the pages through the node
// API (serve_cloud_sync); the node asks for them through its own API
// (start_cloud_sync).
//
// Nothing about keys moves either way: the pages hold transactions as the
// host stores them, with their public signatures. The node checks each one
// with its own verifyTransaction (signatures and hash) before storing it; one
// that fails is not stored and is named in the answer.
//
// One payment buys one sync to the end. The host keeps, for each paying
// node, the cursor it last asked from and when it reached the end, so a sync
// resumes from where it stopped and the last page can be asked for again,
// but not an earlier one. The node keeps its own progress the same way.
import _ from 'lodash';
import config from '../core/config/config';
import genesisConfig from '../core/genesis/genesis-config';
import defaultDatabase from '../database/database';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import cloudOffer from './cloud-offer';
import network from './network';
import {requestNodeService} from './broker/node-request';

export const SERVICE              = 'ledger_sync';
export const SERVE_ENDPOINT       = 'sRjHuYc0lWsx3Gq5';
export const PAGE_LIMIT_DEFAULT   = 100;
export const PAGE_MAX_DEFAULT     = 10;
const SERVED_ATTRIBUTE            = 'cloud_sync_served';
const BOUGHT_ATTRIBUTE            = 'cloud_sync_bought';
const DATE_KEY                    = /_date$/;
const ISO_DATE                    = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

const price = () => config.CLOUD_SYNC_PRICE.toLocaleString('en-US');

export const MESSAGE = {
    notOffered      : 'This node does not offer cloud sync.',
    noPayment       : () => `The host has not seen a stable payment of ${price()} MLX from this node to its sync address in that transaction; ask again once the payment is stable.`,
    finished        : 'This payment\'s sync is finished; a new sync needs a new payment.',
    otherShard      : 'This payment pays for the sync of another shard.',
    noShard         : 'The host holds no such shard.',
    behind          : cursor => `This sync has passed that point; it resumes from ${cursor || 'the start'}.`,
    noOffer         : 'No such cloud sync offer is known to this node.',
    notSyncOffer    : 'That offer is not a cloud sync offer, or it has ended.',
    noLocalShard    : 'This node holds no such shard to copy into.',
    insufficient    : () => `This node's wallet cannot pay the ${price()} MLX the sync costs.`,
    hostUnreachable : reason => `The host could not be reached (${reason}); ask again to resume.`
};

/**
 * the dates a transaction object carries come back from JSON as text
 */
function reviveDates(value) {
    if (Array.isArray(value)) {
        return value.map(reviveDates);
    }
    if (_.isPlainObject(value)) {
        return _.mapValues(value, (item, key) => DATE_KEY.test(key) && typeof item === 'string' && ISO_DATE.test(item) ? new Date(item) : reviveDates(item));
    }
    return value;
}

function parseState(value) {
    try {
        const state = JSON.parse(value);
        return _.isPlainObject(state) ? state : {};
    }
    catch (e) {
        return {};
    }
}

/**
 * whether a transaction (a transaction object as getTransactionObject
 * reads it) is a stable, valid payment of at least CLOUD_SYNC_PRICE from the
 * node nodeID to the address
 */
export function isSyncPayment(transaction, nodeID, address) {
    if (!transaction || transaction.status === 3 || !(transaction.is_stable || transaction.stable_date) || transaction.node_id_origin !== nodeID) {
        return false;
    }
    const {address: addressBase, identifier} = defaultDatabase.getRepository('address').getAddressComponent(address);
    const paid                               = transaction.transaction_output_list
                                                          .filter(output => output.address_base === addressBase && output.address_key_identifier === identifier)
                                                          .reduce((sum, output) => sum + Number(output.amount), 0);
    return paid >= config.CLOUD_SYNC_PRICE;
}

export class CloudSync {
    constructor(database = defaultDatabase) {
        this.database = database;
    }

    // ---- the host ----

    /**
     * the payment check: this node offers cloud sync and its ledger holds
     * the node's stable payment of CLOUD_SYNC_PRICE to the offer's address
     * in transaction paymentID. resolves a refusal sentence, or null
     */
    async checkPayment(nodeID, paymentID) {
        let walletKey;
        try {
            walletKey = wallet.getKeyIdentifierKey();
        }
        catch (e) {
            return MESSAGE.notOffered;
        }
        const offer = await this.database.getRepository('cloud_offer').getOffer(walletKey.address_key_identifier, SERVICE);
        if (!offer || !offer.sync) {
            return MESSAGE.notOffered;
        }
        const transaction = await this.database.firstShards(shardID => {
            const repository = this.database.getRepository('transaction', shardID);
            return repository ? repository.getTransactionObject(paymentID).then(found => found || undefined) : Promise.resolve(undefined);
        });
        return isSyncPayment(transaction, nodeID, offer.sync.address) ? null : MESSAGE.noPayment();
    }

    /**
     * a page of the shard's hibernated transactions for the node nodeID,
     * after the cursor, as the host stores them. resolves {refused} or
     * {transaction_list, cursor_next, done}; done: the sync reached the end
     * (an empty page), after which the payment buys no more pages
     */
    async servePage(nodeID, {paymentID, shardID, cursor = '', limit = PAGE_LIMIT_DEFAULT}) {
        const refused = await this.checkPayment(nodeID, paymentID);
        if (refused) {
            return {refused};
        }
        const repository = this.database.getRepository('transaction', shardID);
        if (!repository || shardID === 'shard_zero') {
            return {refused: MESSAGE.noShard};
        }
        const nodeRepository = this.database.getRepository('node');
        const served         = parseState(await nodeRepository.getNodeAttribute(nodeID, SERVED_ATTRIBUTE));
        const state          = served[paymentID] || {
            shard_id: shardID,
            cursor  : ''
        };
        if (state.finish_date) {
            return {refused: MESSAGE.finished};
        }
        if (state.shard_id !== shardID) {
            return {refused: MESSAGE.otherShard};
        }
        if (cursor < state.cursor) {
            return {
                refused    : MESSAGE.behind(state.cursor),
                cursor_next: state.cursor
            };
        }
        const idList          = await repository.listHibernatedTransactionID(cursor, limit);
        const transactionList = [];
        for (const transactionID of idList) {
            const transaction = await repository.getTransactionObject(transactionID);
            if (transaction) {
                transactionList.push(transaction);
            }
        }
        state.cursor = cursor;
        if (idList.length === 0) {
            state.finish_date = Math.floor(Date.now() / 1000);
        }
        served[paymentID] = state;
        await nodeRepository.addNodeAttribute(nodeID, SERVED_ATTRIBUTE, JSON.stringify(served));
        return {
            transaction_list: transactionList,
            cursor_next     : idList.length ? idList[idList.length - 1] : cursor,
            done            : idList.length === 0
        };
    }

    // ---- the node that buys it ----

    /**
     * pays the host the sync price from this node's wallet; resolves the
     * payment's transaction id
     */
    pay(address) {
        const {
                  address   : addressBase,
                  version   : addressVersion,
                  identifier: addressKeyIdentifier
              } = this.database.getRepository('address').getAddressComponent(address);
        return wallet.addTransaction([
            {
                address_base          : addressBase,
                address_version       : addressVersion,
                address_key_identifier: addressKeyIdentifier,
                amount                : config.CLOUD_SYNC_PRICE
            }
        ], {
            fee_type: 'transaction_fee_default',
            amount  : config.TRANSACTION_FEE_PROXY
        }, undefined, config.MODE_TEST_NETWORK ? 'la3l' : '0a30').then(transactionList => _.last(transactionList).transaction_id);
    }

    /**
     * asks the host for a page through its node api, signed with this
     * node's identity; resolves the host's answer
     */
    requestPage(offer, parameters) {
        const query = new URLSearchParams(_.omitBy({
            p0: parameters.paymentID,
            p1: parameters.shardID,
            p2: parameters.cursor,
            p3: parameters.limit,
            p4: network.nodePublicKey
        }, _.isNil)).toString();
        const path  = `/api/${network.nodeID}/${walletUtils.signMessage(network.nodePrivateKey, offer.node_id)}/${SERVE_ENDPOINT}?${query}`;
        return requestNodeService({
            node_address: offer.endpoint.node_address,
            service_port: offer.endpoint.node_port_api
        }, offer.node_id, 'GET', path, undefined, 60000, config.CLOUD_SYNC_RESPONSE_SIZE_MAX);
    }

    /**
     * checks a transaction from the host and stores it as the host had it:
     * resolves null when stored, or the reason it was not
     */
    async storeTransaction(repository, transaction) {
        if (transaction.status !== 2) {
            return 'transaction_not_hibernated';
        }
        const normalized   = repository.normalizeTransactionObject(_.cloneDeep(transaction), {includeUnboundSigners: true});
        const [valid, why] = normalized ? await walletUtils.verifyTransaction(normalized) : [false, 'transaction_object_invalid'];
        if (!valid) {
            return why || 'transaction_invalid';
        }
        await repository.addTransactionFromShardObject(_.cloneDeep(transaction), false);
        return null;
    }

    /**
     * the sync bought from the host of offerID: pays it once (unless a sync
     * already paid is unfinished), then copies up to pageMax pages into the
     * shard, each transaction checked before it is stored. resolves the
     * progress ({payment_transaction_id, shard_id, cursor, page_count,
     * transaction_count, transaction_invalid_list, done}) with refused, a
     * plain sentence, when it stopped on a refusal. asked again, it resumes.
     */
    async sync(offerID, {shardID = genesisConfig.genesis_shard_id, limit = PAGE_LIMIT_DEFAULT, pageMax = PAGE_MAX_DEFAULT} = {}) {
        const offer = await this.database.getRepository('cloud_offer').getOfferByID(offerID);
        if (!offer) {
            return {refused: MESSAGE.noOffer};
        }
        if (offer.service !== SERVICE || !offer.sync || !cloudOffer.verifyOffer(offer).valid) {
            return {refused: MESSAGE.notSyncOffer};
        }
        const repository = this.database.getRepository('transaction', shardID);
        if (!repository || shardID === 'shard_zero') {
            return {refused: MESSAGE.noLocalShard};
        }
        const nodeRepository = this.database.getRepository('node');
        const bought         = parseState(await nodeRepository.getNodeAttribute(network.nodeID, BOUGHT_ATTRIBUTE));
        let state            = bought[offer.node_id];
        const save           = () => {
            bought[offer.node_id] = state;
            return nodeRepository.addNodeAttribute(network.nodeID, BOUGHT_ATTRIBUTE, JSON.stringify(bought));
        };
        if (!state || state.finish_date || state.shard_id !== shardID) {
            let paymentID;
            try {
                paymentID = await this.pay(offer.sync.address);
            }
            catch (e) {
                return {refused: e && e.error === 'insufficient_balance' ? MESSAGE.insufficient() : `${e && (e.error || e.message) || e}`};
            }
            state = {
                payment_transaction_id  : paymentID,
                shard_id                : shardID,
                cursor                  : '',
                page_count              : 0,
                transaction_count       : 0,
                transaction_invalid_list: []
            };
            await save();
        }
        const progress = refused => ({
            ..._.omit(state, ['finish_date']),
            done: !!state.finish_date,
            ...(refused ? {refused} : {})
        });
        for (let page = 0; page < pageMax; page++) {
            let answer;
            try {
                answer = await this.requestPage(offer, {
                    paymentID: state.payment_transaction_id,
                    shardID,
                    cursor   : state.cursor,
                    limit
                });
            }
            catch (e) {
                return progress(MESSAGE.hostUnreachable(e && (e.message || e)));
            }
            if (answer.api_status === 'fail') {
                if (answer.cursor_next !== undefined && answer.cursor_next > state.cursor) {
                    state.cursor = answer.cursor_next;
                    await save();
                    continue;
                }
                return progress(answer.api_message);
            }
            for (const transaction of reviveDates(answer.transaction_list || [])) {
                const why = await this.storeTransaction(repository, transaction);
                if (why) {
                    state.transaction_invalid_list.push({
                        transaction_id: transaction.transaction_id,
                        reason        : why
                    });
                }
                else {
                    state.transaction_count++;
                }
            }
            state.page_count++;
            state.cursor = answer.cursor_next;
            if (answer.done) {
                state.finish_date = Math.floor(Date.now() / 1000);
            }
            await save();
            if (answer.done) {
                break;
            }
        }
        return progress();
    }
}


export default new CloudSync();
