import {test} from 'node:test';
import assert from 'node:assert/strict';
import {openLedger} from './transaction-ledger';
import cache from '../core/cache';
import config from '../core/config/config';
import database from '../database/database';
import wallet from '../core/wallet/wallet';
import walletSync from '../core/wallet/wallet-sync';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';
import peer from '../net/peer';
import {buildTransaction, escrowInput, newKey, now, walletAddress} from './helper';

// a payment ruled invalid on its peers' word alone is checked again after a
// wait, and a payment the peers split on ends settled

async function setup(t) {
    const {main} = await openLedger(t);
    const sender = newKey(), recipient = newKey();
    const amount = 2000 + config.TRANSACTION_FEE_PROXY;
    const funding = buildTransaction({
        inputList      : [escrowInput(walletAddress(recipient), amount + config.TRANSACTION_FEE_PROXY)],
        outputList     : [{...walletAddress(sender), amount}],
        signerList     : [recipient],
        transactionDate: now() - 30
    });
    const payment = buildTransaction({
        inputList : [{...escrowInput(walletAddress(sender), amount, funding.transaction_date), output_transaction_id: funding.transaction_id}],
        outputList: [{...walletAddress(recipient), amount: 2000}],
        signerList: [sender]
    });
    for (const transaction of [funding, payment]) {
        await main.addTransactionFromObject({...structuredClone(transaction), transaction_date: new Date(transaction.transaction_date * 1000).toISOString()}, true);
    }
    await main.setTransactionAsStable(funding.transaction_id);
    await main.setOutputAsStable(funding.transaction_id);
    const id = payment.transaction_id;
    const clear = () => {
        main.clearTransactionObjectCache(id);
        main.clearTransactionObjectCache(funding.transaction_id);
    };
    t.after(clear);
    t.after(() => cache.removeCacheItem('validation', id));
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    consensus._invalidOnPeersWord = {};
    const saved = t.mock.method(consensus, '_saveInvalidOnPeersWord', () => {});
    t.mock.method(network, 'getWebSocketByID', () => ({}));
    t.mock.method(wallet, 'requestTransactionFromNetwork', async () => {});
    t.mock.method(peer, 'transactionSyncRequest', async () => {});
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    t.mock.method(walletSync, 'syncTransactionSpendingOutputs', () => {});
    t.mock.method(consensus, 'resetInputsSpentByTransaction', async () => {});
    t.mock.method(consensus, 'resetValidTransactionSpendingFromInvalidTransaction', async () => {});
    // every shard is this one ledger
    t.mock.method(database, 'applyShards', fn => Promise.resolve(fn('main')).then(r => r ?? []));
    t.mock.method(database, 'firstShards', fn => fn('main'));
    t.mock.method(database, 'getRepository', () => main);
    const round = () => consensus._consensusRoundState[id] = {
        transaction                       : payment,
        active                            : true,
        consensus_round_count             : 0,
        consensus_round_validation_count  : 0,
        consensus_round_invalid_count     : 0,
        consensus_round_double_spend_count: 0,
        consensus_round_not_found_count   : 0,
        consensus_round_response          : [{}],
        consensus_round_node_discard      : new Set(),
        requestPeerValidation             : t.mock.fn(),
        resolve                           : t.mock.fn()
    };
    // one round of the peers' answers: invalid of them say invalid, the rest valid
    let voter = 0;
    const vote = async (invalid) => {
        for (let i = 0; i < config.CONSENSUS_ROUND_NODE_COUNT; i++) {
            const message = i < invalid ? {transaction_id: id, valid: false, cause: 'transaction_invalid', type: 'validation_response'}
                                        : {transaction_id: id, valid: true, type: 'validation_response'};
            await consensus.processTransactionValidationResponse(message, {nodeID: 'voter-' + (voter++)});
        }
        await new Promise(resolve => setTimeout(resolve, 50));
        clear();
    };
    return {main, consensus, id, round, vote, saved};
}

test('a payment the peers split on is ruled invalid on their word, checked again after a wait, and ends settled', {timeout: 30000}, async t => {
    const {main, consensus, id, round, vote} = await setup(t);
    round();
    const most = Math.ceil(2 / 3 * config.CONSENSUS_ROUND_NODE_COUNT); // most say invalid, the rest valid
    for (let r = 0; r < config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX; r++) {
        await vote(most);
    }
    assert.equal((await main.getTransaction(id)).status, 3);
    assert.equal(consensus._invalidOnPeersWord[id].checks, 0);
    assert.ok(consensus._invalidOnPeersWord[id].recheck_at > Date.now());

    // not before its wait is over
    assert.deepEqual(await consensus.recheckInvalidOnPeersWord(), []);
    consensus._invalidOnPeersWord[id].recheck_at = Date.now() - 1;
    assert.deepEqual(await consensus.recheckInvalidOnPeersWord(), [id]);
    assert.notEqual((await main.getTransaction(id)).status, 3);
    assert.equal(consensus._invalidOnPeersWord[id].checks, 1);

    // asked again, the peers now say valid: it settles and nothing is left to check again
    round();
    for (let r = 0; r < config.CONSENSUS_ROUND_VALIDATION_REQUIRED; r++) {
        await vote(0);
    }
    assert.equal((await main.getTransaction(id)).is_stable, 1);
    assert.equal(consensus._invalidOnPeersWord[id], undefined);
});

test('checked again the set number of times, it stays invalid', {timeout: 30000}, async t => {
    const {consensus, id} = await setup(t);
    consensus._keepInvalidOnPeersWord(id);
    for (let i = 0; i < config.CONSENSUS_INVALID_RECHECK_MAX; i++) {
        consensus._invalidOnPeersWord[id].recheck_at = Date.now() - 1;
        assert.deepEqual(await consensus.recheckInvalidOnPeersWord(), [id]);
        consensus._keepInvalidOnPeersWord(id);
    }
    assert.equal(consensus._invalidOnPeersWord[id].checks, config.CONSENSUS_INVALID_RECHECK_MAX);
    assert.equal(consensus._invalidOnPeersWord[id].recheck_at, null);
    assert.deepEqual(await consensus.recheckInvalidOnPeersWord(), []);
});

test('the wait doubles each time; one this node found invalid itself is not checked again', {timeout: 30000}, async t => {
    const {consensus, id} = await setup(t);
    consensus._keepInvalidOnPeersWord(id);
    const first = consensus._invalidOnPeersWord[id].recheck_at - Date.now();
    consensus._invalidOnPeersWord[id].checks = 1;
    consensus._keepInvalidOnPeersWord(id);
    const second = consensus._invalidOnPeersWord[id].recheck_at - Date.now();
    assert.ok(Math.abs(second - 2 * first) < 1000);
    consensus._forgetInvalidOnPeersWord(id);
    assert.equal(consensus._invalidOnPeersWord[id], undefined);
});
