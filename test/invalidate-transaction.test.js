import {test} from 'node:test';
import assert from 'node:assert/strict';
import sqlite3 from 'sqlite3';
import config from '../core/config/config';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import wallet from '../core/wallet/wallet';
import database from '../database/database';
import Transaction from '../database/repositories/transaction';

const TRANSACTION_ID = 'dry5ncfKaBVDH6JjbtunS1hFM2MfHm6XdBBoM7b3NUdrrdmKF';

test('finds invalid funding transactions and exact invalid outputs in SQLite', async t => {
    const connection = new sqlite3.Database(':memory:');
    t.after(() => new Promise((resolve, reject) => connection.close(error => error ? reject(error) : resolve())));
    await new Promise((resolve, reject) => connection.exec(`
        CREATE TABLE "transaction" (transaction_id TEXT PRIMARY KEY, status INTEGER);
        CREATE TABLE transaction_output (transaction_id TEXT, output_position INTEGER, status INTEGER,
                                         PRIMARY KEY (transaction_id, output_position));
        INSERT INTO "transaction" VALUES ('funding-invalid', 3), ('output-invalid', 1);
        INSERT INTO transaction_output VALUES ('output-invalid', 0, 1), ('output-invalid', 1, 3);
    `, error => error ? reject(error) : resolve()));
    const repository = new Transaction(connection);
    const missing = {output_transaction_id: 'missing', output_position: 0};
    const healthy = {output_transaction_id: 'output-invalid', output_position: 0};
    const invalidOutput = {output_transaction_id: 'output-invalid', output_position: 1};
    const invalidFunding = {output_transaction_id: 'funding-invalid', output_position: 0};

    assert.equal(await repository.findInvalidInputSource([]), undefined);
    assert.equal(await repository.findInvalidInputSource([missing, healthy]), undefined);
    assert.deepEqual(await repository.findInvalidInputSource([missing, healthy, invalidOutput]), invalidOutput);
    assert.deepEqual(await repository.findInvalidInputSource([invalidFunding]), invalidFunding);
    assert.deepEqual(await repository.findInvalidInputSource([healthy], true), healthy);
});

function setup(t, storedTransaction) {
    const consensus  = new WalletTransactionConsensus();
    consensus.clearState();
    const calls      = [];
    const repository = {
        getTransactionObject       : async() => storedTransaction,
        invalidateTransaction      : async transactionID => calls.push(['invalidate', transactionID]),
        clearTransactionObjectCache: transactionID => calls.push(['clear_cache', transactionID])
    };
    t.mock.method(console, 'log', () => {});
    t.mock.method(database, 'getRepository', () => repository);
    t.mock.method(database, 'firstShards', async callback => callback('shard_zero'));
    t.mock.method(database, 'applyShards', async callback => callback('shard_zero'));
    t.mock.method(consensus, 'resetInputsSpentByTransaction', async transaction => calls.push(['reset_inputs', transaction.transaction_id]));
    t.mock.method(consensus, 'resetValidTransactionSpendingFromInvalidTransaction', async transaction => calls.push(['reset_spending', transaction.transaction_id]));
    const walletUpdate = t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    const notify       = t.mock.method(wallet, 'notifyTransactionChanged', () => {});
    return {consensus, calls, walletUpdate, notify};
}

test('invalidates the transaction, frees its inputs and resets the transactions spending it', {timeout: 5000}, async t => {
    const stored                                 = {
        transaction_id         : TRANSACTION_ID,
        transaction_input_list : [],
        transaction_output_list: [{address_key_identifier: 'key'}]
    };
    const {consensus, calls, walletUpdate, notify} = setup(t, stored);
    let roundResolved                            = false;
    consensus._consensusRoundState[TRANSACTION_ID] = {
        active : true,
        resolve: () => roundResolved = true
    };

    const result = await consensus.invalidateTransaction(TRANSACTION_ID);

    assert.equal(result, stored);
    assert.deepEqual(calls, [
        ['invalidate', TRANSACTION_ID],
        ['clear_cache', TRANSACTION_ID],
        ['reset_inputs', TRANSACTION_ID],
        ['reset_spending', TRANSACTION_ID]
    ]);
    assert.equal(consensus._consensusRoundState[TRANSACTION_ID].active, false);
    assert.equal(roundResolved, true);
    assert.ok(consensus.getRejectedTransactionList().has(TRANSACTION_ID));
    assert.deepEqual([...walletUpdate.mock.calls[0].arguments[0]], ['key']);
    assert.deepEqual(notify.mock.calls[0].arguments, [[stored], 'transaction_validation:invalid']);
});

