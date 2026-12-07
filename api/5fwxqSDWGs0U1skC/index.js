import Endpoint from '../endpoint';
import database from '../../database/database';
import {badRequest, failure, isTransactionID, requestParameters, transactionLink} from '../../core/wallet/ledger-read';


/**
 * api get_transaction_link
 */
class _5fwxqSDWGs0U1skC extends Endpoint {
    constructor() {
        super('5fwxqSDWGs0U1skC');
    }

    /**
     * a transaction's place in the DAG over every shard: what it confirms
     * (its parents, at most 4, and theirs, at most 5) and what confirms it
     * (its children, at most 4, and theirs, at most 5). transaction_level_list
     * has five levels: the parents' parents, the parents, the transaction,
     * its children, their children. each node has its transaction_id,
     * is_stable (null when the node does not hold it) and
     * transaction_link_list, the ids it links to in the level nearer the
     * transaction.
     * @param app
     * @param req (p0: transaction_id<require>)
     * @param res
     */
    handler(app, req, res) {
        const parameters = requestParameters(req);
        if (!isTransactionID(parameters.p0)) {
            return badRequest(res, 'p0<transaction_id> is required');
        }
        transactionLink(database, parameters.p0)
            .then(link => res.send(link))
            .catch(e => failure(res, e));
    }
}


export default new _5fwxqSDWGs0U1skC();
