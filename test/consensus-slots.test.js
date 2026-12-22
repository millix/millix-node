import {test} from 'node:test';
import assert from 'node:assert/strict';
import console from '../core/console';
import config from '../core/config/config';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import database from '../database/database';
import network from '../net/network';
import peer from '../net/peer';

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((resolvePromise, rejectPromise) => {
        resolve = resolvePromise;
        reject  = rejectPromise;
    });
    return {promise, resolve, reject};
}

function transaction(transactionID) {
    const now = Math.floor(Date.now() / 1000);
    return {
        transaction_id         : transactionID,
        transaction_date       : now - 60,
        create_date            : now - 60,
        version                : '0c0',
        transaction_input_list : [],
        transaction_output_list: []
    };
}

function setup(t) {
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const reads      = [];
    const rounds     = [];
    const repository = {
        getWalletUnstableTransactions: () => {
            const read = deferred();
            reads.push({
                ...read,
                activeRounds: consensus.getActiveConsensusRoundCount(),
                reservations: consensus._validationReservations.size
            });
            return read.promise;
        },
        getTransactionOutputs         : async() => [],
        listTransactionOutput         : async() => [],
        findUnstableTransaction       : async() => [],
        timeoutTransaction            : async() => {},
        clearTransactionObjectCache: () => {}
    };
    const log = t.mock.method(console, 'log', () => {});
    t.mock.method(database, 'getRepository', () => repository);
    t.mock.method(database, 'applyShards', async callback => callback('shard_zero'));
    t.mock.method(network, 'hasOutboundConnectionsSlotAvailable', () => true);
    t.mock.method(wallet, '_checkIfWalletUpdate', () => {});
    const startRound = t.mock.method(consensus, '_startConsensusRound', transactionID => {
        const round = deferred();
        rounds.push({...round, transactionID});
        return round.promise;
    });
    return {consensus, reads, rounds, repository, log, startRound};
}

const flush = () => new Promise(resolve => setImmediate(resolve));

function assertSlots(consensus, activeRounds, reservations) {
    assert.equal(consensus.getActiveConsensusRoundCount(), activeRounds);
    assert.equal(consensus._validationReservations.size, reservations);
    assert.ok(activeRounds + reservations <= config.CONSENSUS_VALIDATION_PARALLEL_PROCESS_MAX);
}

async function select(read, transactionID) {
    read.resolve([transaction(transactionID)]);
    await flush();
}

test('consensus whitelist filters eligible peers by node ID across connection directions', t => {
    const consensus = new WalletTransactionConsensus();
    const nodeRegistry = network._nodeRegistry;
    const whitelist = config.CONSENSUS_WHITELIST;
    t.after(() => {
        network._nodeRegistry = nodeRegistry;
        config.CONSENSUS_WHITELIST = whitelist;
    });

    const ready = {nodeConnectionReady: true, features: {version: config.NODE_MILLIX_VERSION}};
    const inbound = {...ready, nodeID: 'inbound', inBound: true};
    const outbound = {...ready, nodeID: 'outbound', outBound: true};
    const bidirectional = {...ready, nodeID: 'bidirectional', inBound: true, bidirectional: true};
    const unlisted = {...ready, nodeID: 'unlisted', inBound: true};
    const unready = {...ready, nodeID: 'unready', outBound: true, nodeConnectionReady: false};
    const old = {...ready, nodeID: 'old', outBound: true, features: {version: '1.21.0'}};
    network._nodeRegistry = {
        inbound      : [inbound],
        outbound     : [outbound],
        bidirectional: [bidirectional],
        unlisted     : [unlisted],
        unready      : [unready],
        old          : [old]
    };

    assert.deepEqual(whitelist, []);
    assert.deepEqual(new Set(consensus._selectNodesForConsensusRound(6)), new Set([inbound, outbound, bidirectional, unlisted]));

    config.CONSENSUS_WHITELIST = ['inbound', 'outbound', 'bidirectional', 'unready', 'old'];
    assert.deepEqual(new Set(consensus._selectNodesForConsensusRound(6)), new Set([inbound, outbound, bidirectional]));
    assert.deepEqual(consensus._selectNodesForConsensusRound(6, new Set(['inbound', 'outbound', 'bidirectional'])), []);
});

test('consensus whitelist accepts votes only from listed ready peers', t => {
    const whitelist = config.CONSENSUS_WHITELIST;
    config.CONSENSUS_WHITELIST = ['inbound', 'outbound'];
    t.after(() => config.CONSENSUS_WHITELIST = whitelist);

    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const replies = {};
    consensus._consensusRoundState.pending = {
        active                  : true,
        consensus_round_count   : 0,
        consensus_round_response: [replies],
        requestPeerValidation   : () => {}
    };
    const vote = {transaction_id: 'pending', valid: true};

    consensus.processTransactionValidationResponse(vote, {nodeID: 'unlisted', outBound: true, nodeConnectionReady: true});
    consensus.processTransactionValidationResponse(vote, {nodeID: 'inbound', inBound: true, nodeConnectionReady: false});
    assert.deepEqual(replies, {});

    consensus.processTransactionValidationResponse(vote, {nodeID: 'inbound', inBound: true, bidirectional: true, nodeConnectionReady: true});
    consensus.processTransactionValidationResponse(vote, {nodeID: 'outbound', outBound: true, nodeConnectionReady: true});
    assert.deepEqual(replies, {inbound: {response: vote}, outbound: {response: vote}});
});

test('concurrent calls keep their reservations when an active round finishes during selection', {timeout: 5000}, async t => {
    const {consensus, reads, rounds, log} = setup(t);

    const first = consensus.doValidateTransaction();
    await select(reads[0], 'first');
    const second = consensus.doValidateTransaction();
    assertSlots(consensus, 1, 1);

    consensus._consensusRoundState.finalizing = {active: false};
    await consensus.doValidateTransaction();
    const capacityLog = log.mock.calls.find(({arguments: args}) => args[0].includes('validation capacity reached'));
    assert.deepEqual(capacityLog?.arguments[1], {
        limit               : config.CONSENSUS_VALIDATION_PARALLEL_PROCESS_MAX,
        activeTransactionIDs: ['first'],
        reservations        : 1
    });

    rounds[0].reject(new Error('first round ended'));
    await first;
    assertSlots(consensus, 0, 1);

    const third = consensus.doValidateTransaction();
    assertSlots(consensus, 0, 2);
    await consensus.doValidateTransaction();
    assert.equal(reads.length, 2);

    await select(reads[1], 'second');
    assertSlots(consensus, 1, 1);
    assert.equal(reads[2].activeRounds, 1, 'promotion is visible when the mutex admits the next selection');
    assert.equal(reads[2].reservations, 1);
    await consensus.doValidateTransaction();

    await select(reads[2], 'third');
    assertSlots(consensus, 2, 0);
    await consensus.doValidateTransaction();
    assert.equal(reads.length, 3);
    assert.deepEqual(rounds.map(round => round.transactionID), ['first', 'second', 'third']);

    rounds[1].reject(new Error('second round ended'));
    await second;
    assert.equal(consensus.isRunningValidationForWalletTransaction(), true);
    const fourth = consensus.doValidateTransaction();
    assertSlots(consensus, 1, 1);
    await select(reads[3], 'fourth');
    assertSlots(consensus, 2, 0);
    rounds[2].reject(new Error('third round ended'));
    rounds[3].reject(new Error('fourth round ended'));
    await Promise.all([third, fourth]);
    assertSlots(consensus, 0, 0);
    assert.equal(consensus.isRunningValidationForWalletTransaction(), false);
});

