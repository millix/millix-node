import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import config, {SHARD_ZERO_NAME} from '../core/config/config';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import wallet from '../core/wallet/wallet';
import database from '../database/database';
import Transaction from '../database/repositories/transaction';
import {settleDelay} from '../core/wallet/spend-rules';

const schema = readFileSync(path.join(__dirname, '../scripts/initialize-millix-shard-sqlite3.sql'), 'utf8');
const walletKey = 'wallet-key';
const externalKey = 'external-key';

async function openShard(t, shardID) {
    const connection = new sqlite3.Database(':memory:');
    connection.shardID = shardID;
    t.after(() => new Promise((resolve, reject) => connection.close(error => error ? reject(error) : resolve())));
    await new Promise((resolve, reject) => connection.exec(schema, error => error ? reject(error) : resolve()));
    return new Transaction(connection);
}

async function setup(t, consensus = new WalletTransactionConsensus()) {
    const [main, other] = await Promise.all([openShard(t, SHARD_ZERO_NAME), openShard(t, 'other')]);
    const previousShards = database.shards;
    const previousWalletKey = wallet.defaultKeyIdentifier;
    const previousExternalKeys = config.EXTERNAL_WALLET_KEY_IDENTIFIER;
    t.after(() => {
        database.shards = previousShards;
        wallet.defaultKeyIdentifier = previousWalletKey;
        config.EXTERNAL_WALLET_KEY_IDENTIFIER = previousExternalKeys;
    });
    database.shards = {
        [SHARD_ZERO_NAME]: {getRepository: () => main},
        other            : {getRepository: () => other}
    };
    wallet.defaultKeyIdentifier = walletKey;
    config.EXTERNAL_WALLET_KEY_IDENTIFIER = [externalKey];
    t.mock.method(console, 'log', () => {});
    t.mock.method(wallet, 'updateTransactionOutputWithAddressInformation', async outputs => outputs);

    consensus.clearState();
    return {main, other, consensus, now: Math.floor(Date.now() / 1000)};
}

// first seen long enough ago for the global queue, whatever the spend rules
const settled = now => now - settleDelay() - 30;

function runSQL(connection, sql, parameters) {
    return new Promise((resolve, reject) => connection.run(sql, parameters, error => error ? reject(error) : resolve()));
}

async function addTransaction(repository, id, transactionDate, createDate, key = 'non-wallet-key') {
    const connection = repository.database;
    await runSQL(connection, `INSERT INTO \`transaction\`
                              (transaction_id, shard_id, transaction_date, create_date, node_id_origin, payload_hash)
                              VALUES (?, ?, ?, ?, 'origin', 'payload')`, [id, connection.shardID, transactionDate, createDate]);
    await runSQL(connection, `INSERT INTO transaction_output
                              (transaction_id, shard_id, output_position, address, address_key_identifier, amount)
                              VALUES (?, ?, 0, 'address', ?, 1)`, [id, connection.shardID, key]);
}

