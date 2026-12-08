import Endpoint from '../endpoint';
import database from '../../database/database';
import {badRequest, eachShard, failure, isKeyIdentifier, mergeCounterparty, parseCounterpartyCursor, readCounterparty, requestParameters} from '../../core/wallet/ledger-read';


/**
 * api list_wallet_counterparty
 */
class _vRUcZSWAuwJWbqbk extends Endpoint {
    constructor() {
        super('vRUcZSWAuwJWbqbk');
    }

    /**
     * every key a wallet dealt with over every shard, from a cursor on: for
     * each, the transactions the wallet paid it in alone
     * (transaction_paid_count), the ones it paid the wallet in alone
     * (transaction_paid_by_count), the ones with several other keys at once
     * (transaction_broadcast_count: an ad's payout, a message to many), and
     * the newest one's date. cursor is where this read stopped; given back as
     * p1, the next read counts only what is newer, so a client adds it to
     * what it holds. invalid transactions are left out.
     * @param app
     * @param req (p0: address_key_identifier<require>, p1: cursor (as the
     *     last answer gave it; none for the whole history))
     * @param res
     */
    handler(app, req, res) {
        const parameters = requestParameters(req);
        if (!isKeyIdentifier(parameters.p0)) {
            return badRequest(res, 'p0<address_key_identifier> is required');
        }
        const from = parseCounterpartyCursor(parameters.p1);
        if (!from) {
            return badRequest(res, 'p1<cursor> must be a cursor this api answered');
        }
        const cursor = {...from};
        eachShard(database, (repository, shardID) => readCounterparty(repository, parameters.p0, from[shardID] || {
            input : 0,
            output: 0
        }).then(({rows, at}) => {
            cursor[shardID] = at;
            return rows;
        })).then(rows => res.send({
            counterparty_list: mergeCounterparty(rows),
            cursor           : JSON.stringify(cursor)
        })).catch(e => failure(res, e));
    }
}


export default new _vRUcZSWAuwJWbqbk();