test('empty selection, late eligibility changes, and selection failure release the reservation', {timeout: 5000}, async t => {
    const {consensus, reads, rounds} = setup(t);
    consensus._lastTransactionValidatedTimestamp = Date.now();
    const empty = consensus.doValidateTransaction();
    reads[0].resolve([]);
    await empty;
    assertSlots(consensus, 0, 0);
    assert.equal(consensus._lastTransactionValidatedTimestamp, undefined);

    const retry = consensus.doValidateTransaction();
    consensus.getRetryTransactionList().deferred = Date.now() + 60000;
    await select(reads[1], 'deferred');
    await retry;
    assertSlots(consensus, 0, 0);

    const rejected = consensus.doValidateTransaction();
    consensus.getRejectedTransactionList().add('rejected');
    await select(reads[2], 'rejected');
    await rejected;
    assertSlots(consensus, 0, 0);
    assert.equal(rounds.length, 0);

    const applyShards = t.mock.method(database, 'applyShards');
    applyShards.mock.mockImplementationOnce(() => {
        throw new Error('selection failed');
    });
    await consensus.doValidateTransaction();
    assertSlots(consensus, 0, 0);

    const resumed = consensus.doValidateTransaction();
    await select(reads[3], 'ready');
    assertSlots(consensus, 1, 0);
    rounds[0].reject(new Error('round ended'));
    await resumed;
    assertSlots(consensus, 0, 0);
});

test('reset discards an in-progress selection and a queued selection', {timeout: 5000}, async t => {
    const {consensus, reads, rounds} = setup(t);
    const selecting = consensus.doValidateTransaction();
    const queued = consensus.doValidateTransaction();
    assertSlots(consensus, 0, 2);

    consensus.clearState();
    const replacement = consensus.doValidateTransaction();
    assertSlots(consensus, 0, 1);
    reads[0].resolve([transaction('stale')]);
    await Promise.all([selecting, queued]);
    assertSlots(consensus, 0, 1);
    assert.equal(reads.length, 2);
    assert.deepEqual(consensus.getRetryTransactionList(), {});
    assert.equal(rounds.length, 0);

    await select(reads[1], 'current');
    assert.deepEqual(rounds.map(round => round.transactionID), ['current']);
    rounds[0].reject(new Error('round ended'));
    await replacement;
    assertSlots(consensus, 0, 0);
});

test('late round cleanup after a reset preserves the replacement for the same transaction', {timeout: 5000}, async t => {
    const {consensus, reads, rounds} = setup(t);
    const original = consensus.doValidateTransaction();
    await select(reads[0], 'same');

    consensus.clearState();
    const replacement = consensus.doValidateTransaction();
    await select(reads[1], 'same');
    const replacementRound = consensus._consensusRoundState.same;
    rounds[0].reject(new Error('stale round ended'));
    await original;
    assert.equal(consensus._consensusRoundState.same, replacementRound);
    assertSlots(consensus, 1, 0);

    rounds[1].reject(new Error('replacement round ended'));
    await replacement;
    assertSlots(consensus, 0, 0);
});

function setupPeerConsensus(t, inputs = []) {
    const fixture = setup(t);
    const {consensus, repository, startRound} = fixture;
    startRound.mock.restore();
    repository.getTransactionObject = async transactionID => ({
        ...transaction(transactionID),
        transaction_input_list: inputs
    });
    repository.normalizeTransactionObject = value => value;
    repository.findInvalidInputSource = async() => undefined;
    t.mock.method(database, 'firstShards', async callback => callback('shard_zero'));
    t.mock.method(walletUtils, 'isValidTransactionHash', () => true);
    t.mock.method(walletUtils, 'verifyTransaction', async() => [true]);
    const socket = {nodeID: 'peer'};
    t.mock.method(consensus, '_selectNodesForConsensusRound', () => [socket]);
    const timers = t.mock.method(global, 'setTimeout', () => {});
    const requests = [];
    t.mock.method(peer, 'transactionValidationRequest', ({transaction_id, request_id, notify_available}, ws) => {
        const request = deferred();
        requests.push({...request, transactionID: transaction_id, requestID: request_id, notify: notify_available, ws});
        return request.promise;
    });
    return {...fixture, timers, requests};
}

function setupValidators(t, nodeIDs) {
    const fixture = setupPeerConsensus(t);
    fixture.consensus._selectNodesForConsensusRound.mock.restore();
    const registry = network._nodeRegistry;
    t.after(() => network._nodeRegistry = registry);
    network._nodeRegistry = {};
    const addValidator = nodeID => {
        network._nodeRegistry[nodeID] = [{
            nodeID, nodeConnectionReady: true, consensusTimeoutCount: 0, features: {version: config.NODE_MILLIX_VERSION}
        }];
    };
    nodeIDs.forEach(addValidator);
    return {...fixture, addValidator};
}

test('watchdog status distinguishes discarded replies from pending votes and declined requests', {timeout: 5000}, async t => {
    const {consensus, reads, requests, log} = setupValidators(t, ['a', 'b', 'c', 'd', 'e', 'f']);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    for (let i = 0; i < 6; i++) {
        requests[i].resolve({type: i === 2 ? 'node_not_available' : 'validation_start'});
        await flush();
    }
    const payment = {transaction_id: 'payment'};
    consensus.processTransactionValidationResponse({...payment, valid: true}, requests[0].ws);
    consensus.processTransactionValidationResponse({...payment, valid: false, cause: 'peer_error'}, requests[1].ws);
    consensus.processTransactionValidationResponse({...payment, valid: false, cause: 'transaction_validation_max_depth'}, requests[3].ws);
    consensus.processTransactionValidationResponse({...payment, valid: false, cause: 'transaction_not_found', transaction_id_fail: 'input'}, requests[4].ws);
    consensus._validationWatchDogState.payment = {timestamp: Date.now() - config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX};
    await consensus.doConsensusTransactionValidationWatchDog();
    await validation;

    const timeouts = log.mock.calls.filter(({arguments: args}) => args[0] === '[wallet-transaction-consensus-status] consensus timeout');
    assert.equal(timeouts.length, 1);
    const [, id, summary] = timeouts[0].arguments;
    assert.equal(id, 'payment');
    assert.deepEqual(JSON.parse(summary), {
        reason: 'watchdog', round: 0, votes: 1, required: config.CONSENSUS_ROUND_NODE_COUNT,
        pending: 1, registeredPeers: 6, requests: 6, accepted: 5, declined: 1,
        declineReasons: {busy: 0, capacity: 0, missing_version: 0, incompatible_version: 0, unknown: 1},
        ackTimeouts: 0, requestErrors: 0, peerErrors: 1, validatorTimeouts: 0, depthLimit: 1,
        otherAbstentions: 0, missingTransaction: 0, discardedMissingInputs: 1,
        emptyPeerSelections: 4, expiredPending: 0, capacityWatches: 0, capacityNotifications: 0
    });
    assert.equal(consensus._transactionRetryAttempt.payment, 1);
    assertSlots(consensus, 0, 0);
});

test('a decline defers the same validator across payments while another validator can accept immediately', async t => {
    const {consensus, reads, requests, addValidator} = setupValidators(t, ['full']);
    const first = consensus.doValidateTransaction();
    await select(reads[0], 'first');
    addValidator('ready');
    requests[0].resolve({type: 'node_not_available', reason: 'capacity'});
    await flush();
    assert.deepEqual(requests.map(request => request.ws.nodeID), ['full', 'ready']);
    assert.equal(consensus._consensusRoundState.first.roundStats.declineReasons.capacity, 1);
    assert.deepEqual(Object.keys(consensus._consensusRoundState.first.consensus_round_response[0]), ['ready']);

    requests[1].resolve({type: 'validation_start'});
    await flush();
    consensus.processTransactionValidationResponse({transaction_id: 'first', valid: true}, requests[1].ws);
    const second = consensus.doValidateTransaction();
    await select(reads[1], 'second');
    assert.equal(requests[2].ws.nodeID, 'ready');
    assert.equal(consensus._consensusRoundState.second.roundStats.declined, 0);
    consensus.clearState();
    await Promise.all([first, second]);
    assert.equal(consensus._selectNodesForConsensusRound(2).length, 2);
});

