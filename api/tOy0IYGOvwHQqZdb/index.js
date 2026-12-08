import Endpoint from '../endpoint';
import database from '../../database/database';
import {badRequest, eachShard, failure, METADATA_ATTRIBUTE_TYPE_ID, parseInteger, requestParameters} from '../../core/wallet/ledger-read';

// the most rows one answer holds
const WINDOW_LIMIT_MAX = 10000;


/**
 * api list_transaction_output_attribute_window
 */
class _tOy0IYGOvwHQqZdb extends Endpoint {
    constructor() {
        super('tOy0IYGOvwHQqZdb');
    }

    /**
     * the data rows (transaction_output_attribute) of each shard between two
     * cursors, the attribute table's own row order, optionally only those
     * whose value contains a text: a client reads what arrived since its
     * last read, or the history a window at a time, without the node reading
     * the whole table. each row has its cursor, the shard it is kept in, its
     * transaction id and date, the value as stored, and its transaction's
     * first input's address and key identifier. shard_list gives every
     * shard's newest cursor. a cursor holds for its shard only.
     * @param app
     * @param req (p0: contains (only rows whose value contains this text),
     *     p1: shard_id (only this shard), p2: cursor_begin=0 (after this
     *     cursor), p3: cursor_end (up to and with this cursor; default the
     *     shard's newest), p4: order="asc" (asc or desc, by cursor), p5:
     *     record_limit=1000 (per shard, at most 10000), p6:
     *     attribute_type_id (default transaction_output_metadata))
     * @param res
     */
    handler(app, req, res) {
        const parameters  = requestParameters(req);
        const cursorBegin = parseInteger(parameters.p2, 0);
        const cursorEnd   = parseInteger(parameters.p3);
        const limit       = parseInteger(parameters.p5, 1000);
        const order       = String(parameters.p4 || 'asc').toLowerCase();
        if (cursorBegin === null || cursorBegin < 0 || cursorEnd === null) {
            return badRequest(res, 'p2<cursor_begin> and p3<cursor_end> must be whole numbers, 0 or more');
        }
        if (limit === null || limit < 1 || limit > WINDOW_LIMIT_MAX) {
            return badRequest(res, `p5<record_limit> must be a whole number from 1 to ${WINDOW_LIMIT_MAX}`);
        }
        if (!['asc', 'desc'].includes(order)) {
            return badRequest(res, 'p4<order> must be asc or desc');
        }
        eachShard(database, (repository, shardID) => repository.getAttributeCursorMax().then(cursorMax => {
            return repository.listAttributeWindow({
                cursorBegin,
                cursorEnd      : cursorEnd === undefined ? cursorMax : cursorEnd,
                contains       : parameters.p0 ? String(parameters.p0) : null,
                attributeTypeID: parameters.p6 || METADATA_ATTRIBUTE_TYPE_ID,
                desc           : order === 'desc',
                limit
            }).then(rows => [
                {
                    shard_id  : shardID,
                    cursor_max: cursorMax,
                    rows      : rows.map(row => ({
                        ...row,
                        cursor_shard_id: shardID
                    }))
                }
            ]);
        }), parameters.p1 || undefined).then(shards => res.send({
            shard_list                       : shards.map(shard => ({
                shard_id  : shard.shard_id,
                cursor_max: shard.cursor_max
            })),
            transaction_output_attribute_list: [].concat(...shards.map(shard => shard.rows))
        })).catch(e => failure(res, e));
    }
}


export default new _tOy0IYGOvwHQqZdb();
