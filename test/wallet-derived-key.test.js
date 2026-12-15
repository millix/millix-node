import {afterEach, beforeEach, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'crypto';
import config from '../core/config/config';
import mutex from '../core/mutex';
import wallet from '../core/wallet/wallet';
import derivedKey from '../api/THlc02Rw560TH8DQ/index';
import sendWithData from '../api/XQmpDjEVF691r2gX/index';
import {newKey, walletKey} from './helper';

// an application seals what it keeps with a key only the active wallet can
// make, and one sealed record of 1800 bytes of text fits in a payment

/**
 * a response that keeps its answer
 */
function response() {
    const res = {
        statusCode: 200,
        status(code) {
            res.statusCode = code;
            return res;
        },
        send(body) {
            res.body = body;
            res.done(body);
            return res;
        }
    };
    res.answered = new Promise(resolve => res.done = resolve);
    return res;
}

function ask(label) {
    const res = response();
    derivedKey.handler(null, {query: label === undefined ? {} : {p0: label}}, res);
    return res;
}

describe('get_wallet_derived_key', () => {
    const original = {};
    let key;

    function open(walletKeyPair) {
        key                        = walletKeyPair;
        wallet.initialized         = true;
        wallet.getActiveWallets    = () => ({wallet: 'extended private key'});
        wallet.getKeyIdentifierKey = () => walletKey(key);
    }

    beforeEach(() => {
        original.initialized         = wallet.initialized;
        original.getActiveWallets    = wallet.getActiveWallets;
        original.getKeyIdentifierKey = wallet.getKeyIdentifierKey;
        open(newKey());
    });

    afterEach(() => {
        wallet.initialized         = original.initialized;
        wallet.getActiveWallets    = original.getActiveWallets;
        wallet.getKeyIdentifierKey = original.getKeyIdentifierKey;
    });

    test('the key is the hmac-sha256 of the prefixed label under the wallet\'s key', () => {
        const res = ask('tangled app: task');
        assert.equal(res.body.api_status, 'success');
        assert.equal(res.body.address_key_identifier, walletKey(key).address_key_identifier);
        assert.equal(res.body.key, crypto.createHmac('sha256', key.private_key).update('millix wallet derived key v1:tangled app: task').digest('hex'));
        assert.match(res.body.key, /^[0-9a-f]{64}$/);
    });

    test('the same wallet and label give the same key every time', () => {
        assert.equal(ask('a').body.key, ask('a').body.key);
    });

    test('another label gives another key', () => {
        assert.notEqual(ask('a').body.key, ask('b').body.key);
    });

    test('another wallet gives another key for the same label', () => {
        const first = ask('a').body.key;
        open(newKey());
        assert.notEqual(ask('a').body.key, first);
    });

    test('the key is not the wallet\'s key and does not hold it', () => {
        const answer = JSON.stringify(ask('a').body);
        assert.equal(answer.includes(key.private_key.toString('hex')), false);
        assert.equal(answer.includes(key.private_key.toString('base64')), false);
    });

    test('a locked wallet has no key', () => {
        wallet.getActiveWallets = () => ({});
        const res = ask('a');
        assert.deepEqual(res.body, {
            api_status : 'fail',
            api_message: 'wallet not loaded'
        });
    });

    test('a wallet that was never loaded has no key', () => {
        wallet.initialized = false;
        assert.equal(ask('a').body.api_message, 'wallet not loaded');
    });

    test('a label is required, of 1 to 128 characters', () => {
        for (const label of [undefined, '', 'x'.repeat(129), ['a', 'b']]) {
            const res = ask(label);
            assert.equal(res.statusCode, 400);
            assert.equal(res.body.api_message, 'p0<label> is required (1 to 128 characters)');
        }
        assert.equal(ask('x'.repeat(128)).body.api_status, 'success');
    });
});

describe('send_transaction_with_data_from_wallet: the size of transaction_output_attribute', () => {
    let lock, locked;

    /**
     * a payload whose transaction_output_attribute is exactly size
     * characters as json
     */
    function payload(size) {
        const attribute = {about: ''};
        attribute.about = 'x'.repeat(size - JSON.stringify(attribute).length);
        assert.equal(JSON.stringify(attribute).length, size);
        return {
            transaction_output_list     : [],
            transaction_output_fee      : {},
            transaction_data            : {},
            transaction_data_type       : 'tangled_messenger',
            transaction_output_attribute: attribute
        };
    }

    async function send(size) {
        const res = response();
        sendWithData.handler(null, {
            method: 'GET',
            query : {p0: JSON.stringify(payload(size))}
        }, res);
        await Promise.race([
            res.answered,
            new Promise(resolve => setTimeout(resolve, 50))
        ]);
        return res;
    }

    beforeEach(() => {
        lock       = mutex.lock;
        locked     = 0;
        // the transaction is built under this lock: reaching it means the
        // payload was taken
        mutex.lock = () => locked++;
    });

    afterEach(() => {
        mutex.lock = lock;
    });

    test('the limit is 4096', () => {
        assert.equal(config.TRANSACTION_OUTPUT_ATTRIBUTE_SIZE_MAX, 4096);
    });

    test('one sealed record of 1800 bytes of text fits', () => {
        // the text in its json, sealed with aes-256-gcm (a 12 byte iv, a 16
        // byte tag), as base64, in the record that names its table and writer
        const text   = crypto.randomBytes(900).toString('hex');
        const sealed = Buffer.concat([
            crypto.randomBytes(12),
            Buffer.from(JSON.stringify({i: 'a'.repeat(32), b: 'b'.repeat(120), a: Date.now(), k: 'job', j: 'c'.repeat(32), d: {title: text.slice(0, 200), what: text.slice(200)}})),
            crypto.randomBytes(16)
        ]).toString('base64');
        const about  = JSON.stringify({object_guid: 'mlxdb.row', object_key: 'd'.repeat(64), blob: {t: 'e'.repeat(120), n: 123456789, by: 'f'.repeat(120), s: sealed}});
        const size   = JSON.stringify({about}).length;
        assert.ok(size > 2048, `the record is larger than the old limit (${size})`);
        assert.ok(size <= config.TRANSACTION_OUTPUT_ATTRIBUTE_SIZE_MAX, `the record fits (${size})`);
    });

    test('an attribute of 4096 characters is taken', async () => {
        const res = await send(4096);
        assert.equal(res.body, undefined);
        assert.equal(locked, 1);
    });

    test('an attribute over the old limit of 2048 is taken', async () => {
        const res = await send(2049);
        assert.equal(res.body, undefined);
        assert.equal(locked, 1);
    });

    test('an attribute of 4097 characters is refused with both sizes', async () => {
        const res = await send(4097);
        assert.equal(locked, 0);
        assert.deepEqual(res.body, {
            api_status : 'fail',
            api_message: 'invalid transaction: must contain a valid transaction_output_attribute (max size = 4096 | current size = 4097)'
        });
    });
});