test('one slot prefers settled funding while the other keeps taking the oldest work', async t => {
    const {main, consensus, now} = await setup(t);
    const select = () => consensus._selectPendingTransaction(consensus._validationReservations);
    const link = (id, source, position = 0) => runSQL(main.database, `INSERT INTO transaction_input
        (transaction_id, shard_id, input_position, output_transaction_id, output_position)
        VALUES (?, ?, ?, ?, 0)`, [id, SHARD_ZERO_NAME, position, source]);
    await addTransaction(main, 'funding', now - 900, now - 900, walletKey);
    await runSQL(main.database, "UPDATE `transaction` SET is_stable = 1 WHERE transaction_id = 'funding'");
    await runSQL(main.database, "UPDATE transaction_output SET is_stable = 1 WHERE transaction_id = 'funding'");
    await addTransaction(main, 'parent', now - 600, now - 600, walletKey);
    await addTransaction(main, 'child', now - 500, now - 500, walletKey);
    await link('child', 'parent');
    await addTransaction(main, 'grandchild', now - 400, now - 400, walletKey);
    await link('grandchild', 'funding');
    await link('grandchild', 'child', 1);
    await addTransaction(main, 'independent', now - 300, now - 300, walletKey);
    await link('independent', 'funding');
    assert.equal((await select())[0].transaction_id, 'parent');
    consensus._consensusRoundState.parent = {active: true, requestPeerValidation() {}};
    const [ready, , selectedForSettledInputs] = await select();
    assert.equal(ready.transaction_id, 'independent');
    assert.equal(selectedForSettledInputs, true);
    // The ordinary slot becomes free first. Another ready payment should
    // still wait behind the oldest work in this slot.
    delete consensus._consensusRoundState.parent;
    consensus._consensusRoundState.independent = {active: true, selectedForSettledInputs};
    await addTransaction(main, 'newest', now - 60, now - 60, walletKey);
    await link('newest', 'funding');
    assert.equal((await select())[0].transaction_id, 'parent');
    delete consensus._consensusRoundState.independent;
    consensus._consensusRoundState.parent = {active: true};

    // With only retries and descendants left, a spare slot can take the
    // child, but a stalled round with eight votes keeps its slot.
    consensus._setAside('newest', 0);
    consensus._setAside('independent', 0);
    assert.equal((await select())[0].transaction_id, 'child');
    const replies = Array.from({length: 8}, () => ({response: {valid: false}}));
    const [handoff] = await consensus._findHandoffTransaction(consensus._validationReservations, {consensus_round_response: [replies]});
    assert.equal(handoff, undefined);
    assert.deepEqual(consensus._getPendingTransactionExclusions(), ['parent']);
});

test('a funding stall gives settled work one turn before another descendant, with an ordinary fallback', async t => {
    const {main, consensus, now} = await setup(t);
    const reservations = consensus._validationReservations;
    for (const [i, id] of ['source', 'blocked', 'child', 'ready'].entries()) {
        await addTransaction(main, id, now - 900 + i, now - 900 + i, walletKey);
    }
    await main.setTransactionAsStable('source');
    await main.setOutputAsStable('source');
    for (const [id, source] of [['child', 'blocked'], ['ready', 'source']]) {
        await runSQL(main.database, `INSERT INTO transaction_input
            (transaction_id, shard_id, input_position, output_transaction_id, output_position)
            VALUES (?, ?, 0, ?, 0)`, [id, SHARD_ZERO_NAME, source]);
    }
    const round = {fundingBlocked: true, consensus_round_response: [{}]};
    consensus._consensusRoundState.blocked = round;
    const handoff = () => consensus._findHandoffTransaction(reservations, round);
    assert.equal((await handoff())[0].transaction_id, 'ready');
    delete consensus._consensusRoundState.blocked;
    consensus._setAside('blocked', 60000, true);
    const select = () => consensus._selectPendingTransaction(reservations);
    assert.equal((await select())[0].transaction_id, 'ready');
    assert.equal((await select())[0].transaction_id, 'child');
    consensus._setAside('ready', 60000);
    assert.equal((await handoff())[0].transaction_id, 'child');
});

test('with local wallet priority disabled, picks the oldest wallet candidate across shards and keys', async t => {
    const {main, other, consensus, now} = await setup(t);
    const previousPriority = config.CONSENSUS_VALIDATION_PRIORITIZE_LOCAL_WALLET;
    t.after(() => config.CONSENSUS_VALIDATION_PRIORITIZE_LOCAL_WALLET = previousPriority);
    config.CONSENSUS_VALIDATION_PRIORITIZE_LOCAL_WALLET = false;
    const fallback = t.mock.method(main, 'findUnstableTransaction');
    await addTransaction(main, 'older-non-wallet', now - 240, settled(now));
    await addTransaction(main, 'newer-wallet', now - 60, now, walletKey);
    await addTransaction(main, 'wallet-b', now - 180, now, externalKey);
    await addTransaction(other, 'wallet-z', now - 180, now, externalKey);
    await addTransaction(other, 'wallet-c', now - 180, now, walletKey);
    await addTransaction(other, 'wallet-a', now - 180, now, externalKey);
    await addTransaction(other, 'tracked-wallet', now - 200, now, externalKey);
    await addTransaction(other, 'rejected-wallet', now - 201, now, externalKey);
    await addTransaction(other, 'deferred-wallet', now - 202, now, externalKey);
    consensus._consensusRoundState['tracked-wallet'] = {active: false};
    consensus.getRejectedTransactionList().add('rejected-wallet');
    consensus.getRetryTransactionList()['deferred-wallet'] = Date.now() + 60_000;

    const [selected, isWalletTransaction] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(selected.transaction_id, 'wallet-a');
    assert.equal(isWalletTransaction, true);
    assert.equal(fallback.mock.callCount(), 0);
});