test('busy and unknown declines back off with bounded jitter, then admission clears the delay', async t => {
    const {consensus, reads, requests, timers} = setupValidators(t, ['limited']);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.method(Math, 'random', () => 0.5);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    const round = consensus._consensusRoundState.payment;
    const reasons = ['busy', 'busy', undefined, '__proto__', 'busy'];
    const waits = [7500, 15000, 30000, 45000, 45000];
    for (const [index, reason] of reasons.entries()) {
        requests[index].resolve({type: 'node_not_available', reason});
        await flush();
        assert.deepEqual(round.consensus_round_response[0], {});
        assert.equal(round.consensus_round_node_discard.size, 0);
        now += waits[index] - 1;
        round.requestPeerValidation();
        assert.equal(requests.length, index + 1);
        now++;
        timers.mock.calls[index].arguments[0]();
        assert.equal(requests.length, index + 2);
    }

    requests[5].resolve({type: 'validation_start'});
    await flush();
    assert.equal(round.roundStats.accepted, 1);
    assert.deepEqual(round.roundStats.declineReasons,
        {busy: 3, capacity: 0, missing_version: 0, incompatible_version: 0, unknown: 2});
    assert.equal(consensus._backOffValidator('limited', 'busy'), waits[0]);
    consensus.clearState();
    await validation;
});

test('only a matching vacancy notification can shorten capacity backoff and retries still require admission', async t => {
    const {consensus, reads, requests} = setupValidators(t, ['full']);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    network._nodeRegistry.full[0].connectionID = 'current';
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    const round = consensus._consensusRoundState.payment;
    const {ws, requestID, notify} = requests[0];
    assert.equal(notify, true);
    const decline = {type: 'node_not_available', reason: 'capacity', notify_available: true, request_id: requestID};
    requests[0].resolve(decline);
    await flush();
    assert.equal(round.roundStats.capacityWatches, 1);
    now += 2000;
    const wake = {request_id: requestID};
    consensus.processTransactionValidationAvailable(wake, {...ws, connectionID: 'previous'});
    consensus.processTransactionValidationAvailable(wake, {...ws, nodeID: 'other'});
    consensus.processTransactionValidationAvailable({request_id: 'stale'}, ws);
    assert.equal(requests.length, 1);
    assert.deepEqual(consensus._selectNodesForConsensusRound(), []);
    consensus.processTransactionValidationAvailable(wake, ws);
    consensus.processTransactionValidationAvailable(wake, ws);
    assert.equal(requests.length, 2);
    assert.notEqual(requests[1].requestID, requestID);
    assert.equal(round.roundStats.capacityNotifications, 1);
    assert.equal(round.roundStats.accepted, 0);
    assert.equal(consensus._roundStatus(round).votes, 0);
    requests[1].resolve({...decline, request_id: requests[1].requestID});
    await flush();
    // No tight retry loop if a peer repeatedly claims immediate availability.
    consensus.processTransactionValidationAvailable({request_id: requests[1].requestID}, ws);
    round.requestPeerValidation();
    assert.equal(requests.length, 2);
    now += 1000;
    round.requestPeerValidation();
    assert.equal(requests.length, 3);
    requests[2].resolve({type: 'validation_start'});
    await flush();
    assert.equal(consensus._validatorBackoff.has(ws.nodeID), false);
    assert.equal(round.roundStats.accepted, 1);
    assert.equal(consensus._roundStatus(round).votes, 0);
    consensus.clearState();
    await validation;
});

for (const subscribed of [true, false]) {
    test(`a capacity decline ${subscribed ? 'with' : 'without'} a watch retries five seconds after the reply`, async t => {
        const {consensus, reads, requests, timers} = setupValidators(t, ['full']);
        let now = Date.now();
        t.mock.method(Date, 'now', () => now);
        const validation = consensus.doValidateTransaction();
        await select(reads[0], 'payment');
        let timer = 0;
        const tick = (expected, elapsed = 0) => {
            const [callback, delay] = timers.mock.calls[timer++].arguments;
            assert.equal(delay, expected);
            now += delay - elapsed;
            callback();
        };
        for (let attempt = 0; attempt < 2; attempt++) {
            now += 250; // Response latency puts the retry between regular polls.
            const declinedAt = now;
            requests[attempt].resolve({
                type: 'node_not_available', reason: 'capacity', notify_available: subscribed, request_id: requests[attempt].requestID
            });
            await flush();
            assert.equal(consensus._validatorBackoff.get('full').retryAt, declinedAt + 5000);
            tick(1000, 250);
            tick(4000);
            assert.equal(requests.length, attempt + 1);
            tick(250);
            assert.equal(now - declinedAt, 5000);
            assert.equal(requests.length, attempt + 2);
            assert.notEqual(requests[attempt + 1].requestID, requests[attempt].requestID);
        }
        consensus.clearState();
        await validation;
    });
}

test('repeated capacity declines keep the five-second wait and prefer untried peers', t => {
    const {consensus, addValidator} = setupValidators(t, ['limited']);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.method(Math, 'random', () => 0.5);
    const first = consensus._backOffValidator('limited', 'capacity');
    now += first;
    const second = consensus._backOffValidator('limited', 'capacity');
    assert.equal(first, 5000);
    assert.equal(second, first);
    assert.deepEqual(consensus._selectNodesForConsensusRound(), []);
    now += second;
    addValidator('other');
    assert.equal(consensus._selectNodesForConsensusRound(1)[0].nodeID, 'other');
    assert.equal(consensus._selectNodesForConsensusRound(1, new Set(['other']))[0].nodeID, 'limited');
    assert.equal(consensus._selectNodesForConsensusRound(2).length, 2);
    // Capacity retries do not increase the delay for a later busy reply.
    assert.equal(consensus._backOffValidator('limited', 'busy'), 7500);
});

test('version declines use the longest cooldown and appear in completed round logs', async t => {
    const {consensus, reads, requests, log} = setupValidators(t, ['a', 'b']);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    requests[0].resolve({type: 'node_not_available', reason: 'missing_version'});
    await flush();
    requests[1].resolve({type: 'node_not_available', reason: 'incompatible_version'});
    await flush();
    now += 59999;
    assert.deepEqual(consensus._selectNodesForConsensusRound(), []);
    now++;
    assert.equal(consensus._selectNodesForConsensusRound().length, 2);
    for (let i = 0; i < config.CONSENSUS_ROUND_NODE_COUNT; i++) {
        consensus.processTransactionValidationResponse({transaction_id: 'payment', valid: true}, {nodeID: 'voter-' + i});
    }
    const summary = log.mock.calls.find(({arguments: args}) =>
        args[0] === '[wallet-transaction-consensus-status] validation requests');
    assert.deepEqual(JSON.parse(summary.arguments[2]).declineReasons,
        {busy: 0, capacity: 0, missing_version: 1, incompatible_version: 1, unknown: 0});
    consensus.clearState();
    await validation;
});

test('active traffic cannot keep an old request alive or shorten another validator’s processing time', async t => {
    const {consensus, reads, requests, addValidator} = setupValidators(t, ['old']);
    const originalWait = config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    config.CONSENSUS_VALIDATION_WAIT_TIME_MAX = 60000;
    t.after(() => config.CONSENSUS_VALIDATION_WAIT_TIME_MAX = originalWait);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    const round = consensus._consensusRoundState.payment;
    const replies = round.consensus_round_response[0];
    addValidator('later');
    requests[0].resolve({type: 'validation_start'});
    await flush();
    now += 12000;
    addValidator('voter');
    requests[1].resolve({type: 'validation_start'});
    await flush();
    requests[2].resolve({type: 'validation_start'});
    await flush();
    const vote = {transaction_id: 'payment', valid: true};
    consensus.processTransactionValidationResponse(vote, requests[2].ws);

    now += 48000;
    addValidator('fresh');
    round.requestPeerValidation();
    assert.equal(round.timestamp, now);
    addValidator('replacement');
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(round.roundStats.expiredPending, 1);
    assert.equal(replies.old, undefined);
    assert.ok(replies.later);
    assert.ok(replies.fresh);
    assert.equal(replies.voter.response, vote);
    assert.equal(requests.length, 5);
    assert.equal(requests[4].ws.nodeID, 'replacement');
    assert.equal(consensus._validatorBackoff.has('old'), true);

    now += 12000;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(round.roundStats.expiredPending, 2);
    assert.equal(replies.later, undefined);
    assert.ok(replies.fresh);
    assert.equal(replies.voter.response, vote);
    consensus.clearState();
    await validation;
});

