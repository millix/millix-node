import _ from 'lodash';
import Endpoint from '../endpoint';
import wallet from '../../core/wallet/wallet';
import walletEscrow from '../../core/wallet/wallet-escrow';
import {paramsOf, fail} from '../shared-escrow-params';


/**
 * api send_from_shared_escrow
 */
class _5xqvxgGYRybUSpOZ extends Endpoint {
    constructor() {
        super('5xqvxgGYRybUSpOZ');
    }

    /**
     * pays out of a shared escrow the active wallet signs for, when one
     * signature is enough: to the outputs given, the fee, and what is left
     * back to the escrow's own address
     * @param app
     * @param req (p0: {terms<required>, transaction_output_list<required>:
     *     [{address_base, address_version, address_key_identifier, amount}],
     *     transaction_output_attribute?: what rides beside the payment, as
     *     send_transaction_with_data_from_wallet takes it})
     * @param res
     */
    handler(app, req, res) {
        const p = paramsOf(req);
        if (!p || !p.terms || !Array.isArray(p.transaction_output_list)) {
            return fail(res, 'p0<{terms, transaction_output_list}> is required', 400);
        }
        if (!wallet.initialized || _.isEmpty(wallet.getActiveWallets())) {
            return fail(res, 'wallet not loaded');
        }
        walletEscrow.payFromSharedEscrow(p.terms, p.transaction_output_list, p.transaction_output_attribute || {})
                    .then(r => res.send({api_status: 'success', transaction_id: r.transaction?.transaction_id, amount_paid: r.amount_paid, amount_left: r.amount_left}))
                    .catch(e => fail(res, String(e?.message || e)));
    }
}


export default new _5xqvxgGYRybUSpOZ();