test('missing local keychain information cannot invalidate a pending wallet payment', async t => {
    const {main, consensus, now} = await setup(t);
    await addTransaction(main, 'pending', now - 60, now, walletKey);
    const invalidate = t.mock.method(main, 'invalidateTransaction');
    wallet.updateTransactionOutputWithAddressInformation.mock.mockImplementation(async () => []);
    const [payment] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(payment.transaction_id, 'pending');
    assert.equal(invalidate.mock.callCount(), 0);
});

test('with local wallet priority enabled, selects local, external, then general transactions', async t => {
    const {main, other, consensus, now} = await setup(t);
    const previousPriority = config.CONSENSUS_VALIDATION_PRIORITIZE_LOCAL_WALLET;
    t.after(() => {
        config.CONSENSUS_VALIDATION_PRIORITIZE_LOCAL_WALLET = previousPriority;
    });
    config.CONSENSUS_VALIDATION_PRIORITIZE_LOCAL_WALLET = true;

    await addTransaction(main, 'newer-local', now - 60, now, walletKey);
    await addTransaction(other, 'older-local', now - 90, now, walletKey);
    await addTransaction(main, 'newer-external', now - 120, now, externalKey);
    await addTransaction(other, 'older-external', now - 180, now, externalKey);
    await addTransaction(main, 'general', now - 240, settled(now));

    const [local, isLocalWalletTransaction] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(local.transaction_id, 'older-local');
    assert.equal(isLocalWalletTransaction, true);

    consensus._consensusRoundState['older-local'] = {active: true};
    consensus._consensusRoundState['newer-local'] = {active: true};
    const [external, isExternalWalletTransaction] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(external.transaction_id, 'older-external');
    assert.equal(isExternalWalletTransaction, true);

    consensus._consensusRoundState['older-external'] = {active: true};
    consensus._consensusRoundState['newer-external'] = {active: true};
    const [general, isGeneralWalletTransaction] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(general.transaction_id, 'general');
    assert.equal(isGeneralWalletTransaction, false);
});

test('picks the oldest eligible fallback across shards with more than 1000 excluded IDs', async t => {
    const {main, other, consensus, now} = await setup(t);
    const rejectedIDs = Array.from({length: 1100}, (_, index) => `rejected-${index}`);
    for (const id of rejectedIDs) {
        consensus.getRejectedTransactionList().add(id);
    }
    consensus._consensusRoundState.tracked = {active: true};
    consensus.getRetryTransactionList().deferred = Date.now() + 60_000;
    await addTransaction(main, 'newer', now - 90, settled(now));
    await addTransaction(main, 'general-b', now - 120, settled(now));
    await addTransaction(other, 'general-z', now - 120, settled(now));
    await addTransaction(other, 'general-a', now - 120, settled(now));
    await addTransaction(other, 'rejected-1099', now - 180, settled(now));
    await addTransaction(other, 'tracked', now - 181, settled(now));
    await addTransaction(other, 'deferred', now - 182, settled(now));
    await addTransaction(other, 'just-synced', now - 183, now);

    const [selected, isWalletTransaction] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(selected.transaction_id, 'general-a');
    assert.equal(isWalletTransaction, false);
});

test('rechecks wallet priority when refreshing rejected transactions makes one eligible', async t => {
    const {main, other, consensus, now} = await setup(t);
    const fallback = t.mock.method(main, 'findUnstableTransaction');
    await addTransaction(main, 'older-non-wallet', now - 180, settled(now));
    await addTransaction(other, 'wallet-reset', now - 120, now, walletKey);
    await addTransaction(other, 'wallet-still-deferred', now - 121, now, walletKey);
    consensus.getRejectedTransactionList().add('wallet-reset').add('wallet-still-deferred');
    consensus.getRetryTransactionList()['wallet-still-deferred'] = Date.now() + 60_000;

    const [selected, isWalletTransaction] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(selected.transaction_id, 'wallet-reset');
    assert.equal(isWalletTransaction, true);
    assert.equal(fallback.mock.callCount(), 0);
});

