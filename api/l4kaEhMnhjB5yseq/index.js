import Endpoint from '../endpoint';
import database from '../../database/database';
import {isFlag, isNodeID} from '../../core/wallet/ledger-read';


/**
 * api list_transaction
 */
class _l4kaEhMnhjB5yseq extends Endpoint {
    constructor() {
        super('l4kaEhMnhjB5yseq');
    }

    /**
     *
     * @param app
     * @param req (p0: date_begin, p1: date_end, p2: node_id_origin, p3:
     *     is_stable, p4: is_parent, p5: is_timeout, p6: create_date_begin, p7:
     *     create_date_end, p8: status, p9: order_by="create_date desc", p10:
     *     record_limit=1000, p11: shard_id, p12: version, p13: node_id_proxy,
     *     p14: node_id (made or proxied by this node), p15: count_only=0 (1
     *     answers {transaction_count} over every shard instead of the list),
     *     p16: with_detail=0 (1 adds to each row transaction_parent_id_list,
     *     output_count and output_amount, the fee output left out))
     * @param res
     */
    handler(app, req, res) {
        const orderBy = req.query.p9 || 'create_date desc';
        const limit   = parseInt(req.query.p10) || 1000;
        const shardID = req.query.p11 || undefined;
        const where   = {
            transaction_date_begin: req.query.p0,
            transaction_date_end  : req.query.p1,
            node_id_origin        : req.query.p2,
            is_stable             : req.query.p3,
            is_parent             : req.query.p4,
            is_timeout            : req.query.p5,
            create_date_begin     : req.query.p6,
            create_date_end       : req.query.p7,
            status                : req.query.p8
        };

        if (['p12', 'p13', 'p14', 'p15', 'p16'].some(name => req.query[name] !== undefined && req.query[name] !== '')) {
            return this._filtered(req, res, where, orderBy, limit, shardID);
        }

        database.applyShards((dbShardID) => {
            const transactionRepository = database.getRepository('transaction', dbShardID);
            if (!transactionRepository) {
                return Promise.resolve([]);
            }
            return transactionRepository.listTransactions({
                ...where,
                shard_id: shardID
            }, orderBy, limit);
        }, orderBy, limit, shardID).then(data => {
            data.forEach(row => row['transaction_date'] = Math.floor(row.transaction_date.getTime() / 1000));
            res.send(data);
        }).catch(e => res.send({
            api_status : 'fail',
            api_message: `unexpected generic api error: (${e})`
        }));
    }

    // the list with the filters added since: version, node_id_proxy, node_id,
    // the count alone, each row's parents and outputs
    _filtered(req, res, where, orderBy, limit, shardID) {
        if (req.query.p14 && !isNodeID(req.query.p14)) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p14<node_id> is not a node id'
            });
        }
        if (!/^`?\w+`?(\.\w+)?( (asc|desc))?$/i.test(String(orderBy).trim())) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p9<order_by> must be a column, then asc or desc'
            });
        }
        const countOnly = isFlag(req.query.p15);
        const options   = {
            nodeID: req.query.p14 || undefined,
            countOnly,
            detail: isFlag(req.query.p16)
        };
        database.applyShards((dbShardID) => {
            const transactionRepository = database.getRepository('transaction', dbShardID);
            if (!transactionRepository) {
                return Promise.resolve([]);
            }
            return transactionRepository.listTransactionFiltered({
                ...where,
                version      : req.query.p12 || undefined,
                node_id_proxy: req.query.p13 || undefined
            }, options, orderBy, limit, shardID);
        }, countOnly ? undefined : orderBy, countOnly ? undefined : limit, shardID).then(data => {
            if (countOnly) {
                return res.send({transaction_count: data.reduce((total, row) => total + (Number(row.transaction_count) || 0), 0)});
            }
            res.send(data);
        }).catch(e => res.send({
            api_status : 'fail',
            api_message: `unexpected generic api error: (${e})`
        }));
    }
}


export default new _l4kaEhMnhjB5yseq();
