import database from '../../database/database';
import Endpoint from '../endpoint';
import _ from 'lodash';
import {isFlag, outputAmounts} from '../../core/wallet/ledger-read';


/**
 * api list_transaction_input
 */
class _I3EoELuQCmqwvp8C extends Endpoint {
    constructor() {
        super('I3EoELuQCmqwvp8C');
    }

    /**
     * returns records from table transaction_input that match the provided
     * parameters.  it returns the newest records by default
     * @param app
     * @param req (p0: transaction_id, p1: date_begin, p2: date_end, p3:
     *     address_key_identifier, p4: is_double_spend, p5:
     *     double_spend_date_begin, p6: double_spend_date_end, p7:
     *     output_transaction_id, p8: output_position, p9:
     *     order_by="create_date desc", p10: record_limit=1000, p11: shard_id,
     *     p12: with_output_amount=0 (1 adds to each input output_amount: the
     *     amount of the output it spends, from any shard; null when the node
     *     does not hold it)
     * @param res
     */
    handler(app, req, res) {
        const orderBy = req.query.p9 || 'create_date desc';
        const limit   = parseInt(req.query.p10) || 1000;
        const shardID = req.query.p11 || undefined;

        database.applyShards((dbShardID) => {
            const transactionRepository = database.getRepository('transaction', dbShardID);
            if (!transactionRepository) {
                return Promise.resolve([]);
            }
            return transactionRepository.listTransactionInput({
                'transaction_input.transaction_id': req.query.p0,
                transaction_date_begin            : req.query.p1,
                transaction_date_end              : req.query.p2,
                address_key_identifier            : req.query.p3,
                is_double_spend                   : req.query.p4,
                double_spend_date_begin           : req.query.p5,
                double_spend_date_end             : req.query.p6,
                output_transaction_id             : req.query.p7,
                output_position                   : req.query.p8,
                'transaction_input.shard_id'      : shardID
            }, orderBy, limit);
        }, orderBy, limit, shardID)
                .then(data => _.uniqBy(data, i => `${i.transaction_id}_${i.input_position}`))
                .then(data => !isFlag(req.query.p12) ? data : outputAmounts(database, data.map(input => ({
                    transaction_id : input.output_transaction_id,
                    output_position: input.output_position
                }))).then(amounts => {
                    data.forEach(input => {
                        const amount        = amounts.get(`${input.output_transaction_id}:${input.output_position}`);
                        input.output_amount = amount === undefined ? null : amount;
                    });
                    return data;
                }))
                .then(data => res.send(data))
                .catch(e => res.send({
                    api_status : 'fail',
                    api_message: `unexpected generic api error: (${e})`
                }));
    }
}


export default new _I3EoELuQCmqwvp8C();