for (const [query, key] of [['getWalletUnstableTransactions', walletKey], ['findUnstableTransaction', 'non-wallet-key']]) {
    test(`a shard failure during ${query} aborts the selection`, async t => {
        const {main, other, consensus, now} = await setup(t);
        await addTransaction(main, 'candidate-on-healthy-shard', now - 120, settled(now), key);
        t.mock.method(other, query, async() => {
            throw new Error('test shard read failure');
        });

        await assert.rejects(consensus._selectPendingTransaction(consensus._validationReservations), /query failed on shard other/);
        const startRound = t.mock.method(consensus, '_startConsensusRound');
        await consensus.doValidateTransaction();
        assert.equal(startRound.mock.callCount(), 0);
        assert.equal(consensus._validationReservations.size, 0);
    });
}

test('a wallet payment set aside comes back once its wait is over, while newer payments keep arriving (node-158)', async t => {
    const {main, consensus, now} = await setup(t);
    const clock = {now: now * 1000};
    t.mock.method(Date, 'now', () => clock.now);
    await addTransaction(main, 'set-aside', now - 600, now - 600, walletKey);
    await addTransaction(main, 'newer', now - 60, now - 60, walletKey);
    consensus._setAside('set-aside', 60 * 1000);

    // before its wait is over the newer payment is picked, and the wallet is never empty enough to clear the set-aside list
    let [selected] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(selected.transaction_id, 'newer');

    // once it is over, a payment that has never been asked about still goes first
    clock.now += 61 * 1000;
    [selected] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(selected.transaction_id, 'newer');

    // and once the newer one has had its go, the older payment is picked again: before, it stayed aside until the node restarted
    consensus._setAside('newer', 60 * 1000);
    [selected] = await consensus._selectPendingTransaction(consensus._validationReservations);
    assert.equal(selected.transaction_id, 'set-aside');
});

test('two stalled payments cannot reclaim both slots when a fresh candidate is available', async t => {
    const {main, other, consensus, now} = await setup(t);
    let ms = now * 1000;
    t.mock.method(Date, 'now', () => ms);
    const select = () => consensus._selectPendingTransaction(consensus._validationReservations);
    for (const [index, id] of ['first', 'second'].entries()) {
        await addTransaction(main, id, now - 600 + index, now - 600, walletKey);
        consensus._setAside(id, 60000, true);
    }
    await addTransaction(other, 'third', now - 60, now, walletKey);
    await addTransaction(other, 'general', now - 120, now - 120);
    ms += 60000;
    // A wallet payment that has never been asked about goes ahead of the retries.
    let [candidate, isWallet] = await select();
    assert.equal(candidate.transaction_id, 'third');
    assert.equal(isWallet, true);
    await other.setTransactionAsStable('third');
    await other.setOutputAsStable('third');
    // With none waiting, the oldest retry takes its turn even with other fresh work waiting.
    assert.equal((await select())[0].transaction_id, 'first');
    consensus._consensusRoundState.first = {active: true};
    [candidate, isWallet] = await select();
    assert.equal(candidate.transaction_id, 'general');
    assert.equal(isWallet, false);
    // An empty queue of fresh candidates never wastes a free slot.
    await other.setTransactionAsStable('general');
    [candidate, isWallet] = await select();
    assert.equal(candidate.transaction_id, 'second');
    assert.equal(isWallet, true);
    assert.equal(consensus._transactionRetryAttempt.second, 1);
    assert.equal(consensus.getRetryTransactionList().second, ms);
    consensus.removeFromRetryTransactions('second');
    assert.equal(consensus._stalledTransactions.has('second'), false);
});

