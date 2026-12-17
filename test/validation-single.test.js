import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import config from '../core/config/config';
import genesis from '../core/genesis/genesis-config';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import wallet from '../core/wallet/wallet';
import signature from '../core/crypto/signature';
import walletUtils from '../core/wallet/wallet-utils';
import {Database} from '../database/database';
import Shard from '../database/shard';
import {isMysql} from './database';
import {buildTransaction, escrowInput, newKey, now, walletAddress} from './helper';
import {openLedger} from './transaction-ledger';

async function store(t, main, transaction) {
    await main.addTransactionFromObject({
        ...structuredClone(transaction),
        transaction_date: new Date(transaction.transaction_date * 1000).toISOString()
    }, true);
    t.after(() => main.clearTransactionObjectCache(transaction.transaction_id));
    return transaction.transaction_id;
}

const validate = (main, id, options) => main.getTransactionObject(id, {readOnly: true, forValidation: true, ...options});

test('one indexed read preserves the complete validation evidence, signer binding and mutable flags', {timeout: 30000}, async t => {
    const {main, update} = await openLedger(t);
    const signerList = [newKey(), newKey()];
    const transaction = buildTransaction({
        inputList: signerList.map((owner, i) => escrowInput(walletAddress(owner), 5000, undefined, i)),
        outputList: signerList.map(owner => ({...walletAddress(owner), amount: 2000})),
        signerList,
        metadata: {note: 'nested', list: [0, true, 'data']}
    });
    const id = await store(t, main, transaction);
    await update('UPDATE transaction_signature SET signer_data = NULL WHERE transaction_id = ?', id);
    await update('UPDATE transaction_input SET is_double_spend = 1 WHERE transaction_id = ?', id);
    await update('UPDATE transaction_output SET status = 3 WHERE transaction_id = ?', id);
    await main.setTransactionAsStable(id);
    const expected = await main.getTransactionObject(id, {readOnly: true});
    const query = t.mock.method(main.database, isMysql ? 'query' : 'all');
    const stored = await validate(main, id);
    assert.deepEqual(stored, expected);
    assert.deepEqual(walletUtils.normalizeStoredTransaction(main, stored, id), transaction);
    assert.equal(query.mock.callCount(), 1);
    if (!isMysql) {
        const [sql, params] = query.mock.calls[0].arguments;
        const plan = await promisify(main.database.all).call(main.database, 'EXPLAIN QUERY PLAN ' + sql, params);
        assert.equal(plan.filter(row => row.detail.startsWith('SEARCH ')).length, 7);
        assert.ok(!plan.some(row => row.detail.startsWith('SCAN ')));
    }
    await update('UPDATE address_attribute SET status = 3 WHERE address_base = ?', signerList[0].address_base);
    assert.equal(walletUtils.normalizeStoredTransaction(main, await validate(main, id), id), null);
});

async function chain(t, length = 12) {
    const ledger = await openLedger(t);
    const {main} = ledger;
    const owner = newKey();
    const address = walletAddress(owner);
    let amount = 10000 + length * config.TRANSACTION_FEE_PROXY;
    let input = escrowInput(address, amount, now() - length * 2 - 60);
    const ids = [];
    const transactions = [];
    for (let i = 0; i < length; i++) {
        amount -= config.TRANSACTION_FEE_PROXY;
        const tx = buildTransaction({
            inputList: [input], outputList: [{...address, amount}], signerList: [owner], transactionDate: now() - 2 * (length - i)
        });
        transactions.push(tx);
        ids.push(await store(t, main, tx));
        input = {...escrowInput(address, amount, tx.transaction_date), output_transaction_id: tx.transaction_id};
    }
    await main.setTransactionAsStable(ids[0]);
    await main.setOutputAsStable(ids[0]);
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const context = consensus._createValidationContext();
    const validateTip = () => consensus._validateSpend(ids.at(-1), context, 0);
    return {...ledger, ids, transactions, address, owner, context, validateTip};
}

test('a chain prefetches funding bodies and checks competitors independently at every non-stable step', {timeout: 30000}, async t => {
    const {main, ids, context, validateTip} = await chain(t, 38);
    const query = t.mock.method(main.database, isMysql ? 'query' : 'all');
    const lookup = t.mock.method(main, 'listCompetingTransactionInputs');
    await validateTip();
    assert.deepEqual(lookup.mock.calls.map(call => call.arguments[0]), ids.slice(1).reverse());
    // Three initial bodies, three bounded windows (16 + 16 + 2)
    // and a fresh read at the stable boundary.
    assert.equal(context.work.snapshot().prefetchedAncestors, 31);
    assert.equal(query.mock.callCount(), 7 + ids.length - 1);
    if (!isMysql) {
        const [sql, params] = query.mock.calls.find(call => call.arguments[0].includes('WITH RECURSIVE funding')).arguments;
        const plan = await promisify(main.database.all).call(main.database, 'EXPLAIN QUERY PLAN ' + sql, params);
        assert.ok(!plan.some(row => /^SCAN (?!f$|funding$)/.test(row.detail)));
    }
});

