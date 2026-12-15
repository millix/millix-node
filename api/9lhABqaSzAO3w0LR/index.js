import Endpoint from '../endpoint';
import wallet from '../../core/wallet/wallet';
import walletUtils from '../../core/wallet/wallet-utils';


/**
 * api sync_wallet_transaction_all
 */
class _9lhABqaSzAO3w0LR extends Endpoint {
    constructor() {
        super('9lhABqaSzAO3w0LR');
    }

    /**
     * asks every connected peer for every transaction that pays to or spends
     * from a wallet key identifier, spent or not, a page at a time. what
     * arrives is taken in as any synced transaction. for a node that began
     * following a wallet after its payments were made
     * @param app
     * @param req (p0: address_key_identifier<required>)
     * @param res
     */
    handler(app, req, res) {
        const addressKeyIdentifier = req.query.p0;
        if (!walletUtils.isValidAddress(addressKeyIdentifier)) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p0<address_key_identifier> is required'
            });
        }
        res.send({
            api_status : 'success',
            peers_asked: wallet.syncWalletTransactionsAll(addressKeyIdentifier)
        });
    }
}


export default new _9lhABqaSzAO3w0LR();