test('eight votes allow two spare requests and only a matching timeout opens a replacement slot', async t => {
    const {consensus, reads, requests, log} = setupValidators(t, Array.from({length: 14}, (_, i) => 'peer-' + i));
    const originalCount = config.CONSENSUS_ROUND_NODE_COUNT;
    config.CONSENSUS_ROUND_NODE_COUNT = 8;
    t.after(() => config.CONSENSUS_ROUND_NODE_COUNT = originalCount);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    const round = consensus._consensusRoundState.payment;
    const replies = round.consensus_round_response[0];
    for (let i = 0; i < 10; i++) {
        round.requestPeerValidation();
    }
    assert.equal(requests.length, 10); // Includes requests still waiting for an acknowledgment.
    for (const request of requests) {
        request.resolve({type: 'validation_start'});
    }
    await flush();
    assert.equal(requests.length, 10);
    const vote = {transaction_id: 'payment', valid: true};
    for (let i = 0; i < 7; i++) {
        consensus.processTransactionValidationResponse(vote, requests[i].ws);
    }
    const pending = () => Object.values(replies).filter(entry => !entry.response).length;
    assert.equal(pending(), 3);
    const slow = requests[7];
    const timeout = {transaction_id: 'payment', valid: false, cause: 'consensus_timeout', request_id: slow.requestID};
    assert.ok(slow.requestID);
    consensus.processTransactionValidationResponse({...timeout, request_id: 'stale'}, slow.ws);
    consensus.processTransactionValidationResponse({...timeout, request_id: undefined}, slow.ws);
    consensus.processTransactionValidationResponse(timeout, {...slow.ws, connectionID: 'previous'});
    consensus.processTransactionValidationResponse({...timeout, request_id: requests[0].requestID}, requests[0].ws);
    assert.equal(replies[requests[0].ws.nodeID].response, vote);
    assert.equal(round.roundStats.validatorTimeouts, 0);
    assert.equal(requests.length, 10);

    consensus.processTransactionValidationResponse(timeout, slow.ws);
    consensus.processTransactionValidationResponse(timeout, slow.ws);
    round.requestPeerValidation();
    assert.equal(round.roundStats.validatorTimeouts, 1);
    assert.equal(round.roundStats.peerErrors, 0);
    assert.equal(round.consensus_round_count, 0);
    assert.equal(round.consensus_round_invalid_count, 0);
    assert.equal(requests.length, 11);
    assert.equal(pending(), 3);
    assert.equal(replies[slow.ws.nodeID], undefined);
    assert.equal(consensus._validatorBackoff.has(slow.ws.nodeID), true);

    consensus.processTransactionValidationResponse(vote, requests[8].ws);
    assert.equal(round.consensus_round_count, 1);
    assert.equal(round.consensus_round_validation_count, 1);
    const summary = log.mock.calls.find(({arguments: args}) =>
        args[0] === '[wallet-transaction-consensus-status] validation requests');
    assert.equal(JSON.parse(summary.arguments[2]).validatorTimeouts, 1);
    consensus.clearState();
    await validation;
});

test('late acknowledgments cannot drop a replacement request or an existing vote', async t => {
    const {consensus, reads, requests} = setupValidators(t, ['slow']);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    const round = consensus._consensusRoundState.payment;
    now += 16000;
    round.requestPeerValidation(); // An empty poll must not keep an old request alive.
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(round.roundStats.expiredPending, 1);
    assert.deepEqual(round.consensus_round_response[0], {});
    assert.equal(requests.length, 1);
    now += 10000;
    round.requestPeerValidation();
    assert.equal(requests.length, 2);
    const replacement = round.consensus_round_response[0].slow;
    requests[0].reject('node_timeout');
    await flush();
    assert.equal(round.consensus_round_response[0].slow, replacement);
    assert.equal(round.roundStats.ackTimeouts, 0);
    const vote = {transaction_id: 'payment', valid: true};
    consensus.processTransactionValidationResponse(vote, requests[1].ws);
    requests[1].resolve({type: 'node_not_available', reason: 'busy'});
    await flush();
    assert.equal(round.roundStats.declined, 0);
    assert.equal(round.consensus_round_response[0].slow.response, vote);
    consensus.clearState();
    await validation;
});

test('an admission timeout releases the pending slot and defers the peer until a later retry', async t => {
    const {consensus, reads, requests} = setupValidators(t, ['unresponsive']);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    const round = consensus._consensusRoundState.payment;
    requests[0].reject('node_timeout');
    await flush();
    assert.equal(round.roundStats.ackTimeouts, 1);
    assert.deepEqual(round.consensus_round_response[0], {});
    assert.deepEqual(consensus._selectNodesForConsensusRound(), []);
    consensus.clearState();
    await validation;
});

test('a peer request completing after reset only belongs to its original round', {timeout: 5000}, async t => {
    const {consensus, reads, requests} = setupPeerConsensus(t);

    const original = consensus.doValidateTransaction();
    await select(reads[0], 'same');
    assert.equal(requests.length, 1);
    consensus.clearState();
    await original;

    const replacement = consensus.doValidateTransaction();
    await select(reads[1], 'same');
    assert.equal(requests.length, 2);
    const replacementRound = consensus._consensusRoundState.same;
    const pendingResponse = replacementRound.consensus_round_response[0].peer;
    assert.ok(pendingResponse);

    requests[0].resolve({type: 'node_not_available'});
    await flush();
    assert.equal(replacementRound.consensus_round_response[0].peer, pendingResponse);
    assert.equal(replacementRound.consensus_round_node_discard.has('peer'), false);
    assert.equal(requests.length, 2);

    consensus.clearState();
    await replacement;
    requests[1].resolve({type: 'validation_start'});
    await flush();
});

const invalidInput = {output_transaction_id: 'invalid-source', output_position: 1, output_shard_id: 'shard_zero'};
const healthyInput = {output_transaction_id: 'healthy-source', output_position: 0, output_shard_id: 'shard_zero'};

test('a local invalid input flag cannot bypass independent peer validation', {timeout: 5000}, async t => {
    const {consensus, reads, repository, requests} = setupPeerConsensus(t, [healthyInput, invalidInput]);
    repository.findInvalidInputSource = t.mock.fn(async () => invalidInput);
    repository.invalidateTransaction = t.mock.fn();
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'target');
    assert.deepEqual(requests.map(request => request.transactionID), ['target']);
    assert.equal(repository.invalidateTransaction.mock.callCount(), 0);
    assert.equal(consensus.getRejectedTransactionList().has('target'), false);
    consensus.clearState();
    await validation;
});

test('an unavailable transaction releases its slot without invalidation or a peer request', {timeout: 5000}, async t => {
    const {consensus, reads, repository, requests} = setupPeerConsensus(t);
    repository.getTransactionObject = async () => { throw Error('local read failed'); };
    repository.invalidateTransaction = t.mock.fn();
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'unavailable');
    await validation;
    assert.deepEqual(requests, []);
    assert.equal(repository.invalidateTransaction.mock.callCount(), 0);
    assertSlots(consensus, 0, 0);
});

test('a pending verification blocks early votes and cannot invalidate a replacement round', {timeout: 5000}, async t => {
    const {consensus, reads, repository, requests} = setupPeerConsensus(t, [invalidInput]);
    const lookup = deferred();
    walletUtils.verifyTransaction.mock.mockImplementationOnce(() => lookup.promise);
    repository.invalidateTransaction = t.mock.fn();

    const original = consensus.doValidateTransaction();
    await select(reads[0], 'target');
    const originalRound = consensus._consensusRoundState.target;
    assert.equal(walletUtils.verifyTransaction.mock.callCount(), 1);
    assert.deepEqual(requests, []);
    consensus.processTransactionValidationResponse({transaction_id: 'target', valid: true}, {nodeID: 'early'});
    assert.deepEqual(originalRound.consensus_round_response, [{}]);

    consensus.clearState();
    const replacement = consensus.doValidateTransaction();
    await select(reads[1], 'target');
    const replacementRound = consensus._consensusRoundState.target;
    assert.deepEqual(requests.map(request => request.transactionID), ['target']);

    lookup.resolve([false, 'transaction_object_invalid']);
    await original;
    assert.equal(repository.invalidateTransaction.mock.callCount(), 0);
    assert.equal(consensus._consensusRoundState.target, replacementRound);
    assertSlots(consensus, 1, 0);

    consensus.clearState();
    await replacement;
});

