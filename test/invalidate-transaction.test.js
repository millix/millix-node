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

const DOUBLE_SPEND_INPUTS = [
    {input_position: 0, output_transaction_id: 'first-funding', output_position: 0, output_shard_id: 'first-shard'},
    {input_position: 1, output_transaction_id: 'second-funding', output_position: 0, output_shard_id: 'second-shard'}
];

async function openDoubleSpendShard(t, {stored = true, writeFails = false, missingOutputs = false, skipOutput = false} = {}) {
    const connection = new sqlite3.Database(':memory:');
    t.after(() => new Promise((resolve, reject) => connection.close(error => error ? reject(error) : resolve())));
    await new Promise((resolve, reject) => connection.exec(`
        CREATE TABLE "transaction" (transaction_id TEXT PRIMARY KEY, is_stable INTEGER, stable_date INTEGER);
        CREATE TABLE transaction_input (transaction_id TEXT, input_position INTEGER, output_transaction_id TEXT,
                                        output_position INTEGER, output_shard_id TEXT, is_double_spend INTEGER, double_spend_date INTEGER);
        CREATE TABLE transaction_output (transaction_id TEXT, output_position INTEGER, status INTEGER, is_stable INTEGER, stable_date INTEGER,
                                         is_double_spend INTEGER, double_spend_date INTEGER, is_spent INTEGER, spent_date INTEGER);
        ${stored ? `
            INSERT INTO "transaction" VALUES ('spender', 0, NULL);
            INSERT INTO transaction_input VALUES ('spender', 0, 'first-funding', 0, 'first-shard', 1, ${RESET_TIME - 601}),
                                                 ('spender', 1, 'second-funding', 0, 'second-shard', 0, NULL);
            ${missingOutputs ? '' : `
                INSERT INTO transaction_output VALUES ('spender', 0, 1, 0, NULL, 0, NULL, 0, NULL),
                                                      ('spender', -1, 2, 0, NULL, 0, NULL, 0, NULL);`}
        ` : ''}
        ${writeFails ? `
            CREATE TRIGGER reject_output_update BEFORE UPDATE ON transaction_output
            BEGIN SELECT RAISE(ABORT, 'shard write failed'); END;
        ` : ''}
        ${skipOutput ? `
            CREATE TRIGGER skip_output_update BEFORE UPDATE ON transaction_output WHEN OLD.output_position = 0
            BEGIN SELECT RAISE(IGNORE); END;
        ` : ''}
    `, error => error ? reject(error) : resolve()));
    return new Transaction(connection);
}

function prepareDoubleSpendRound(t, repositories) {
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const previousShards = database.shards;
    database.shards = repositories;
    t.after(() => database.shards = previousShards);
    t.mock.method(database, 'getRepository', (name, shardID) => repositories[shardID]);
    t.mock.method(Date, 'now', () => RESET_TIME * 1000);
    const log = t.mock.method(console, 'log', () => {});
    const logError = t.mock.method(console, 'error', () => {});
    const effects = [];
    const savedBeforeCleanup = [];
    t.mock.method(consensus, 'resetInputsSpentByTransaction', async() => {
        for (const repository of Object.values(repositories)) {
            savedBeforeCleanup.push((await repository.getTransactionOutputs('spender'))[0]?.is_double_spend);
        }
        effects.push('release_inputs');
    });
    t.mock.method(consensus, 'resetValidTransactionSpendingFromDoubleSpendTransaction', async() => effects.push('reset_dependents'));
    t.mock.method(wallet, '_checkIfWalletUpdate', () => effects.push('wallet_update'));
    t.mock.method(wallet, 'notifyTransactionChanged', () => effects.push('notify'));
    const transaction = {
        transaction_id: 'spender', transaction_input_list: DOUBLE_SPEND_INPUTS,
        transaction_output_list: [{output_position: 0}, {output_position: -1}]
    };
    const round = {
        transaction,
        active                            : true,
        consensus_round_count             : 0,
        consensus_round_double_spend_count: config.CONSENSUS_ROUND_DOUBLE_SPEND_MAX - 1,
        consensus_round_response          : [{}],
        requestPeerValidation             : () => {},
        resolve                           : t.mock.fn()
    };
    consensus._consensusRoundState.spender = round;
    consensus._transactionRetryValidation.spender = Date.now() + 60000;
    const persisted = () => log.mock.calls.filter(call => call.arguments[0].endsWith('] double spend persisted'));
    const setAside = t.mock.method(consensus, '_setAside');
    return {consensus, round, effects, savedBeforeCleanup, logError, persisted, setAside};
}

