import Endpoint from '../endpoint';
import wallet from '../../core/wallet/wallet';
import walletTransactionConsensus from '../../core/wallet/wallet-transaction-consensus';
import database from '../../database/database';
import _ from 'lodash';
import config from '../../core/config/config';
import {largestPayment} from '../../core/wallet/free-output';


/**
 * api get_unspent_output_summary
 */
class _FC8ylC617zzn1Gaa extends Endpoint {
    constructor() {
        super('FC8ylC617zzn1Gaa');
    }

    /**
     * returns the unspent output stat summary: the wallet's free outputs
     * (transaction_output_count) and the most one payment can send
     * (transaction_max_amount): its TRANSACTION_INPUT_MAX largest free
     * outputs, the outputs a send chooses from (output-selection.js), so a
     * payment up to it, its fee included, goes in one transaction. like a
     * payment, it leaves out an output a stored spend still holds
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        database.applyShards((shardID) => {
            const transactionRepository = database.getRepository('transaction', shardID);
            return transactionRepository.countWalletFreeOutput(wallet.defaultKeyIdentifier);
        }).then(unstableTransactionCounts => largestPayment(wallet.openFreeOutput(true, null, config.TRANSACTION_INPUT_MAX, walletTransactionConsensus.createFreeOutputFilter()), config.TRANSACTION_INPUT_MAX)
            .then(maxAmount => {
                res.send({
                    transaction_output_count: _.sum(unstableTransactionCounts),
                    transaction_max_amount  : maxAmount
                });
            })).catch(e => {
            res.send({
                api_status : 'fail',
                api_message: `unexpected generic api error: (${e})`
            });
        });
    }
}


export default new _FC8ylC617zzn1Gaa();