test('watchdog restarts the network during selection', {timeout: 5000}, async t => {
    const {consensus, reads, rounds} = setup(t);
    const stop = t.mock.method(network, 'stop', async() => {});
    const initialize = t.mock.method(network, 'initialize', async() => {});
    const scheduleRestart = t.mock.method(global, 'setTimeout', () => {});
    const selecting = consensus.doValidateTransaction();
    consensus._lastTransactionValidatedTimestamp = Date.now() - 2 * config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX - 1;

    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(stop.mock.callCount(), 1);
    assert.equal(scheduleRestart.mock.callCount(), 1);
    const [restart, delay] = scheduleRestart.mock.calls[0].arguments;
    assert.equal(delay, 5000);
    await restart();
    assert.equal(initialize.mock.callCount(), 1);

    reads[0].resolve([transaction('stale')]);
    await selecting;
    assertSlots(consensus, 0, 0);
    assert.equal(rounds.length, 0);
});

test('watchdog retries peer requests only after the callback is installed', {timeout: 5000}, async t => {
    const {consensus, reads, rounds} = setup(t);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'pending');
    const round = consensus._consensusRoundState.pending;
    const oldTimestamp = Date.now() - 16000;
    round.timestamp = oldTimestamp;

    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(round.timestamp, oldTimestamp);
    round.requestPeerValidation = t.mock.fn();
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(round.requestPeerValidation.mock.callCount(), 1);
    assert.ok(round.timestamp > oldTimestamp);

    rounds[0].reject(new Error('round ended'));
    await validation;
    assert.equal(consensus._validationWatchDogState.pending, undefined);
    assertSlots(consensus, 0, 0);
});

test('failed not-found notification settles the round and releases its state', {timeout: 5000}, async t => {
    const {consensus, reads, rounds, repository, log} = setup(t);
    const timeoutTransaction = t.mock.method(repository, 'timeoutTransaction');
    const notificationError = new Error('wallet notification failed');
    t.mock.method(wallet, 'notifyTransactionChanged', () => {
        throw notificationError;
    });
    const scheduleNext = t.mock.method(global, 'setTimeout', () => {});
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'missing-input');
    const round = consensus._consensusRoundState['missing-input'];
    round.transaction = transaction('missing-input');
    round.resolve = rounds[0].resolve;
    round.requestPeerValidation = () => {};
    round.consensus_round_not_found_count = config.CONSENSUS_ROUND_NOT_FOUND_MAX - 1;
    const response = {
        transaction_id     : 'missing-input',
        transaction_id_fail: 'input',
        valid              : false,
        cause              : 'transaction_not_found'
    };

    for (let index = 0; index < config.CONSENSUS_ROUND_NODE_COUNT; index++) {
        await consensus.processTransactionValidationResponse(response, {nodeID: `peer-${index}`});
    }

    await validation;
    assert.equal(timeoutTransaction.mock.callCount(), 1);
    assert.equal(scheduleNext.mock.callCount(), 1);
    assert.equal(consensus._consensusRoundState['missing-input'], undefined);
    assert.ok(consensus.getRejectedTransactionList().has('missing-input'));
    assert.ok(log.mock.calls.some(({arguments: args}) => args[2] === notificationError));
    assertSlots(consensus, 0, 0);
});

test('outgoing rounds reserve a validator until its reply, including the admission wait', async t => {
    const {consensus, reads, requests} = setupValidators(t, ['only']);
    const first = consensus.doValidateTransaction();
    await select(reads[0], 'first');
    const second = consensus.doValidateTransaction();
    await select(reads[1], 'second');
    assert.equal(requests.length, 1);
    const other = consensus._consensusRoundState.second;
    requests[0].resolve({type: 'validation_start'});
    await flush();
    other.requestPeerValidation();
    assert.equal(requests.length, 1);
    assert.equal(other.roundStats.declined, 0);

    consensus.processTransactionValidationResponse({transaction_id: 'first', valid: true}, requests[0].ws);
    other.requestPeerValidation();
    assert.deepEqual(requests.map(request => request.transactionID), ['first', 'second']);
    assert.equal(requests[1].ws.nodeID, 'only');
    consensus.clearState();
    await Promise.all([first, second]);
});

async function twoPayments(t, validators = []) {
    const fixture = setupValidators(t, validators);
    const {consensus, reads} = fixture;
    const original = config.CONSENSUS_ROUND_NODE_COUNT;
    config.CONSENSUS_ROUND_NODE_COUNT = 8;
    const first = consensus.doValidateTransaction();
    await select(reads[0], 'newer');
    const second = consensus.doValidateTransaction();
    await select(reads[1], 'near');
    t.after(async() => {
        config.CONSENSUS_ROUND_NODE_COUNT = original;
        consensus.clearState();
        await Promise.all([first, second]);
    });
    const vote = (nodeID, transaction_id = 'near') => consensus.processTransactionValidationResponse(
        {transaction_id, valid: false, cause: 'transaction_double_spend'}, {nodeID});
    for (let i = 0; i < 6; i++) {
        vote('voter-' + i);
    }
    return {...fixture, ...consensus._consensusRoundState, vote};
}

test('a vacancy helps a 6/8 round without moving pending requests, votes or the deadline', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const {consensus, requests, addValidator, near, newer, vote} = await twoPayments(t, ['offered']);
    const {ws, requestID} = requests[0];
    requests[0].resolve({type: 'node_not_available', reason: 'capacity', notify_available: true, request_id: requestID});
    await flush();
    const started = now;
    consensus._validationWatchDogState.near = {timestamp: started};
    addValidator('pending');
    newer.requestPeerValidation();
    assert.equal(requests[1].transactionID, 'near');
    addValidator('reserved');
    newer.requestPeerValidation();
    assert.equal(requests[2].transactionID, 'newer');
    now += 1000;
    consensus.processTransactionValidationAvailable({request_id: requestID}, ws);
    consensus.processTransactionValidationAvailable({request_id: requestID}, ws);
    assert.equal(requests.length, 4);
    assert.equal(requests[3].transactionID, 'near');
    assert.equal(requests[3].ws, ws);
    assert.equal(near.roundStats.priorityRequests, 2);
    assert.equal(near.roundStats.capacityHintRequests, 1);
    assert.equal(consensus._roundStatus(near).votes, 6);
    assert.equal(consensus._roundStatus(near).pending, 2);

    // Both missing votes are covered. A spare cannot take priority.
    addValidator('next');
    newer.requestPeerValidation();
    assert.equal(requests[4].transactionID, 'newer');
    assert.equal(requests[4].ws.nodeID, 'next');
    assert.equal(newer.consensus_round_response[0].reserved.requestID, requests[2].requestID);
    vote('pending');
    vote('pending');
    assert.equal(consensus._roundStatus(near).votes, 7);
    assert.equal(near.consensus_round_double_spend_count, 0);
    assert.equal(consensus._validationWatchDogState.near.timestamp, started);
    vote('offered');
    assert.equal(near.consensus_round_double_spend_count, 1);
    assert.equal(near.consensus_round_count, 1);
    assert.equal(consensus._roundStatus(near).votes, 0);
});

test('a priority decline leaves the next turn to the other payment', async t => {
    const {requests, addValidator, newer, near} = await twoPayments(t);
    addValidator('full');
    newer.requestPeerValidation();
    addValidator('free');
    requests[0].resolve({type: 'node_not_available', reason: 'capacity'});
    await flush();
    assert.equal(near.roundStats.declined, 1);
    assert.deepEqual(requests.map(request => request.transactionID), ['near', 'newer']);
    assert.equal(newer.roundStats.priorityRequests, undefined);
});

test('a vacancy excluded by the preferred round remains usable by the watching payment', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const {consensus, requests, addValidator, newer, near} = await twoPayments(t, ['voter-0']);
    const {ws, requestID} = requests[0];
    requests[0].resolve({type: 'node_not_available', reason: 'capacity', notify_available: true, request_id: requestID});
    await flush();
    addValidator('alternative');
    now += 1000;
    consensus.processTransactionValidationAvailable({request_id: requestID}, ws);
    assert.deepEqual(requests.slice(1).map(request => [request.transactionID, request.ws.nodeID]),
        [['near', 'alternative'], ['newer', 'voter-0']]);
    assert.equal(newer.roundStats.capacityHintRequests, 1);
    assert.equal(near.roundStats.priorityRequests, 1);
});