test('rejects with transaction_not_found and changes nothing when no shard holds the transaction', {timeout: 5000}, async t => {
    const {consensus, calls, notify} = setup(t, null);

    await assert.rejects(consensus.invalidateTransaction(TRANSACTION_ID), error => error === 'transaction_not_found');

    assert.deepEqual(calls, []);
    assert.equal(consensus.getRejectedTransactionList().has(TRANSACTION_ID), false);
    assert.equal(notify.mock.calls.length, 0);
});

test('invalidates the transaction in the database before the consensus is initialized', {timeout: 5000}, async t => {
    const stored                         = {
        transaction_id         : TRANSACTION_ID,
        transaction_input_list : [],
        transaction_output_list: [{address_key_identifier: 'key'}]
    };
    const {calls, walletUpdate, notify} = setup(t, stored);
    const consensus                     = new WalletTransactionConsensus(); // initialize() has not run: no consensus state
    t.mock.method(consensus, 'resetInputsSpentByTransaction', async transaction => calls.push(['reset_inputs', transaction.transaction_id]));
    t.mock.method(consensus, 'resetValidTransactionSpendingFromInvalidTransaction', async transaction => calls.push(['reset_spending', transaction.transaction_id]));

    const result = await consensus.invalidateTransaction(TRANSACTION_ID);

    assert.equal(result, stored);
    assert.deepEqual(calls, [
        ['invalidate', TRANSACTION_ID],
        ['clear_cache', TRANSACTION_ID],
        ['reset_inputs', TRANSACTION_ID],
        ['reset_spending', TRANSACTION_ID]
    ]);
    assert.equal(walletUpdate.mock.calls.length, 0); // it would start a validation without consensus state
    assert.deepEqual(notify.mock.calls[0].arguments, [[stored], 'transaction_validation:invalid']);
});

const RESET_TIME = 1700000000;
const VALIDATED_SOURCE = {status: 1, is_stable: 1, stable_date: RESET_TIME - 601};
const VALIDATED_OUTPUT = {...VALIDATED_SOURCE, output_position: 0, is_double_spend: 0};

function setupInputReset(t, otherSpender, initialized = true) {
    const consensus  = new WalletTransactionConsensus();
    if (initialized) {
        consensus.clearState();
    }
    const resetTransactions = [];
    const releasedOutputs = [];
    const cacheClears = [];
    const repository = {
        getTransaction              : async() => VALIDATED_SOURCE,
        getTransactionOutputs       : async() => [VALIDATED_OUTPUT],
        listTransactionSpendingOutput: async() => [
            {transaction_id: TRANSACTION_ID, status: 3, is_stable: 1, is_double_spend: 0},
            otherSpender
        ].filter(Boolean),
        resetTransaction             : async transactionID => resetTransactions.push(transactionID),
        updateTransactionOutput      : async(...args) => releasedOutputs.push(args),
        clearTransactionObjectCache  : transactionID => cacheClears.push(transactionID)
    };
    const repositories = {shard_zero: repository};
    const previousShards = database.shards;
    database.shards = repositories;
    t.after(() => database.shards = previousShards);
    t.mock.method(console, 'log', () => {});
    t.mock.method(Date, 'now', () => RESET_TIME * 1000);
    t.mock.method(database, 'getRepository', (name, shardID) => repositories[shardID]);
    t.mock.method(database, 'applyShardZeroAndShardRepository', async(name, shardID, callback) => callback(repository));
    const transaction = {
        transaction_id        : TRANSACTION_ID,
        transaction_input_list: [{output_transaction_id: 'parent', output_position: 0, output_shard_id: 'shard_zero'}]
    };
    return {consensus, resetTransactions, releasedOutputs, cacheClears, repositories, repository, transaction};
}

