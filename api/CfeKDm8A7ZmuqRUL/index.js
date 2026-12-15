import _ from 'lodash';
import Endpoint from '../endpoint';
import wallet from '../../core/wallet/wallet';
import walletEscrow from '../../core/wallet/wallet-escrow';
import {paramsOf, fail} from '../shared-escrow-params';


/**
 * api new_shared_escrow
 */
class _CfeKDm8A7ZmuqRUL extends Endpoint {
    constructor() {
        super('CfeKDm8A7ZmuqRUL');
    }

    /**
     * makes the terms of a shared escrow and answers its address. nothing is
     * sent and nothing is kept: the caller keeps the terms (every other
     * shared escrow call takes them) and anyone pays into the address
     * @param app
     * @param req (p0: {signer_public_key_list?: [base58 public key] (this
     *     wallet's own key when left off), threshold?: how many must sign (1
     *     when left off), unlock_date<required>: unix seconds, after which
     *     whoever paid in may take back what is left})
     * @param res
     */
    handler(app, req, res) {
        const p = paramsOf(req);
        if (!p || !Number.isInteger(p.unlock_date) || p.unlock_date <= 0 || (p.signer_public_key_list != null && !Array.isArray(p.signer_public_key_list))) {
            return fail(res, 'p0<{unlock_date, signer_public_key_list?, threshold?}> is required', 400);
        }
        if (!wallet.initialized || _.isEmpty(wallet.getActiveWallets())) {
            return fail(res, 'wallet not loaded');
        }
        try {
            res.send({api_status: 'success', ...walletEscrow.newSharedEscrow(p.signer_public_key_list, p.threshold, p.unlock_date)});
        }
        catch (e) {
            fail(res, String(e?.message || e));
        }
    }
}


export default new _CfeKDm8A7ZmuqRUL();
