import Endpoint from '../endpoint';
import database from '../../database/database';
import {badRequest, eachShard, failure, mergeNodeTransactionCount, parseInteger, requestParameters} from '../../core/wallet/ledger-read';


/**
 * api list_node_transaction_count
 */
class _nt9rTs7W0A9kD3Dz extends Endpoint {
    constructor() {
        super('nt9rTs7W0A9kD3Dz');
    }

    /**
     * for the transactions dated in a range, over every shard: how many each
     * node made (node_id_origin) and proxied (node_id_proxy), the date of the
     * last one, and the address its proxy fee (output -1) was paid to; and
     * how many transactions the range holds in all
     * @param app
     * @param req (p0: date_begin<require> (transaction_date), p1: date_end)
     * @param res
     */
    handler(app, req, res) {
        const parameters = requestParameters(req);
        const dateBegin  = parseInteger(parameters.p0);
        const dateEnd    = parseInteger(parameters.p1);
        if (dateBegin === undefined || dateBegin === null || dateEnd === null) {
            return badRequest(res, 'p0<date_begin> is required; p0<date_begin> and p1<date_end> are whole numbers');
        }
        const range = {
            dateBegin,
            dateEnd
        };
        Promise.all([
            eachShard(database, repository => repository.listNodeTransactionCount(range)),
            eachShard(database, repository => repository.countTransactionInRange(range).then(n => [n]))
        ]).then(([rows, counts]) => res.send({
            transaction_count: counts.reduce((total, n) => total + (Number(n) || 0), 0),
            node_list        : mergeNodeTransactionCount(rows)
        })).catch(e => failure(res, e));
    }
}


export default new _nt9rTs7W0A9kD3Dz();