async function decideDoubleSpend(consensus, reportedInputs) {
    const lastPeer = config.CONSENSUS_ROUND_NODE_COUNT - 1;
    for (let index = 0; index < lastPeer; index++) {
        await consensus.processTransactionValidationResponse({
            transaction_id                : 'spender',
            valid                         : false,
            cause                         : 'transaction_double_spend',
            transaction_input_double_spend: reportedInputs[index % reportedInputs.length]
        }, {nodeID: `peer-${index}`});
    }
    await consensus.processTransactionValidationResponse({transaction_id: 'spender', valid: true}, {nodeID: `peer-${lastPeer}`});
}

for (const {name, reportedInputs, inputFlags} of [
    {name: 'matching', reportedInputs: [DOUBLE_SPEND_INPUTS[1]], inputFlags: [0, 1]},
    {name: 'missing', reportedInputs: [undefined, {...DOUBLE_SPEND_INPUTS[1], output_shard_id: 'wrong-shard'}], inputFlags: [0, 0]},
    {name: 'conflicting', reportedInputs: DOUBLE_SPEND_INPUTS, inputFlags: [0, 0]}
]) {
    test(`persists double spend before cleanup with ${name} input attribution and a valid reply last`, {timeout: 5000}, async t => {
        const repositories = {
            shard_zero: await openDoubleSpendShard(t),
            other     : await openDoubleSpendShard(t),
            empty     : await openDoubleSpendShard(t, {stored: false})
        };
        const emptyShardWrite = t.mock.method(repositories.empty, 'updateTransactionAsDoubleSpend');
        const {consensus, round, effects, savedBeforeCleanup, logError, persisted, setAside} = prepareDoubleSpendRound(t, repositories);
        consensus._transactionRetryAttempt.spender = 3;
        consensus.getRejectedTransactionList().add('spender');

        await decideDoubleSpend(consensus, reportedInputs);

        assert.deepEqual(effects, ['release_inputs', 'reset_dependents', 'wallet_update', 'notify']);
        assert.deepEqual(savedBeforeCleanup, [1, 1, undefined]);
        assert.equal(emptyShardWrite.mock.callCount(), 0);
        assert.equal(setAside.mock.callCount(), 0);
        assert.equal(consensus.getRetryTransactionList().spender, undefined);
        assert.equal(consensus._transactionRetryAttempt.spender, undefined);
        assert.equal(consensus.getRejectedTransactionList().has('spender'), false);
        const outputs = [
            {output_position: -1, status: 2, is_stable: 1, is_double_spend: 1, is_spent: 1},
            {output_position: 0, status: 1, is_stable: 1, is_double_spend: 1, is_spent: 1}
        ];
        assert.equal(persisted().length, 1);
        assert.equal(persisted()[0].arguments[1], 'spender');
        assert.deepEqual(JSON.parse(persisted()[0].arguments[2]), {
            shards: [{shardID: 'shard_zero', outputs}, {shardID: 'other', outputs}]
        });
        for (const repository of [repositories.shard_zero, repositories.other]) {
            const source = await repository.getTransaction('spender');
            assert.equal(source.is_stable, 1);
            assert.equal(source.stable_date, RESET_TIME);
            const inputs = await repository.getTransactionInputs('spender');
            inputs.sort((a, b) => a.input_position - b.input_position);
            assert.deepEqual(inputs.map(input => input.is_double_spend), inputFlags);
            assert.deepEqual(inputs.map(input => input.double_spend_date), inputFlags.map(flag => flag ? RESET_TIME : null));
        }
        const storedTransaction = await repositories.shard_zero.getTransaction('spender');
        storedTransaction.transaction_input_list = await repositories.shard_zero.getTransactionInputs('spender');
        storedTransaction.transaction_output_list = await repositories.shard_zero.getTransactionOutputs('spender');
        // The quorum establishes the local verdict above. Persisted flags
        // alone cannot justify sending a double-spend vote to another node.
        await assert.rejects(consensus._validateTransaction(storedTransaction), {cause: 'peer_error'});
        assert.equal(round.resolve.mock.callCount(), 1);
        assert.equal(logError.mock.callCount(), 0);
    });
}

