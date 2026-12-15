import Endpoint from '../endpoint';
import walletEscrow from '../../core/wallet/wallet-escrow';
import {paramsOf, fail} from '../shared-escrow-params';


/**
 * api get_shared_escrow_balance
 */
class _NQpm4CGYLWvYZ2BJ extends Endpoint {
    constructor() {
        super('NQpm4CGYLWvYZ2BJ');
    }

    /**
     * a shared escrow's unspent outputs and their sum
     * @param app
     * @param req (p0: {terms<required>: as new_shared_escrow gave them})
     * @param res
     */
    handler(app, req, res) {
        const p = paramsOf(req);
        if (!p || !p.terms) {
            return fail(res, 'p0<{terms}> is required', 400);
        }
        walletEscrow.getSharedEscrowBalance(p.terms)
                    .then(r => res.send({api_status: 'success', ...r}))
                    .catch(e => fail(res, String(e?.message || e)));
    }
}


export default new _NQpm4CGYLWvYZ2BJ();