for (const excluded of [false, true]) {
    test(`a blocked payment shares a vacancy with a settled payment only if the validator is eligible (excluded=${excluded})`, async t => {
        let now = Date.now();
        t.mock.method(Date, 'now', () => now);
        const {consensus, requests, reads} = setupValidators(t, ['offered']);
        const first = consensus.doValidateTransaction();
        await select(reads[0], 'blocked');
        const {ws, requestID} = requests[0];
        requests[0].resolve({type: 'node_not_available', reason: 'capacity', notify_available: true, request_id: requestID});
        await flush();
        const second = consensus.doValidateTransaction();
        await select(reads[1], 'settled');
        const {blocked, settled} = consensus._consensusRoundState;
        blocked.fundingBlocked = true;
        assert.equal(settled.selectedForSettledInputs, true);
        if (excluded) {
            settled.consensus_round_node_discard.add(ws.nodeID);
        }
        now += 1000;
        consensus.processTransactionValidationAvailable({request_id: requestID}, ws);
        consensus.processTransactionValidationAvailable({request_id: requestID}, ws);
        assert.deepEqual(requests.map(r => r.transactionID), ['blocked', excluded ? 'blocked' : 'settled']);
        assert.equal(settled.roundStats.sharedVacancies || 0, excluded ? 0 : 1);
        assert.equal(consensus._roundStatus(settled).votes, 0);
        assert.equal(consensus._roundStatus(blocked).votes, 0);
        assert.notEqual(requests[1].requestID, requestID);
        consensus.clearState();
        await Promise.all([first, second]);
    });
}

test('a delayed vacancy can help a close round after the watcher fills its reserve slots', async t => {
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const {consensus, timers, requests, near, newer} = await twoPayments(t, ['offered']);
    const {ws, requestID} = requests[0];
    requests[0].resolve({type: 'node_not_available', reason: 'capacity', notify_available: true, request_id: requestID});
    await flush();
    consensus.processTransactionValidationAvailable({request_id: requestID}, ws);
    const [wake, wait] = timers.mock.calls.at(-1).arguments;
    assert.equal(wait, 1000);
    for (let i = 0; i < 10; i++) {
        newer.consensus_round_response[0]['busy-' + i] = {timestamp: now};
    }
    now += wait;
    wake();
    assert.deepEqual(requests.map(request => request.transactionID), ['newer', 'near']);
    assert.equal(near.roundStats.capacityHintRequests, 1);
    assert.equal(consensus._roundStatus(newer).pending, 10);
});

test('priority respects voter exclusions, paused or draining rounds and watchdog expiry', async t => {
    const {consensus, requests, addValidator, newer, near} = await twoPayments(t);
    addValidator('voter-1');
    newer.requestPeerValidation();
    near.yieldTo = 'waiting';
    addValidator('draining');
    newer.requestPeerValidation();
    delete near.yieldTo;
    near.active = false;
    near.paused = true;
    addValidator('paused');
    newer.requestPeerValidation();
    near.active = true;
    delete near.paused;
    consensus._validationWatchDogState.near = {timestamp: Date.now() - config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX};
    addValidator('expired');
    newer.requestPeerValidation();
    assert.deepEqual(requests.map(request => request.transactionID), ['newer', 'newer', 'newer', 'newer']);
    assert.equal(consensus._roundStatus(near).pending, 0);
});

test('a 7/8 round gets first pick over a 6/8 round, and a 5/8 round has no priority', async t => {
    const {consensus, requests, addValidator, newer, near, vote} = await twoPayments(t);
    for (let i = 0; i < 5; i++) {
        vote('other-' + i, 'newer');
    }
    near.yieldTo = 'waiting';
    assert.equal(consensus._priorityRound(Date.now()), undefined);
    delete near.yieldTo;
    vote('other-5', 'newer');
    vote('other-6', 'newer');
    addValidator('free');
    near.requestPeerValidation();
    assert.equal(requests[0].transactionID, 'newer');
    assert.equal(consensus._roundStatus(newer).votes, 7);
    assert.equal(consensus._priorityRound(Date.now()), near);
});

test('outgoing progress distinguishes votes, admissions, pending acknowledgments and declines every 30 seconds', async t => {
    const {consensus, reads, requests, log} = setupValidators(t, ['one', 'two', 'three', 'four']);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const validation = consensus.doValidateTransaction();
    await select(reads[0], 'payment');
    const round = consensus._consensusRoundState.payment;
    const progress = () => log.mock.calls
        .filter(call => call.arguments[0] === '[wallet-transaction-consensus-status] consensus progress')
        .map(call => JSON.parse(call.arguments[2]));
    // Traffic just before the deadline must not postpone progress reporting.
    now += 29999;
    requests[0].resolve({type: 'validation_start'});
    await flush();
    requests[1].resolve({type: 'node_not_available', reason: 'capacity'});
    await flush();
    requests[2].resolve({type: 'validation_start'});
    await flush();
    consensus.processTransactionValidationResponse({transaction_id: 'payment', valid: true}, requests[0].ws);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(progress().length, 0);
    now++;
    await consensus.doConsensusTransactionValidationWatchDog();
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(progress().length, 1);
    const [report] = progress();
    assert.equal(report.elapsedMs, 30000);
    assert.equal(report.round, 0);
    assert.equal(report.votes, 1);
    assert.equal(report.required, config.CONSENSUS_ROUND_NODE_COUNT);
    assert.equal(report.accepted, 2);
    assert.equal(report.declineReasons.capacity, 1);
    assert.equal(report.declined, 1);
    assert.equal(report.pending, 2);
    assert.equal(report.validating, 1);
    assert.equal(report.awaitingAck, 1);
    assert.equal(report.activeSlots, 1);
    now += 30000;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(progress()[1].elapsedMs, 60000);

    consensus._nextConsensusRound('payment');
    assert.equal(round.consensus_round_count, 1);
    now += 30000;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(progress().length, 3);
    assert.equal(progress()[2].elapsedMs, 30000);
    assert.equal(progress()[2].round, 1);
    assert.equal(progress()[2].votes, 0);
    consensus.clearState();
    await validation;
});

async function fullWallet(t) {
    const fixture = setupValidators(t, ['one', 'two']);
    const {consensus, reads} = fixture;
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const first = consensus.doValidateTransaction();
    await select(reads[0], 'first');
    const second = consensus.doValidateTransaction();
    await select(reads[1], 'second');
    const round = consensus._consensusRoundState.first;
    // A long-running first round has just requested another validator.
    round.roundStartedAt -= 2 * config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    assertSlots(consensus, 2, 0);
    t.after(async () => {
        consensus.clearState();
        await Promise.all([first, second]);
    });
    return {...fixture, first, round, advance: ms => now += ms};
}

test('a queued payment can take one stalled slot after outstanding validators get their full time', async t => {
    const {consensus, first, round, reads, requests, log, advance, timers} = await fullWallet(t);
    const probe = consensus.doValidateTransaction();
    await consensus.doValidateTransaction();
    assert.equal(reads.length, 3);
    await select(reads[2], 'waiting');
    await probe;
    assert.equal(round.yieldTo, 'waiting');
    assertSlots(consensus, 2, 0);
    advance(1000);
    requests[0].resolve({type: 'validation_start'});
    await flush();
    advance(config.CONSENSUS_VALIDATION_WAIT_TIME_MAX - 1);
    await consensus.doConsensusTransactionValidationWatchDog();
    assertSlots(consensus, 2, 0);
    assert.equal(round.active, true);
    assert.equal(requests.filter(request => request.transactionID === 'first').length, 1);
    advance(1);
    await consensus.doConsensusTransactionValidationWatchDog();
    await first;
    assertSlots(consensus, 1, 0);
    assert.equal(consensus._transactionRetryAttempt.first, 1);
    assert.equal(consensus.getRetryTransactionList().first, Date.now() + 60000);
    assert.equal(consensus._validationWatchDogState.first, undefined);
    assert.equal(round.consensus_round_invalid_count, 0);
    assert.equal(round.consensus_round_double_spend_count, 0);
    const summary = log.mock.calls.find(call => call.arguments[0].endsWith('] consensus timeout'));
    assert.equal(JSON.parse(summary.arguments[2]).reason, 'wallet_backlog');
    assert.equal(JSON.parse(summary.arguments[2]).votes, 0);
    // The existing round completion path wakes the scheduler immediately.
    const next = timers.mock.calls.find(call => call.arguments[1] === 0);
    next.arguments[0]();
    await select(reads[3], 'waiting');
    assertSlots(consensus, 2, 0);
    assert.ok(consensus._consensusRoundState.waiting.active);
    assert.ok(consensus._consensusRoundState.second.active);
});