test('a slow double-spend write remains excluded without a retry or a watchdog timeout', async t => {
    const repository = await openDoubleSpendShard(t);
    const {consensus, round, setAside, persisted} = prepareDoubleSpendRound(t, {shard_zero: repository});
    round.is_wallet_transaction = true;
    consensus._validationWatchDogState.spender = {timestamp: Date.now() - config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX};
    const write = repository.updateTransactionAsDoubleSpend.bind(repository);
    let duringWrite;
    t.mock.method(repository, 'updateTransactionAsDoubleSpend', async (...args) => {
        await consensus.doConsensusTransactionValidationWatchDog();
        duringWrite = {
            retryAt: consensus.getRetryTransactionList().spender,
            excluded: consensus._getPendingTransactionExclusions(),
            resolved: round.resolve.mock.callCount(),
            logged: persisted().length
        };
        return write(...args);
    });
    await decideDoubleSpend(consensus, DOUBLE_SPEND_INPUTS);
    assert.deepEqual(duringWrite, {retryAt: undefined, excluded: ['spender'], resolved: 0, logged: 0});
    assert.equal(round.resolve.mock.callCount(), 1);
    assert.equal(persisted().length, 1);
    assert.equal(setAside.mock.callCount(), 0);
    assert.equal(consensus.getRetryTransactionList().spender, undefined);
});

test('a failed persistence attempt backs off from the failure time and retains the prior attempt count', async t => {
    const repository = await openDoubleSpendShard(t);
    const {consensus, setAside, persisted} = prepareDoubleSpendRound(t, {shard_zero: repository});
    consensus._transactionRetryAttempt.spender = 1;
    const failureTime = Date.now() + 120000;
    t.mock.method(repository, 'updateTransactionAsDoubleSpend', async () => {
        Date.now.mock.mockImplementation(() => failureTime);
        throw new Error('write failed');
    });
    await decideDoubleSpend(consensus, DOUBLE_SPEND_INPUTS);
    assert.equal(persisted().length, 0);
    assert.equal(setAside.mock.callCount(), 1);
    assert.equal(consensus.getRetryTransactionList().spender, failureTime + 600000);
});

for (const stage of ['cache', 'cleanup', 'notification', 'readback']) {
    test(`a ${stage} error after the verdict is written cannot requeue the payment`, async t => {
        const repository = await openDoubleSpendShard(t);
        const {consensus, round, setAside, logError, persisted} = prepareDoubleSpendRound(t, {shard_zero: repository});
        const fail = () => { throw new Error(stage); };
        if (stage === 'cache') {
            t.mock.method(repository, 'clearTransactionObjectCache', fail);
        }
        else if (stage === 'readback') {
            t.mock.method(repository, 'getDoubleSpendOutputFlags', fail);
        }
        else if (stage === 'cleanup') {
            consensus.resetInputsSpentByTransaction.mock.mockImplementation(fail);
        }
        else {
            wallet.notifyTransactionChanged.mock.mockImplementation(async () => fail());
        }
        await decideDoubleSpend(consensus, DOUBLE_SPEND_INPUTS);
        assert.equal(logError.mock.callCount(), 1);
        assert.equal(logError.mock.calls[0].arguments.at(-1).message, stage);
        assert.equal(setAside.mock.callCount(), 0);
        assert.equal(consensus.getRetryTransactionList().spender, undefined);
        assert.equal(consensus.getRejectedTransactionList().has('spender'), false);
        assert.equal(persisted().length, stage === 'readback' ? 0 : 1);
        assert.equal(round.resolve.mock.callCount(), 1);
        assert.ok((await repository.getTransactionOutputs('spender')).every(row => row.is_double_spend === 1 && row.is_spent === 1));
    });
}