test('a wallet attempt that expired at six of eight votes cannot claim a fresh handoff after retry cleanup', async t => {
    const {main, other, consensus, now} = await setup(t, wallet.getConsensus());
    t.after(() => consensus.clearState());
    const previousCount = config.CONSENSUS_ROUND_NODE_COUNT;
    t.after(() => config.CONSENSUS_ROUND_NODE_COUNT = previousCount);
    config.CONSENSUS_ROUND_NODE_COUNT = 8;
    let ms = now * 1000;
    t.mock.method(Date, 'now', () => ms);
    for (const [index, id] of ['first', 'second'].entries()) {
        await addTransaction(main, id, now - 600 + index, now - 600, walletKey);
        const round = consensus._consensusRoundState[id] = {
            active                  : true,
            is_wallet_transaction   : true,
            consensus_round_count   : 0,
            consensus_round_response: [{}],
            requestPeerValidation   : () => {},
            roundStartedAt          : ms - config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX
        };
        consensus._validationWatchDogState[id] = {timestamp: round.roundStartedAt};
        for (let peer = 0; peer < 6; peer++) {
            await consensus.processTransactionValidationResponse({
                transaction_id: id, valid: false, cause: 'transaction_double_spend'
            }, {nodeID: 'peer-' + peer});
        }
        round.consensus_round_response[0]['peer-6'] = {timestamp: ms};
        round.consensus_round_response[0]['peer-7'] = {timestamp: ms};
        assert.equal(consensus._isStalledFirstRound(round, ms), false);
    }
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.deepEqual(consensus.getRetryTransactionList(), {first: ms + 60000, second: ms + 60000});
    await addTransaction(other, 'fresh', now - 60, now, walletKey);
    const select = () => consensus._selectPendingTransaction(consensus._validationReservations);
    ms += 60001;
    await wallet._doUpdateRetryTransactionValidation();
    assert.deepEqual(consensus.getRetryTransactionList(), {});
    assert.equal(consensus.getRejectedTransactionList().size, 0);
    await consensus.doConsensusTransactionValidationWatchDog();
    // The payment never asked about goes first; the expired attempts are retries, not fresh work.
    assert.equal((await select())[0].transaction_id, 'fresh');
    const [target] = await consensus._findPendingTransaction(consensus._validationReservations, true);
    assert.equal(target.transaction_id, 'fresh');
    consensus._consensusRoundState.first = {active: true};
    assert.equal((await select())[0].transaction_id, 'fresh');

    // Measure the grace period from the actual eligibility deadline.
    ms += config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX - 2;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal((await select())[0].transaction_id, 'fresh');
    ms++;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(consensus._stalledTransactions.has('first'), true);
    assert.equal(consensus._stalledTransactions.has('second'), false);
    assert.equal((await select())[0].transaction_id, 'fresh');
    consensus._consensusRoundState.fresh = {active: true};
    assert.equal((await select())[0].transaction_id, 'second');
});

test('a repeated stall refreshes its history through the doubled retry wait', async t => {
    const {consensus, now} = await setup(t, wallet.getConsensus());
    t.after(() => consensus.clearState());
    let ms = now * 1000;
    t.mock.method(Date, 'now', () => ms);
    consensus._setAside('repeat', 60000, true);
    ms += 60001;
    await wallet._doUpdateRetryTransactionValidation();
    consensus._setAside('repeat', 60000, true);
    const retryAt = ms + 120000;
    ms = retryAt - 1;
    await wallet._doUpdateRetryTransactionValidation();
    assert.equal(consensus.getRetryTransactionList().repeat, retryAt);
    ms = retryAt + config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX - 1;
    await wallet._doUpdateRetryTransactionValidation();
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(consensus._stalledTransactions.has('repeat'), true);
    ms++;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(consensus._stalledTransactions.has('repeat'), false);
});

test('a backlog probe never scans rejected wallet outputs and empty selections rate-limit that scan', async t => {
    const {main, consensus, now} = await setup(t);
    let ms = now * 1000;
    t.mock.method(Date, 'now', () => ms);
    const read = t.mock.method(main, 'listTransactionOutput');
    const select = () => consensus._selectPendingTransaction(consensus._validationReservations);
    await select();
    assert.equal(read.mock.callCount(), 0);
    consensus.getRejectedTransactionList().add('unavailable');
    await consensus._findPendingTransaction(consensus._validationReservations, true);
    assert.equal(read.mock.callCount(), 0);
    await select();
    await select();
    assert.equal(read.mock.callCount(), 1);
    ms += 60000;
    await select();
    assert.equal(read.mock.callCount(), 2);
});
