import {after, afterEach, beforeEach, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import database from '../database/database';
import wallet from '../core/wallet/wallet';
import consensus from '../core/wallet/wallet-transaction-consensus';
import cache from '../core/cache';
import statSummary from '../api/rKclyiLtHx0dx55M/index';
import {stubRepositories} from './helper';

// the stat summary (get_stat_summary, rKclyiLtHx0dx55M) on stand-in
// repositories: one shard, a wallet whose outputs are counted and summed by
// key identifier, and whole-ledger counts that can be made slow

const KEY            = '1WalletKeyAAAAAAAAAAAAAAAAAAAAAAAA';
const OTHER_KEY      = '1OtherKeyBBBBBBBBBBBBBBBBBBBBBBBBB';
const LEDGER_OUTPUTS = 4000000;   // every unspent output of the ledger, as a count without a key finds

const state = {};
const transactionRepository = {
    countTransactionOutputs: where => {
        state.counted.push(where.address_key_identifier);
        // an undefined key is left out of the query (database.buildQuery): the whole ledger's outputs
        return Promise.resolve(where.address_key_identifier === undefined ? LEDGER_OUTPUTS : (state.unspent[where.address_key_identifier] || 0));
    },
    getWalletBalance               : (keyIdentifier, stable) => Promise.resolve((state.balance[keyIdentifier] || [0, 0])[stable ? 0 : 1]),
    getReceivedTransactionOutputCountByAddressKeyIdentifier: () => Promise.resolve(3),
    countWalletUnstableTransactions: () => Promise.resolve(1),
    countAllUnstableTransactions   : () => state.ledgerCount('count_unstable', 7),
    countAllTransactions           : () => state.ledgerCount('count_all', 9000000)
};

const ask = () => new Promise(resolve => statSummary.handler(null, null, {send: resolve}));

describe('the stat summary\'s wallet balance', () => {
    let restore, walletState;
    beforeEach(() => {
        Object.assign(state, {
            counted    : [],
            unspent    : {[KEY]: 2, [OTHER_KEY]: 1},
            balance    : {[KEY]: [101147749, 0], [OTHER_KEY]: [5, 0]},
            ledgerCalls: 0,
            ledgerCount: (name, value) => (state.ledgerCalls++, Promise.resolve(value))
        });
        restore           = stubRepositories({transaction: transactionRepository});
        walletState       = {
            applyShards        : database.applyShards,
            getDefaultActive   : wallet.getDefaultActiveWallet,
            defaultKeyIdentifier: wallet.defaultKeyIdentifier
        };
        database.applyShards          = func => Promise.all([func('stand-in-shard')]);
        wallet.getDefaultActiveWallet = () => 'wallet-1';
        cache.cache                   = {};
        statSummary.lastWalletId      = '';
        statSummary.lastKeyIdentifier = undefined;
        statSummary.ledgerCounts      = {};
    });
    afterEach(() => {
        restore();
        database.applyShards          = walletState.applyShards;
        wallet.getDefaultActiveWallet = walletState.getDefaultActive;
        wallet.defaultKeyIdentifier   = walletState.defaultKeyIdentifier;
    });
    after(() => cache.stop());

    test('no key yet: nothing is counted for the wallet, nothing is cached, and the next ask once the key is known has the balance', async() => {
        wallet.defaultKeyIdentifier = undefined;   // the wallet is active, its key not read yet (wallet.initialize)
        const before = await ask();
        assert.deepEqual(before.balance, {stable: null, unstable: null});
        assert.equal(before.transaction.transaction_wallet_unspent_count, null);
        assert.equal(state.counted.length, 0, 'the wallet\'s outputs are never counted without its key');
        assert.equal(_.keys(cache.cache['api_stats'] || {}).length, 0, 'nothing of the wallet is cached');

        wallet.defaultKeyIdentifier = KEY;
        const after = await ask();
        assert.deepEqual(after.balance, {stable: 101147749, unstable: 0});
        assert.equal(after.transaction.transaction_wallet_unspent_count, 2);
    });

    test('the latest backlog sample and live counters accompany the cached totals without extra reads', async t => {
        wallet.defaultKeyIdentifier = KEY;
        const stats = {sampled_at_ms: 123, unstable: 12, eligible: 4, net_reduction_per_minute: 3, last_minute: {reopened: 1}};
        const read = t.mock.method(consensus, 'getBacklogStats', () => stats);
        assert.deepEqual((await ask()).transaction.backlog, stats);
        read.mock.mockImplementation(() => ({...stats, eligible: 2}));
        const second = await ask();
        assert.equal(second.transaction.transaction_unstable_count, 7);
        assert.equal(second.transaction.backlog.eligible, 2);
        assert.equal(state.ledgerCalls, 2);
    });

    test('a key that changes clears the wallet\'s cache', async() => {
        wallet.defaultKeyIdentifier = KEY;
        assert.equal((await ask()).balance.stable, 101147749);
        wallet.defaultKeyIdentifier = OTHER_KEY;
        assert.equal((await ask()).balance.stable, 5);
        assert.deepEqual(state.counted, [KEY, OTHER_KEY]);
    });

    test('a wallet over the cap is still answered with its balance, summed at most every five minutes', async() => {
        state.unspent[KEY] = 150000;
        wallet.defaultKeyIdentifier = KEY;
        const first = await ask();
        assert.deepEqual(first.balance, {stable: 101147749, unstable: 0});
        assert.equal(first.transaction.transaction_wallet_unspent_count, 150000);
        const item = cache.cache['api_stats'][`wallet_spent_output_count_and_balance_${KEY}`];
        assert.ok(item.purge_time - Date.now() > 60000, 'its sum is kept for minutes, not seconds');
        await ask();
        assert.equal(state.counted.length, 1, 'asked again: not summed again');
    });

    test('the whole-ledger counts hold up the balance once at the start, never after', async() => {
        wallet.defaultKeyIdentifier = KEY;
        const first = await ask();
        assert.equal(first.transaction.transaction_count, 9000000);
        assert.equal(state.ledgerCalls, 2);

        // the counts now take forever: the balance is answered at once with the last counts
        let release;
        state.ledgerCount = () => (state.ledgerCalls++, new Promise(resolve => release = resolve));
        _.each(_.values(statSummary.ledgerCounts), item => item.time = 0);   // older than their lifetime
        state.balance[KEY] = [200, 0];
        cache.cache = {};
        const second = await Promise.race([ask(), new Promise(resolve => setTimeout(() => resolve('held up'), 1000))]);
        assert.notEqual(second, 'held up');
        assert.equal(second.balance.stable, 200);
        assert.equal(second.transaction.transaction_count, 9000000, 'the last count, while a new one runs');
        const calls = state.ledgerCalls;
        await ask();
        assert.equal(state.ledgerCalls, calls, 'a count already running is never started twice');
        release(9000001);
    });

    test('the first asks at the start wait for one count, not one each', async() => {
        wallet.defaultKeyIdentifier = KEY;
        const answers = await Promise.all([ask(), ask(), ask()]);
        answers.forEach(a => assert.equal(a.transaction.transaction_count, 9000000));
        assert.equal(state.ledgerCalls, 2);
    });
});