test('frees a spent output when the only other spender was rejected by the consensus', {timeout: 5000}, async t => {
    const {consensus, resetTransactions, transaction} = setupInputReset(t, {transaction_id: 'rejected', status: 1, is_stable: 1, is_double_spend: 0});
    consensus._transactionValidationRejected.add('rejected');

    await consensus.resetInputsSpentByTransaction(transaction);

    assert.deepEqual(resetTransactions, ['parent']);
});

test('keeps an output spent while another shard has a live spender', {timeout: 5000}, async t => {
    const {consensus, resetTransactions, releasedOutputs, repositories, repository, transaction} = setupInputReset(t);
    repository.getTransactionOutputs = async() => [{...VALIDATED_OUTPUT, stable_date: RESET_TIME - 599}];
    repositories.other = {
        getTransaction              : async() => undefined,
        getTransactionOutputs       : async() => [],
        listTransactionSpendingOutput: async() => [{transaction_id: 'live', status: 1, is_stable: 1, is_double_spend: 0}]
    };

    await consensus.resetInputsSpentByTransaction(transaction);

    assert.deepEqual(resetTransactions, []);
    assert.deepEqual(releasedOutputs, []);
});

test('frees a spent output before the consensus is initialized', {timeout: 5000}, async t => {
    const {consensus, resetTransactions, transaction} = setupInputReset(t, {transaction_id: 'other', status: 3, is_stable: 1, is_double_spend: 0}, false);

    await consensus.resetInputsSpentByTransaction(transaction);

    assert.deepEqual(resetTransactions, ['parent']);
});

test('releases only the referenced output when a sibling is invalid', {timeout: 5000}, async t => {
    const {consensus, resetTransactions, releasedOutputs, cacheClears, repository, transaction} = setupInputReset(t);
    repository.getTransactionOutputs = async() => [VALIDATED_OUTPUT, {...VALIDATED_OUTPUT, output_position: 1, status: 3}];

    await consensus.resetInputsSpentByTransaction(transaction);

    assert.deepEqual(resetTransactions, []);
    assert.deepEqual(releasedOutputs, [['parent', 0, null]]);
    assert.deepEqual(cacheClears, ['parent']);
});

test('clears only the referenced spent flag and date in SQLite', async t => {
    const connection = new sqlite3.Database(':memory:');
    t.after(() => new Promise((resolve, reject) => connection.close(error => error ? reject(error) : resolve())));
    const stableDate = RESET_TIME - 599;
    await new Promise((resolve, reject) => connection.exec(`
        CREATE TABLE "transaction" (transaction_id TEXT PRIMARY KEY, transaction_date INTEGER, status INTEGER,
                                    is_stable INTEGER, stable_date INTEGER);
        CREATE TABLE transaction_output (transaction_id TEXT, output_position INTEGER, status INTEGER, is_stable INTEGER,
                                         stable_date INTEGER, is_double_spend INTEGER, spent_date INTEGER, is_spent INTEGER,
                                         PRIMARY KEY (transaction_id, output_position));
        INSERT INTO "transaction" VALUES ('parent', ${RESET_TIME - 1000}, 1, 1, ${stableDate});
        INSERT INTO transaction_output VALUES ('parent', 0, 1, 1, ${stableDate}, 0, ${RESET_TIME}, 1),
                                              ('parent', 1, 1, 1, ${stableDate}, 0, ${RESET_TIME}, 1);
    `, error => error ? reject(error) : resolve()));
    const stored = new Transaction(connection);
    const {consensus, resetTransactions, repository, transaction} = setupInputReset(t);
    repository.getTransaction = stored.getTransaction.bind(stored);
    repository.getTransactionOutputs = stored.getTransactionOutputs.bind(stored);
    repository.updateTransactionOutput = stored.updateTransactionOutput.bind(stored);
    const sourceBeforeRelease = await stored.getTransaction('parent');
    const [referenced, sibling] = await stored.getTransactionOutputs('parent');

    await consensus.resetInputsSpentByTransaction(transaction);

    assert.deepEqual(resetTransactions, []);
    assert.deepEqual(await stored.getTransaction('parent'), sourceBeforeRelease);
    assert.deepEqual(await stored.getTransactionOutputs('parent'), [{...referenced, spent_date: null, is_spent: 0}, sibling]);
});

