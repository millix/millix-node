import {afterEach, beforeEach, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import base58 from 'bs58';
import config from '../core/config/config';
import mutex from '../core/mutex';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import signature from '../core/crypto/signature';
import signMessage, {SIGNED_MESSAGE_PREFIX} from '../api/ZF7gdxVLWfzufugw/index';
import {newKey, walletKey} from './helper';

// a service tells which wallet sent a message: signed with the wallet's own key over a prefix no transaction carries

function ask(message, method = 'POST') {
    const res = {statusCode: 200, status(code) { res.statusCode = code; return res; }, send(body) { res.body = body; return res; }};
    signMessage.handler(null, method === 'POST' ? {method, body: {p0: message}, query: {}} : {method, query: {p0: message}}, res);
    return res;
}

describe('sign_message_from_wallet', () => {
    const original = {};
    let key;
    beforeEach(() => {
        for (const k of ['initialized', 'getActiveWallets', 'getKeyIdentifierKey']) {
            original[k] = wallet[k];
        }
        key                        = newKey();
        wallet.initialized         = true;
        wallet.getActiveWallets    = () => ({wallet: 'extended private key'});
        wallet.getKeyIdentifierKey = () => walletKey(key);
    });
    afterEach(() => Object.assign(wallet, original));

    test('the signature checks with the wallet\'s public key over the prefix and the message, and that key is the key identifier\'s', () => {
        const {body} = ask('{"what":"hello"}');
        assert.equal(body.api_status, 'success');
        assert.equal(body.address_key_identifier, key.address_base);
        assert.equal(body.public_key, key.public_key);
        const hash = crypto.createHash('sha256').update(SIGNED_MESSAGE_PREFIX + '{"what":"hello"}').digest();
        assert.ok(signature.verify(hash, body.signature, body.public_key));
        assert.equal(walletUtils.getAddressFromPublicKey(base58.decode(body.public_key)), body.address_key_identifier);
    });

    test('the signature is never one of the message alone', () => {
        const {body} = ask('abc');
        assert.ok(!signature.verify(crypto.createHash('sha256').update('abc').digest(), body.signature, body.public_key));
    });

    test('a message is required, of 1 to 4096 characters; a locked wallet signs nothing', () => {
        assert.equal(ask('').statusCode, 400);
        assert.equal(ask('x'.repeat(4097)).statusCode, 400);
        assert.equal(ask('x'.repeat(4096)).body.api_status, 'success');
        wallet.initialized = false;
        assert.equal(ask('abc').body.api_message, 'wallet not loaded');
    });
});
