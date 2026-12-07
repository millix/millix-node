import Endpoint from '../endpoint';
import database from '../../database/database';
import {readPage} from '../../core/wallet/wallet-page';
import {badRequest, failure, isKeyIdentifier, PAID_ORDER, parseInteger, parseListOrder, parsePage, requestParameters} from '../../core/wallet/ledger-read';


/**
 * api list_transaction_output_paid
 */
class _vVim6LsH1WkJdjO0 extends Endpoint {
    constructor() {
        super('vVim6LsH1WkJdjO0');
    }

    /**
     * a page of the outputs paid to a key identifier in every shard, each
     * with its transaction's dates, its first input's address and key
     * identifier (who sent it) and the data the transaction carries as
     * stored (attribute_value: no file is decrypted, null when it carries
     * none). invalid transactions are left out.
     * @param app
     * @param req (p0: address_key_identifier<require>, p1: address (only the
     *     outputs to this one address of the key), p2: date_begin
     *     (transaction_date), p3: create_date_begin (when the node stored the
     *     transaction), p4: contains (only outputs of transactions whose data
     *     contains this text), p5: include_fee=1 (0 leaves out the fee
     *     output, position -1), p6: offset=0, p7: record_limit=20 (at most
     *     1000), p8: order_by="create_date asc" (create_date or
     *     transaction_date; asc or desc))
     * @param res
     */
    handler(app, req, res) {
        const parameters = requestParameters(req);
        if (!isKeyIdentifier(parameters.p0)) {
            return badRequest(res, 'p0<address_key_identifier> is required');
        }
        const dateBegin       = parseInteger(parameters.p2);
        const createDateBegin = parseInteger(parameters.p3);
        if (dateBegin === null || createDateBegin === null) {
            return badRequest(res, 'p2<date_begin> and p3<create_date_begin> must be whole numbers');
        }
        const page  = parsePage(parameters.p6, parameters.p7);
        const order = parseListOrder(PAID_ORDER.columns, PAID_ORDER.tail, parameters.p8 || 'create_date asc');
        if (page.error || !order) {
            return badRequest(res, page.error || 'p8<order_by> must be create_date or transaction_date, then asc or desc');
        }
        const filter = {
            key       : parameters.p0,
            address   : parameters.p1 || null,
            dateBegin,
            createDateBegin,
            contains  : parameters.p4 ? String(parameters.p4) : null,
            includeFee: !['0', 0, false, 'false'].includes(parameters.p5)
        };
        readPage(database, {
            ...page,
            order,
            count: repository => repository.countOutputPaid(filter),
            list : (repository, o, n) => repository.listOutputPaid(filter, o, n)
        }).then(({count, rows}) => res.send({
            transaction_output_count: count,
            transaction_output_list : rows
        })).catch(e => failure(res, e));
    }
}


export default new _vVim6LsH1WkJdjO0();
