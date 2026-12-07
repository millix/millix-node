import Endpoint from '../endpoint';
import database from '../../database/database';
import {isKeyIdentifier, parseOrder, parsePage, parseSearch, readPage, requestParameters} from '../../core/wallet/wallet-page';


/**
 * api list_unspent_output_page
 */
class _cHANHPnbGAiCEXvA extends Endpoint {
    constructor() {
        super('cHANHPnbGAiCEXvA');
    }

    /**
     * a page of a wallet's unspent outputs in every shard, sorted and counted
     * by the node
     * @param app
     * @param req (p0: address_key_identifier<require>, p1: is_stable (1
     *     stable, 0 pending, empty both), p2: offset=0, p3: record_limit=20
     *     (at most 1000), p4: order_by="transaction_date desc"
     *     (transaction_date, amount or stable_date, a pending output the
     *     latest; asc or desc), p5: search (the start of a transaction id or
     *     an amount))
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
        const page  = parsePage(parameters.p2, parameters.p3);
        const order = parseOrder('unspent', parameters.p4 || 'transaction_date desc');
        if (page.error || !order) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: page.error || 'p4<order_by> must be transaction_date, amount or stable_date, then asc or desc'
            });
        }
        const stable = String(parameters.p1 ?? '');
        const filter = {
            isStable: stable === '1' ? 1 : stable === '0' ? 0 : null,
            search  : parseSearch(parameters.p5)
        };
        readPage(database, {
            ...page,
            order,
            count: repository => repository.countUnspentOutputPage(parameters.p0, filter),
            list : (repository, o, n) => repository.listUnspentOutputPage(parameters.p0, filter, o, n)
        }).then(({count, rows}) => res.send({
            transaction_output_count: count,
            transaction_output_list : rows
        })).catch(e => res.send({
            api_status : 'fail',
            api_message: `unexpected generic api error: (${e})`
        }));
    }
}


export default new _cHANHPnbGAiCEXvA();