for (const expiry of ['remote timeout', 'local deadline']) {
    test(`one full window and a ${expiry} can release a zero-vote slot for a general payment`, async t => {
        const {consensus, repository, reads, requests, round, first, advance} = await fullWallet(t);
        const wait = config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
        round.roundStartedAt = Date.now();
        requests[0].resolve({type: 'validation_start'});
        await flush();
        advance(wait - 1);
        await consensus.doValidateTransaction();
        assert.equal(reads.length, 2);
        advance(1);
        if (expiry === 'remote timeout') {
            consensus.processTransactionValidationResponse({
                transaction_id: 'first', cause: 'consensus_timeout', request_id: requests[0].requestID
            }, requests[0].ws);
        }
        else {
            await consensus.doConsensusTransactionValidationWatchDog();
        }

        const fallback = t.mock.method(repository, 'findUnstableTransaction', async () => [transaction('general')]);
        const probe = consensus.doValidateTransaction();
        assert.equal(reads.length, 3);
        reads[2].resolve([]);
        await probe;
        await first;
        assert.equal(fallback.mock.callCount(), 1);
        assert.ok(consensus._stalledTransactions.has('first'));
        assert.equal(consensus.getRetryTransactionList().first, Date.now() + 60000);
        assert.equal(round.consensus_round_count, 0);
        assert.equal(round.consensus_round_validation_count, 0);
        assert.equal(consensus.transactionValidationCount, 0);
        assertSlots(consensus, 1, 0);
    });
}

test('an unanswered admission alone does not shorten the zero-vote window', async t => {
    const {consensus, reads, round, advance} = await fullWallet(t);
    round.roundStartedAt = Date.now();
    advance(config.CONSENSUS_VALIDATION_WAIT_TIME_MAX);
    await consensus.doConsensusTransactionValidationWatchDog();
    await consensus.doValidateTransaction();
    assert.equal(reads.length, 2);
    assert.equal(round.yieldTo, undefined);
    assertSlots(consensus, 2, 0);
});

test('a counted vote during a slot handoff resumes the same round and preserves the vote', async t => {
    const {consensus, reads, round, requests, addValidator} = await fullWallet(t);
    const probe = consensus.doValidateTransaction();
    await select(reads[2], 'waiting');
    await probe;
    addValidator('free');
    round.requestPeerValidation();
    assert.equal(requests.length, 2);
    consensus._stalledTransactions.set('first', Date.now() + config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX);
    const vote = {transaction_id: 'first', valid: false, cause: 'transaction_double_spend'};
    consensus.processTransactionValidationResponse(vote, requests[0].ws);
    assert.equal(round.yieldTo, undefined);
    assert.equal(round.consensus_round_response[0][requests[0].ws.nodeID].response, vote);
    assert.equal(requests[2].ws.nodeID, 'free');
    assert.equal(requests[2].transactionID, 'first');
    assert.equal(consensus.getRejectedTransactionList().has('first'), false);
    assert.equal(consensus._stalledTransactions.has('first'), false);
    assertSlots(consensus, 2, 0);
});

test('the backlog probe requires an eligible payment, respects a new vote and skips later rounds', async t => {
    const {consensus, reads, requests, round, advance} = await fullWallet(t);
    round.roundStartedAt++;
    await consensus.doValidateTransaction();
    assert.equal(reads.length, 2);
    advance(1);
    const probe = consensus.doValidateTransaction();
    reads[2].resolve([]);
    await probe;
    await consensus.doValidateTransaction();
    assert.equal(reads.length, 3);
    assert.equal(round.yieldTo, undefined);
    advance(30000);
    const next = consensus.doValidateTransaction();
    consensus.processTransactionValidationResponse({transaction_id: 'first', valid: true}, requests[0].ws);
    await select(reads[3], 'waiting');
    await next;
    assert.equal(round.yieldTo, undefined);
    assertSlots(consensus, 2, 0);
    consensus._nextConsensusRound('first');
    consensus._nextConsensusRound('second');
    advance(2 * config.CONSENSUS_VALIDATION_WAIT_TIME_MAX);
    await consensus.doValidateTransaction();
    assert.equal(reads.length, 4);
    assertSlots(consensus, 2, 0);
});

async function partialRound(t, count) {
    const fixture = await fullWallet(t);
    const {consensus, round, requests, advance} = fixture;
    round.roundStartedAt = Date.now();
    const vote = {transaction_id: 'first', valid: false, cause: 'transaction_double_spend'};
    for (let i = 0; i < count; i++) {
        consensus.processTransactionValidationResponse(vote, i ? {nodeID: 'voter-' + i} : requests[0].ws);
    }
    // Keep the other slot in a follow-up round throughout the handoff.
    consensus._consensusRoundState.second.consensus_round_node_discard.add(requests[0].ws.nodeID);
    consensus._nextConsensusRound('second');
    await consensus.doConsensusTransactionValidationWatchDog();
    advance(2 * config.CONSENSUS_VALIDATION_WAIT_TIME_MAX - 1);
    assert.equal(consensus._isStalledFirstRound(round, Date.now()), false);
    advance(1);
    return {...fixture, vote};
}

test('a stalled 8/12 round yields to fresh work while the 10/12 round keeps voting', async t => {
    const {consensus, round, reads, requests, advance, addValidator} = await fullWallet(t);
    const near = consensus._consensusRoundState.second;
    const vote = (transaction_id, nodeID) => consensus.processTransactionValidationResponse({
        transaction_id, valid: false, cause: 'transaction_double_spend', transaction_id_fail: 'ancestor'
    }, {nodeID});
    for (let i = 0; i < 10; i++) {
        if (i < 8) {
            vote('first', i ? 'a-' + i : requests[0].ws.nodeID);
        }
        vote('second', i ? 'b-' + i : requests[1].ws.nodeID);
    }
    await consensus.doConsensusTransactionValidationWatchDog();
    const deadline = consensus._validationWatchDogState.first.timestamp;
    addValidator('slow');
    round.requestPeerValidation();
    requests.at(-1).resolve({type: 'validation_start'});
    await flush();
    advance(2 * config.CONSENSUS_VALIDATION_WAIT_TIME_MAX);
    // Admission traffic alone cannot displace either round.
    assert.equal(consensus._isStalledFirstRound(round, Date.now()), false);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.ok(round.validatorExpired);
    near.validatorExpired = true;
    assert.equal(consensus._isStalledFirstRound(near, Date.now()), false);
    const probe = consensus.doValidateTransaction();
    assert.equal(reads.length, 3);
    await select(reads[2], 'independent');
    await probe;
    assert.equal(round.paused, true);
    assert.equal(near.active, true);
    assert.equal(consensus._roundStatus(round).votes, 8);
    assert.equal(consensus._roundStatus(near).votes, 10);
    assert.equal(round.consensus_round_double_spend_count, 0);
    const fresh = consensus.doValidateTransaction();
    await select(reads[3], 'independent');
    assertSlots(consensus, 2, 0);
    consensus._consensusRoundState.independent.resolve();
    await fresh;
    await consensus.doValidateTransaction();
    assert.equal(round.active, true);
    assert.equal(consensus._validationWatchDogState.first.timestamp, deadline);
    vote('first', 'a-1');
    assert.equal(consensus._roundStatus(round).votes, 8);
    for (let i = 8; i < 12; i++) {
        assert.equal(round.consensus_round_count, 0);
        vote('first', 'a-' + i);
    }
    assert.equal(round.consensus_round_double_spend_count, 1);
    assert.equal(round.consensus_round_count, 1);
});

