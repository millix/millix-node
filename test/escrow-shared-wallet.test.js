import {after, before, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import config from '../core/config/config';
import mutex from '../core/mutex';
import wallet from '../core/wallet/wallet';
import escrow from '../core/wallet/escrow';
import walletEscrow from '../core/wallet/wallet-escrow';
import newSharedEscrow from '../api/CfeKDm8A7ZmuqRUL/index';
import getSharedEscrowBalance from '../api/NQpm4CGYLWvYZ2BJ/index';
import sendFromSharedEscrow from '../api/5xqvxgGYRybUSpOZ/index';
import {escrowInput, newKey, now, walletAddress, walletKey} from './helper';

// a shared escrow made, read and paid out of by the wallet that signs for it
// (new_shared_escrow, get_shared_escrow_balance, send_from_shared_escrow)
describe('shared escrow from the wallet (wallet-escrow)', () => {
    const signer   = newKey();
    const other    = newKey();
    const receiver = newKey();
    const restore  = [];
    let sent, inputList;

    function stubMethod(object, name, value) {
        const original = object[name];
        object[name]   = value;
        restore.push(() => object[name] = original);
    }

    before(() => {
        stubMethod(wallet, 'initialized', true);
        stubMethod(wallet, 'getActiveWallets', () => ({wallet: 'extended private key'}));
        stubMethod(wallet, 'getKeyIdentifierKey', () => walletKey(signer));
        stubMethod(walletEscrow, 'getEscrowInputList', () => Promise.resolve(inputList));
        stubMethod(walletEscrow, '_sendEscrowTransaction', (inputs, outputList, by, escrowEntry, attribute) => {
            sent = {inputs, outputList, by, escrowEntry, attribute};
            return Promise.resolve({transaction_id: 'T'.repeat(50)});
        });
    });
    after(() => restore.reverse().forEach(fn => fn()));

    test('made with no signer named, the wallet\'s own key signs, one signature enough', () => {
        const {terms, escrow_address} = walletEscrow.newSharedEscrow(null, null, now() + 86400);
        assert.ok(escrow.isValidMultisigTerms(terms));
        assert.deepEqual(terms.signer_public_key_list, [signer.public_key]);
        assert.equal(terms.threshold, 1);
        assert.equal(escrow_address, escrow.getEscrowAddress(terms).address);
    });

    test('its balance is the sum of its unspent outputs', async() => {
        const {terms} = walletEscrow.newSharedEscrow(null, 1, now() + 86400), address = escrow.getEscrowAddress(terms);
        inputList     = [escrowInput(address, 30000), escrowInput(address, 12000, now() - 60, 1)];
        const r       = await walletEscrow.getSharedEscrowBalance(terms);
        assert.equal(r.balance, 42000);
        assert.equal(r.output_list.length, 2);
    });

    test('the signer pays out to the outputs given, the fee, and the rest back to the escrow', async() => {
        const {terms} = walletEscrow.newSharedEscrow(null, 1, now() + 86400), address = escrow.getEscrowAddress(terms);
        inputList     = [escrowInput(address, 100000)];
        const r       = await walletEscrow.payFromSharedEscrow(terms, [{...walletAddress(receiver), amount: 25000}]);
        assert.equal(r.amount_paid, 25000);
        assert.equal(r.amount_left, 100000 - 25000 - config.TRANSACTION_FEE_PROXY);
        assert.equal(sent.outputList.length, 2);
        assert.equal(sent.outputList[1].address_base, address.address_base);
        assert.equal(sent.outputList[1].amount, r.amount_left);
        assert.deepEqual(_.pick(sent.escrowEntry, ['address_base', 'action']), {address_base: address.address_base, action: 'sign'});
        assert.deepEqual(sent.escrowEntry.terms, terms);
        assert.equal(sent.by.public_key, signer.public_key);
    });

    test('what rides beside the payment goes with it, beside the escrow\'s own entry; too large, or naming escrow, it is refused', async() => {
        const {terms} = walletEscrow.newSharedEscrow(null, 1, now() + 86400);
        inputList     = [escrowInput(escrow.getEscrowAddress(terms), 100000)];
        await walletEscrow.payFromSharedEscrow(terms, [{...walletAddress(receiver), amount: 1000}], {about: '{"object_guid":"task.row"}'});
        assert.equal(sent.attribute.about, '{"object_guid":"task.row"}');
        await assert.rejects(walletEscrow.payFromSharedEscrow(terms, [{...walletAddress(receiver), amount: 1000}], {about: 'x'.repeat(config.TRANSACTION_OUTPUT_ATTRIBUTE_SIZE_MAX)}), e => e === 'escrow_output_attribute_invalid');
        await assert.rejects(walletEscrow.payFromSharedEscrow(terms, [{...walletAddress(receiver), amount: 1000}], {escrow: []}), e => e === 'escrow_output_attribute_invalid');
    });

    test('a wallet that does not sign for it, one that needs more signatures, or too little in it is refused', async() => {
        const theirs = escrow.newMultisigTerms([other.public_key], 1, now() + 86400);
        inputList    = [escrowInput(escrow.getEscrowAddress(theirs), 100000)];
        await assert.rejects(walletEscrow.payFromSharedEscrow(theirs, [{...walletAddress(receiver), amount: 1000}]), e => e === 'escrow_not_a_signer');
        const two = escrow.newMultisigTerms([signer.public_key, other.public_key], 2, now() + 86400);
        await assert.rejects(walletEscrow.payFromSharedEscrow(two, [{...walletAddress(receiver), amount: 1000}]), e => e === 'escrow_needs_more_signatures');
        const {terms} = walletEscrow.newSharedEscrow(null, 1, now() + 86400);
        inputList     = [escrowInput(escrow.getEscrowAddress(terms), 1000)];
        await assert.rejects(walletEscrow.payFromSharedEscrow(terms, [{...walletAddress(receiver), amount: 1000}]), e => e === 'escrow_balance_too_small');
    });

    function call(endpoint, p0) {
        const res = {statusCode: 200, status(code) { res.statusCode = code; return res; }, send(body) { res.body = body; res.done(body); return res; }};
        res.answered = new Promise(resolve => res.done = resolve);
        endpoint.handler(null, {method: 'POST', body: {p0}, query: {}}, res);
        return res.answered.then(() => res);
    }

    test('through the api: make, read the balance, pay out; a call without its parameters is refused', async() => {
        const made = await call(newSharedEscrow, {unlock_date: now() + 86400});
        assert.equal(made.body.api_status, 'success');
        assert.equal(made.body.escrow_address, escrow.getEscrowAddress(made.body.terms).address);
        inputList = [escrowInput(escrow.getEscrowAddress(made.body.terms), 50000)];
        const balance = await call(getSharedEscrowBalance, {terms: made.body.terms});
        assert.equal(balance.body.balance, 50000);
        const paid = await call(sendFromSharedEscrow, {terms: made.body.terms, transaction_output_list: [{...walletAddress(receiver), amount: 10000}]});
        assert.equal(paid.body.api_status, 'success');
        assert.equal(paid.body.transaction_id, 'T'.repeat(50));
        assert.equal(paid.body.amount_left, 50000 - 10000 - config.TRANSACTION_FEE_PROXY);
        const bad = await call(newSharedEscrow, {});
        assert.equal(bad.statusCode, 400);
        assert.equal((await call(sendFromSharedEscrow, {terms: made.body.terms})).statusCode, 400);
    });
});
