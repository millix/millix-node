import Endpoint from '../endpoint';
import database from '../../database/database';
import {badRequest, eachShard, failure, isKeyIdentifier, mergeWalletSummary, requestParameters} from '../../core/wallet/ledger-read';


/**
 * api get_wallet_summary
 */
class _nhWvzs0a86RgyysT extends Endpoint {
    constructor() {
        super('nhWvzs0a86RgyysT');
    }

    /**
     * a wallet's valid transactions over every shard, counted and summed,
     * each taken whole: one that spends none of the wallet's outputs is
     * money received (amount_received, transaction_received_count); one that
     * spends them paid others what went to other keys (amount_paid,
     * transaction_paid_count) and the fee (amount_fee); one that paid no one
     * else is the wallet's own move (transaction_own_count). also the count
     * of all its transactions, the newest one's date, the transactions that
     * paid it an output (transaction_output_count, amount_output: the fee
     * output left out) and those spending from it (transaction_input_count)
     * @param app
     * @param req (p0: address_key_identifier<require>)
     * @param res
     */
    handler(app, req, res) {
        const parameters = requestParameters(req);
        if (!isKeyIdentifier(parameters.p0)) {
            return badRequest(res, 'p0<address_key_identifier> is required');
        }
        eachShard(database, repository => repository.getWalletSummary(parameters.p0).then(row => [row]))
            .then(rows => res.send(mergeWalletSummary(rows)))
            .catch(e => failure(res, e));
    }
}


export default new _nhWvzs0a86RgyysT();