for (const failure of [false, true]) {
    test(`a late ${failure ? 'failed' : 'successful'} write cannot change a replacement round's retry state`, async t => {
        const repository = await openDoubleSpendShard(t, {writeFails: failure});
        const {consensus, round, setAside} = prepareDoubleSpendRound(t, {shard_zero: repository});
        const write = repository.updateTransactionAsDoubleSpend.bind(repository);
        t.mock.method(repository, 'updateTransactionAsDoubleSpend', async (...args) => {
            consensus.clearState();
            consensus._consensusRoundState.spender = {active: true};
            consensus._transactionRetryValidation.spender = Date.now() + 60000;
            consensus._transactionRetryAttempt.spender = 2;
            return write(...args);
        });
        await decideDoubleSpend(consensus, DOUBLE_SPEND_INPUTS);
        assert.equal(setAside.mock.callCount(), 0);
        assert.equal(consensus.getRetryTransactionList().spender, Date.now() + 60000);
        assert.equal(consensus._transactionRetryAttempt.spender, 2);
        assert.equal(round.resolve.mock.callCount(), 1);
    });
}

for (const {name, stored, writeFails, lookupFails, missingOutputs, skipOutput, errorMessage} of [
    {name: 'a shard write fails', stored: true, writeFails: true, errorMessage: /shard write failed/},
    {name: 'a shard lookup fails', stored: true, lookupFails: true, errorMessage: /shard lookup failed/},
    {name: 'a stored copy lacks outputs', stored: true, missingOutputs: true, errorMessage: /no outputs updated/},
    {name: 'a shard silently skips one output', stored: true, skipOutput: true, errorMessage: /incomplete double-spend output flags/},
    {name: 'no stored copy is updated', stored: false}
]) {
    test(`settles without cleanup when ${name}`, {timeout: 5000}, async t => {
        const shardZero = await openDoubleSpendShard(t, {stored});
        const other = await openDoubleSpendShard(t, {stored, writeFails, missingOutputs, skipOutput});
        if (lookupFails) {
            t.mock.method(other, 'getTransaction', async() => {
                throw new Error('shard lookup failed');
            });
        }
        const {consensus, round, effects, logError, persisted, setAside} = prepareDoubleSpendRound(t, {shard_zero: shardZero, other});

        await decideDoubleSpend(consensus, [DOUBLE_SPEND_INPUTS[1]]);

        assert.deepEqual(effects, []);
        assert.equal(persisted().length, 0);
        assert.equal(setAside.mock.callCount(), 1);
        assert.equal(round.active, false);
        assert.equal(round.resolve.mock.callCount(), 1);
        assert.ok(consensus.getRejectedTransactionList().has('spender'));
        assert.equal(consensus.getRetryTransactionList().spender, RESET_TIME * 1000 + 5 * 60 * 1000);
        const loggedError = logError.mock.calls[0].arguments[2];
        assert.match(loggedError.message, stored ? /shards: other/ : /no stored copy/);
        if (errorMessage) {
            assert.match(loggedError.cause.message, errorMessage);
        }
        if (stored) {
            assert.equal((await shardZero.getTransactionOutputs('spender'))[0].is_double_spend, 1);
        }
        if (writeFails) {
            assert.equal((await other.getTransaction('spender')).is_stable, 0);
            assert.equal((await other.getTransactionOutputs('spender'))[0].is_double_spend, 0);
            const inputs = await other.getTransactionInputs('spender');
            assert.equal(inputs.find(input => input.input_position === 0).is_double_spend, 1);
        }
        if (missingOutputs) {
            assert.equal((await other.getTransaction('spender')).is_stable, 0);
        }
    });
}
