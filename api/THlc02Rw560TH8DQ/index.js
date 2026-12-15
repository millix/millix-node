import crypto from 'crypto';
import _ from 'lodash';
import Endpoint from '../endpoint';
import wallet from '../../core/wallet/wallet';

// what is hashed before the label, so this key is never the answer to
// anything else the wallet's key is used for
const DERIVED_KEY_PREFIX = 'millix wallet derived key v1:';


/**
 * api get_wallet_derived_key
 */
class _THlc02Rw560TH8DQ extends Endpoint {
    constructor() {
        super('THlc02Rw560TH8DQ');
    }

    /**
     * gives a key that only the active wallet can make: the hmac-sha256 of
     * a label under the key of the wallet's key identifier. the same wallet
     * and label give the same key on every node; another label or another
     * wallet gives another key; the wallet's key cannot be worked back from
     * it. an application seals what it keeps on disk with this key instead
     * of leaving it in plain text: with the wallet locked there is no key
     * and nothing opens. the key signs nothing: it is not a wallet key and
     * no transaction is valid under it.
     * @param app
     * @param req (p0: label<required> (1 to 128 characters, what the key is
     *     for))
     * @param res
     * @returns {*}
     */
    handler(app, req, res) {
        const label = req.query.p0;
        if (!_.isString(label) || label.length < 1 || label.length > 128) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p0<label> is required (1 to 128 characters)'
            });
        }

        if (!wallet.initialized || _.isEmpty(wallet.getActiveWallets())) {
            return res.send({
                api_status : 'fail',
                api_message: 'wallet not loaded'
            });
        }

        const {
                  private_key           : privateKey,
                  address_key_identifier: addressKeyIdentifier
              } = wallet.getKeyIdentifierKey();
        res.send({
            api_status            : 'success',
            address_key_identifier: addressKeyIdentifier,
            key                   : crypto.createHmac('sha256', privateKey).update(DERIVED_KEY_PREFIX + label).digest('hex')
        });
    }
}


export default new _THlc02Rw560TH8DQ();