test('a locally invalid competing spend arriving after a funding read still wins on signed evidence', {timeout: 30000}, async t => {
    const {main, ids, transactions, owner, address, validateTip} = await chain(t);
    const target = transactions[4];
    const rival = buildTransaction({
        inputList: target.transaction_input_list, signerList: [owner],
        outputList: [{...address, amount: target.transaction_output_list.find(output => output.output_position === 0).amount}],
        transactionDate: target.transaction_date - 1
    });
    const read = main.getTransactionObject.bind(main);
    let arrived = false;
    t.mock.method(main, 'getTransactionObject', async (id, options) => {
        const row = await read(id, options);
        if (!arrived && options?.funding?.has(ids[4])) {
            arrived = true;
            await store(t, main, rival);
            await main.invalidateTransaction(rival.transaction_id);
        }
        return row;
    });
    const checks = t.mock.method(signature, 'verify');
    await assert.rejects(validateTip(), {cause: 'transaction_double_spend', transaction_id_fail: ids[4]});
    assert.ok(arrived);
    assert.ok(checks.mock.calls.some(call => call.arguments[1] === rival.transaction_signature_list[0].signature));
});

test('a damaged speculative body cannot bypass verification, trigger recovery or poison its child', {timeout: 30000}, async t => {
    const {main, ids, validateTip} = await chain(t);
    const read = main.getTransactionObject.bind(main);
    let corrupt = false;
    const requests = t.mock.method(main, 'getTransactionObject', async (id, options) => {
        const row = await read(id, options);
        if (!corrupt && options?.funding?.has(ids[4])) {
            corrupt = true;
            options.funding.get(ids[4]).transaction_output_list[0].amount++;
        }
        return row;
    });
    const recover = t.mock.method(wallet, 'recoverTransaction', () => {});
    await validateTip();
    assert.ok(corrupt);
    assert.ok(requests.mock.calls.some(call => call.arguments[0] === ids[4]));
    assert.equal(recover.mock.callCount(), 0);
});

test('stable, disputed and legacy signer records require a fresh read at their own step', {timeout: 30000}, async t => {
    const {main, update, ids, validateTip} = await chain(t);
    await update('UPDATE transaction_signature SET signer_data = NULL WHERE transaction_id = ?', ids[6]);
    await update('UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?', ids[4]);
    const read = t.mock.method(main, 'getTransactionObject');
    await validateTip();
    const requested = read.mock.calls.map(call => call.arguments[0]);
    assert.ok([ids[6], ids[4], ids[0]].every(id => requested.includes(id)));
});

test('a failed ancestor projection retries the demanded ID and preserves an unavailable read', {timeout: 30000}, async t => {
    const {main, ids, validateTip} = await chain(t);
    const query = main._allRows.bind(main);
    const retries = [];
    t.mock.method(main, '_allRows', async (sql, params) => {
        if (sql.includes('WITH RECURSIVE funding')) {
            throw new Error('malformed JSON in a speculative row');
        }
        if (sql.includes('AS transaction_signature_list')) {
            retries.push(params.at(-1));
            if (params.at(-1) === ids[6]) {
                throw new Error('database unavailable');
            }
        }
        return query(sql, params);
    });
    await assert.rejects(validateTip(), {cause: 'peer_error', transaction_id_fail: ids[6]});
    assert.deepEqual(retries, ids.slice(6).reverse());
});

test('a shard opened after startup can resolve a legacy signer and signed output attributes', {timeout: 30000}, async t => {
    const {main, openShard, update} = await openLedger(t);
    const signer = newKey();
    const tx = buildTransaction({
        inputList: [escrowInput(walletAddress(signer), 5000)],
        outputList: [{...walletAddress(signer), amount: 2000}],
        signerList: [signer],
        metadata: {note: 'on the new shard'}
    });
    const id = await store(t, main, tx);
    await update('UPDATE transaction_signature SET signer_data = NULL WHERE transaction_id = ?', id);
    const shard = await openShard('new-shard');
    await shard.addTransactionFromShardObject(await main.getTransactionObject(id, {readOnly: true}), true);
    t.after(() => shard.clearTransactionObjectCache(id));
    const db = new Database();
    db.repositories = {address: main.addressRepository, normalization: main.normalizationRepository};
    t.mock.method(Shard.prototype, 'initialize', function() {
        this.database = shard.database;
        return this._initializeTables();
    });
    await db.addShard({shard_id: 'new-shard', schema_path: '', schema_name: 'test'}, true);
    const repository = db.getRepository('transaction', 'new-shard');
    const stored = await validate(repository, id);
    assert.deepEqual(walletUtils.normalizeStoredTransaction(repository, stored, id), tx);
});

test('a missing header, pending signature recovery and legacy genesis remain distinct', {timeout: 30000}, async t => {
    const {main, update} = await openLedger(t);
    const pending = Promise.resolve();
    main._missingSignatureRecoveries.set('pending', pending);
    const missing = t.mock.fn();
    assert.equal(await validate(main, 'absent', {onMissingSignatures: missing}), null);
    assert.equal(missing.mock.callCount(), 0);
    assert.equal(await validate(main, 'pending', {onMissingSignatures: missing}), null);
    assert.equal(missing.mock.calls[0].arguments[0], pending);
    await update("INSERT INTO `transaction` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash) VALUES (?, 's', 1, 'n', 'h')",
        genesis.genesis_transaction);
    const expected = await main.getTransactionObject(genesis.genesis_transaction, {readOnly: true});
    assert.deepEqual(await validate(main, genesis.genesis_transaction), expected);
});
