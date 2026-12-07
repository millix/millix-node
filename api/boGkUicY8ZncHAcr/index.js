import Endpoint from '../endpoint';
import database from '../../database/database';
import {badRequest, eachShard, failure, isFlag, isKeyIdentifier, mergeSorted, parseInteger, requestParameters} from '../../core/wallet/ledger-read';

const PAYMENT_LIMIT_MAX = 1000;


/**
 * api list_payment_received
 */
class _boGkUicY8ZncHAcr extends Endpoint {
    constructor() {
        super('boGkUicY8ZncHAcr');
    }

    /**
     * the payments others made to a key identifier over every shard, newest
     * stored first, a page at a time: its outputs other than the fee, the
     * wallet's own moves (every input the key's) and invalid transactions
     * left out. each row has the first other key that paid in it
     * (address_key_identifier_sender) and how many other keys did
     * (sender_count). cursor_next (the last row's create_date when the page
     * is full) given as p1 asks for the next page. with p3=1 the answer also
     * has the count, the sum and the first date of all of them.
     * @param app
     * @param req (p0: address_key_identifier<require>, p1: create_date_end
     *     (only outputs stored before it), p2: record_limit=20 (at most 1000),
     *     p3: with_total=0)
     * @param res
     */
    handler(app, req, res) {
        const parameters    = requestParameters(req);
        const createDateEnd = parseInteger(parameters.p1);
        const limit         = parseInteger(parameters.p2, 20);
        if (!isKeyIdentifier(parameters.p0)) {
            return badRequest(res, 'p0<address_key_identifier> is required');
        }
        if (createDateEnd === null) {
            return badRequest(res, 'p1<create_date_end> must be a whole number');
        }
        if (limit === null || limit < 1 || limit > PAYMENT_LIMIT_MAX) {
            return badRequest(res, `p2<record_limit> must be a whole number from 1 to ${PAYMENT_LIMIT_MAX}`);
        }
        const key   = parameters.p0;
        const order = {
            columns: ['create_date', 'transaction_id', 'output_position'],
            desc   : true
        };
        Promise.all([
            eachShard(database, repository => repository.listPaymentReceived({
                key,
                createDateEnd
            }, limit)),
            isFlag(parameters.p3) ? eachShard(database, repository => repository.getPaymentReceivedTotal({key}).then(row => [row])) : Promise.resolve(null)
        ]).then(([rows, totals]) => {
            const page   = mergeSorted(rows, order, limit);
            const answer = {
                transaction_output_list: page,
                cursor_next            : page.length === limit ? page[page.length - 1].create_date : null
            };
            if (totals) {
                answer.transaction_output_count = totals.reduce((n, t) => n + (Number(t.transaction_output_count) || 0), 0);
                answer.amount_total             = totals.reduce((n, t) => n + (Number(t.amount_total) || 0), 0);
                const first                     = totals.map(t => t.transaction_date_first).filter(d => d !== null && d !== undefined);
                answer.transaction_date_first   = first.length ? Math.min(...first) : null;
            }
            res.send(answer);
        }).catch(e => failure(res, e));
    }
}


export default new _boGkUicY8ZncHAcr();
