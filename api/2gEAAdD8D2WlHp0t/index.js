import Endpoint from '../endpoint';
import database from '../../database/database';
import {isKeyIdentifier, parseOrder, parsePage, parseSearch, readPage, requestParameters} from '../../core/wallet/wallet-page';


/**
 * api list_wallet_transaction_page
 */
class _2gEAAdD8D2WlHp0t extends Endpoint {
    constructor() {
        super('2gEAAdD8D2WlHp0t');
    }

    /**
     * a page of a wallet's transactions over its whole history in every
     * shard, sorted and counted by the node, with what each moved for the
     * wallet (amount_net) and whether it was the wallet's own move (is_own)
     * @param app
     * @param req (p0: address_key_identifier<require>, p1: offset=0, p2:
     *     record_limit=20 (at most 1000), p3: order_by="transaction_date
     *     desc" (transaction_date, amount or type; asc or desc), p4:
     *     include_own=1 (0 leaves out the wallet's own moves), p5: search
     *     (the start of a transaction id, an amount or a key identifier))
     * @param res
     */
    handler(app, req, res) {
        const parameters = requestParameters(req);
        if (!isKeyIdentifier(parameters.p0)) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p0<address_key_identifier> is required'
            });
        }
        const page  = parsePage(parameters.p1, parameters.p2);
        const order = parseOrder('transaction', parameters.p3 || 'transaction_date desc');
        if (page.error || !order) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: page.error || 'p3<order_by> must be transaction_date, amount or type, then asc or desc'
            });
        }
        const filter = {
            own   : !['0', 0, false, 'false'].includes(parameters.p4),
            search: parseSearch(parameters.p5)
        };
        readPage(database, {
            ...page,
            order,
            count: repository => repository.countWalletTransactionPage(parameters.p0, filter),
            list : (repository, o, n) => repository.listWalletTransactionPage(parameters.p0, filter, o, n)
        }).then(({count, rows}) => res.send({
            transaction_count: count,
            transaction_list : rows
        })).catch(e => res.send({
            api_status : 'fail',
            api_message: `unexpected generic api error: (${e})`
        }));
    }
}


export default new _2gEAAdD8D2WlHp0t();
