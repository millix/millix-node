import crypto from 'crypto';
import _ from 'lodash';
import base58 from 'bs58';
import Endpoint from '../endpoint';
import wallet from '../../core/wallet/wallet';
import signature from '../../core/crypto/signature';

// what is hashed before the message, so a signature made here is never a
// signature of a transaction or of anything else the wallet's key signs
export const SIGNED_MESSAGE_PREFIX = 'millix signed message v1:\n';
export const SIGNED_MESSAGE_SIZE_MAX = 4096;


/**
 * api sign_message_from_wallet
 */
class _ZF7gdxVLWfzufugw extends Endpoint {
    constructor() {
        super('ZF7gdxVLWfzufugw');
    }

    /**
     * signs a message with the key of the active wallet's key identifier, so
     * a service can tell which wallet sent it: the signature is of the
     * sha256 of SIGNED_MESSAGE_PREFIX and the message, never of the message
     * alone, so it can never stand for a transaction. answers the key
     * identifier, its public key and the signature (base58), which anyone
     * checks with the public key, then checks that the key is the key
     * identifier's
     * @param app
     * @param req (p0: message<required> (1 to 4096 characters))
     * @param res
     * @returns {*}
     */
    handler(app, req, res) {
        const message = req.method === 'POST' ? req.body?.p0 : req.query.p0;
        if (!_.isString(message) || message.length < 1 || message.length > SIGNED_MESSAGE_SIZE_MAX) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: `p0<message> is required (1 to ${SIGNED_MESSAGE_SIZE_MAX} characters)`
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
                  public_key            : publicKey,
                  address_key_identifier: addressKeyIdentifier
              }    = wallet.getKeyIdentifierKey();
        const hash = crypto.createHash('sha256').update(SIGNED_MESSAGE_PREFIX + message).digest();
        res.send({
            api_status            : 'success',
            address_key_identifier: addressKeyIdentifier,
            public_key            : publicKey,
            signature             : signature.sign(hash, privateKey)
        });
    }
}


export default new _ZF7gdxVLWfzufugw();