for (const lookup of ['getTransaction', 'listTransactionSpendingOutput']) {
    test(`leaves the output spent when ${lookup} fails on another shard`, {timeout: 5000}, async t => {
        const {consensus, resetTransactions, releasedOutputs, repositories, repository, transaction} = setupInputReset(t);
        repositories.other = {...repository, [lookup]: async() => {
            throw new Error('shard read failed');
        }};

        await consensus.resetInputsSpentByTransaction(transaction);

        assert.deepEqual(resetTransactions, []);
        assert.deepEqual(releasedOutputs, []);
    });
}

for (const resetWholeSource of [true, false]) {
    test(`releases valid outputs separately from validation in ${resetWholeSource ? 'whole-transaction' : 'output-only'} mode`, async t => {
        const previousResetMode = config.CONSENSUS_VALIDATION_INPUT_TRANSACTION_RESET;
        config.CONSENSUS_VALIDATION_INPUT_TRANSACTION_RESET = resetWholeSource;
        t.after(() => config.CONSENSUS_VALIDATION_INPUT_TRANSACTION_RESET = previousResetMode);
        const {consensus, resetTransactions, releasedOutputs, cacheClears, repository, transaction} = setupInputReset(t);
        const outputs = {
            eligible              : [VALIDATED_OUTPUT],
            'known-invalid-source': [VALIDATED_OUTPUT],
            'recent-source'       : [VALIDATED_OUTPUT],
            'invalid-source'      : [VALIDATED_OUTPUT],
            'recent-output'       : [{...VALIDATED_OUTPUT, stable_date: RESET_TIME - 599}],
            'at-cutoff'           : [{...VALIDATED_OUTPUT, stable_date: RESET_TIME - 600}],
            unstable              : [{...VALIDATED_OUTPUT, is_stable: 0}],
            'no-date'             : [{...VALIDATED_OUTPUT, stable_date: null}],
            'double-spend'        : [{...VALIDATED_OUTPUT, is_double_spend: 1}],
            'invalid-output'      : [{...VALIDATED_OUTPUT, status: 3}],
            'missing-output'      : [{...VALIDATED_OUTPUT, output_position: 1}],
            'recent-sibling'      : [VALIDATED_OUTPUT, {...VALIDATED_OUTPUT, output_position: 1, stable_date: RESET_TIME - 599}],
            'double-spend-sibling': [VALIDATED_OUTPUT, {...VALIDATED_OUTPUT, output_position: 1, is_double_spend: 1}]
        };
        const sources = {
            'recent-source' : {...VALIDATED_SOURCE, stable_date: RESET_TIME - 599},
            'invalid-source': {...VALIDATED_SOURCE, status: 3},
            unstable        : {...VALIDATED_SOURCE, is_stable: 0, stable_date: null}
        };
        repository.getTransaction = async id => sources[id] || VALIDATED_SOURCE;
        repository.getTransactionOutputs = async id => outputs[id];
        transaction.transaction_input_list = Object.keys(outputs).map(id => ({
            ...transaction.transaction_input_list[0],
            output_transaction_id: id
        }));

        await consensus.resetInputsSpentByTransaction(transaction, 'known-invalid-source');

        const released = ['recent-source', 'recent-output', 'at-cutoff', 'unstable', 'no-date', 'recent-sibling', 'double-spend-sibling'];
        assert.deepEqual(resetTransactions, resetWholeSource ? ['eligible'] : []);
        assert.deepEqual(releasedOutputs, (resetWholeSource ? released : ['eligible', ...released]).map(id => [id, 0, null]));
        assert.deepEqual(cacheClears, ['eligible', ...released]);
    });
}