for (const count of [1, 2]) {
    test(`a stalled first round retains ${count} vote(s) across one fresh payment and resumes with its original deadline`, async t => {
        const {consensus, round, reads, requests, vote, addValidator} = await partialRound(t, count);
        const watchdog = consensus._validationWatchDogState.first;
        const probe = consensus.doValidateTransaction();
        await select(reads[2], 'waiting');
        await probe;
        assertSlots(consensus, 1, 0);
        assert.equal(round.paused, true);
        assert.ok(consensus._getPendingTransactionExclusions().includes('first'));
        assert.equal(consensus._transactionRetryAttempt.first, undefined);
        consensus.processTransactionValidationResponse(vote, {nodeID: 'unsolicited'});
        assert.equal(consensus._roundStatus(round).votes, count);
        const waiting = consensus.doValidateTransaction();
        await select(reads[3], 'waiting');
        assertSlots(consensus, 2, 0);
        assert.ok(consensus._consensusRoundState.waiting.active);
        assert.equal(round.active, false);
        consensus._consensusRoundState.waiting.resolve();
        await waiting;
        addValidator('replacement');
        await consensus.doValidateTransaction();
        assertSlots(consensus, 2, 0);
        assert.equal(consensus._consensusRoundState.first, round);
        assert.equal(round.active, true);
        assert.equal(round.paused, undefined);
        assert.equal(consensus._validationWatchDogState.first, watchdog);
        assert.equal(consensus._isStalledFirstRound(round, Date.now()), false);
        assert.equal(consensus._roundStatus(round).votes, count);
        assert.ok(consensus._excludedValidators(round).has(requests[0].ws.nodeID));
        consensus.processTransactionValidationResponse({transaction_id: 'first', valid: true}, requests[0].ws);
        assert.equal(round.consensus_round_response[0][requests[0].ws.nodeID].response, vote);
        for (let i = count; i < config.CONSENSUS_ROUND_NODE_COUNT; i++) {
            assert.equal(round.consensus_round_count, 0);
            consensus.processTransactionValidationResponse(vote, {nodeID: 'new-' + i});
        }
        assert.equal(round.consensus_round_double_spend_count, 1);
        assert.equal(round.consensus_round_count, 1);
        consensus.processTransactionValidationResponse(vote, requests[0].ws);
        assert.equal(consensus._roundStatus(round).votes, 0);
        assert.equal(consensus.transactionValidationCount, 0);
    });
}

test('an admitted validator keeps its full window and a late vote cancels a partial handoff', async t => {
    const {consensus, reads, round, requests, vote, addValidator, advance} = await partialRound(t, 1);
    addValidator('late');
    round.requestPeerValidation();
    const late = requests.at(-1);
    late.resolve({type: 'validation_start'});
    await flush();
    const probe = consensus.doValidateTransaction();
    await select(reads[2], 'waiting');
    await probe;
    assert.equal(round.yieldTo, 'waiting');
    advance(config.CONSENSUS_VALIDATION_WAIT_TIME_MAX - 1);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(round.active, true);
    assert.ok(round.consensus_round_response[0].late.acceptedAt);
    consensus.processTransactionValidationResponse(vote, late.ws);
    assert.equal(round.yieldTo, undefined);
    assert.equal(consensus._roundStatus(round).votes, 2);
    assert.equal(consensus._isStalledFirstRound(round, Date.now()), false);
    assertSlots(consensus, 2, 0);
});

test('a paused round expires on the original watchdog and cannot transfer votes to a retry', async t => {
    const {consensus, first, round, reads, advance} = await partialRound(t, 2);
    const probe = consensus.doValidateTransaction();
    await select(reads[2], 'waiting');
    await probe;
    const paused = consensus._pausedRound();
    const deadline = consensus._validationWatchDogState.first.timestamp + config.CONSENSUS_WATCHDOG_WAIT_TIME_MAX;
    advance(deadline - Date.now());
    assert.equal(consensus._resumeRound(paused), false);
    await consensus.doConsensusTransactionValidationWatchDog();
    await first;
    assert.equal(consensus._consensusRoundState.first, undefined);
    assert.equal(consensus._resumeRound(paused), false);
    assert.equal(round.consensus_round_double_spend_count, 0);
    assert.equal(consensus.getRetryTransactionList().first, Date.now() + 60000);
});

test('a vote received during selection cancels a partial handoff, but duplicate replies do not restart the clock', async t => {
    const {consensus, round, reads, requests, vote} = await partialRound(t, 1);
    const probe = consensus.doValidateTransaction();
    consensus.processTransactionValidationResponse(vote, requests[0].ws);
    assert.ok(consensus._isStalledFirstRound(round, Date.now()));
    consensus.processTransactionValidationResponse(vote, {nodeID: 'second-voter'});
    await select(reads[2], 'waiting');
    await probe;
    assert.equal(round.yieldTo, undefined);
    assert.equal(consensus._roundStatus(round).votes, 2);
    assertSlots(consensus, 2, 0);
});

test('a pending request can expire during a partial handoff without losing votes or reviving a reset round', async t => {
    const {consensus, round, reads, requests, addValidator, advance, timers} = await partialRound(t, 1);
    addValidator('late');
    round.requestPeerValidation();
    requests.at(-1).resolve({type: 'validation_start'});
    await flush();
    const probe = consensus.doValidateTransaction();
    await select(reads[2], 'waiting');
    await probe;
    advance(config.CONSENSUS_VALIDATION_WAIT_TIME_MAX);
    await consensus.doConsensusTransactionValidationWatchDog();
    assertSlots(consensus, 1, 0);
    assert.equal(consensus._roundStatus(round).votes, 1);
    assert.equal(round.paused, true);
    const scheduled = timers.mock.calls.find(call => call.arguments[1] === 0);
    consensus.clearState();
    scheduled.arguments[0]();
    await flush();
    assert.equal(reads.length, 3);
    assertSlots(consensus, 0, 0);
});

for (const issue of ['deferred', 'unreadable']) {
    test(`a ${issue} replacement immediately returns the slot to the paused round`, async t => {
        const {consensus, round, reads} = await partialRound(t, 1);
        const probe = consensus.doValidateTransaction();
        await select(reads[2], 'waiting');
        await probe;
        const refill = consensus.doValidateTransaction();
        if (issue === 'deferred') {
            consensus._setAside('waiting', 60000);
            await select(reads[3], 'waiting');
        }
        else {
            reads[3].reject(new Error('shard busy'));
        }
        await refill;
        assertSlots(consensus, 2, 0);
        assert.equal(round.active, true);
        assert.equal(consensus._roundStatus(round).votes, 1);
        assert.equal(consensus._pausedRound(), undefined);
    });
}

test('a missing replacement immediately resumes a paused round, and three votes prevent another handoff', async t => {
    const {consensus, round, reads, advance, vote} = await partialRound(t, 2);
    const probe = consensus.doValidateTransaction();
    await select(reads[2], 'waiting');
    await probe;
    const refill = consensus.doValidateTransaction();
    reads[3].resolve([]);
    await refill;
    assertSlots(consensus, 2, 0);
    assert.equal(round.active, true);
    consensus.processTransactionValidationResponse(vote, {nodeID: 'third'});
    advance(2 * config.CONSENSUS_VALIDATION_WAIT_TIME_MAX);
    assert.equal(consensus._isStalledFirstRound(round, Date.now()), false);
});

test('two rounds with no eligible validators can yield to a waiting wallet payment once peers are available', async t => {
    const {consensus, reads, requests, addValidator} = setupValidators(t, []);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const first = consensus.doValidateTransaction();
    await select(reads[0], 'first');
    const second = consensus.doValidateTransaction();
    await select(reads[1], 'second');
    now += 2 * config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
    await consensus.doValidateTransaction();
    assert.equal(reads.length, 2, 'no rotation while offline');
    assertSlots(consensus, 2, 0);
    addValidator('ready');
    now += 30000;
    const probe = consensus.doValidateTransaction();
    await select(reads[2], 'waiting');
    await probe;
    await first;
    assert.equal(requests.length, 0);
    assertSlots(consensus, 1, 0);
    assert.equal(consensus._transactionRetryAttempt.first, 1);
    assert.equal(consensus._transactionRetryAttempt.second, undefined);
    consensus.clearState();
    await second;
});
