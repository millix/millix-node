import {test} from 'node:test';
import assert from 'node:assert/strict';
import cache from '../core/cache';
import config from '../core/config/config';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import wallet from '../core/wallet/wallet';
import escrow from '../core/wallet/escrow';
import network from '../net/network';
import peer from '../net/peer';

function setup(version) {
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const messages = [];
    const ws = {
        nodeID             : 'requester',
        connectionID       : 'connection',
        nodeConnectionReady: true,
        features           : version ? {version} : undefined,
        send               : payload => messages.push(JSON.parse(payload))
    };
    return {consensus, messages, ws};
}

// Keep the real wire messages and hold each independent validation open.
function validator(t) {
    const {consensus, ws} = setup(config.NODE_MILLIX_VERSION);
    const sockets = new Map();
    const jobs = [];
    t.mock.method(network, 'getWebSocketByID', id => sockets.get(id));
    t.mock.method(consensus, '_validateTransaction', () => new Promise((resolve, reject) => jobs.push({resolve, reject})));
    const connect = nodeID => {
        const messages = [];
        const socket = {...ws, nodeID, connectionID: 'connection-' + nodeID, send: payload => messages.push(JSON.parse(payload))};
        sockets.set(socket.connectionID, socket);
        const start = request_id => consensus.processTransactionValidationRequest({transaction_id: 'joined', request_id}, socket);
        const results = () => messages.filter(m => m.type === 'transaction_validation_response').map(m => m.content);
        return {socket, start, messages, results};
    };
    t.after(() => consensus.clearState());
    return {consensus, sockets, jobs, connect};
}

for (const [version, reason] of [
    [undefined, 'missing_version'],
    ['broken', 'incompatible_version'],
    ['1.22.0', 'incompatible_version'],
    [config.NODE_MILLIX_VERSION, 'capacity']
]) {
    test(`validator logs and returns ${reason} for requester version ${version}`, t => {
        const {consensus, messages, ws} = setup(version);
        if (reason === 'capacity') {
            t.mock.method(consensus, '_validateTransaction', () => new Promise(() => {}));
            for (let i = 0; i < config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX; i++) {
                consensus.processTransactionValidationRequest({transaction_id: 'pending-' + i}, {
                    ...ws, nodeID: 'busy-' + i, connectionID: 'busy-' + i
                });
            }
            messages.length = 0;
            t.after(() => consensus.clearState());
        }
        const log = t.mock.method(console, 'log', () => {});
        consensus.processTransactionValidationRequest({transaction_id: 'payment'}, ws);

        // A decline is an acknowledgment only. It must never become a vote.
        assert.deepEqual(messages, [{
            type   : 'transaction_validation_response:payment',
            content: {transaction_id: 'payment', type: 'node_not_available', reason}
        }]);
        assert.equal(consensus._transactionValidationState[ws.nodeID], undefined);
        assert.ok(log.mock.calls.some(({arguments: fields}) =>
            fields.includes('payment') && fields.includes(ws.nodeID) && fields.includes(reason)));
    });
}

test('a busy requester keeps its active validation slot and can still get a cached miss', t => {
    const {consensus, messages, ws} = setup('1.22.1');
    const validate = t.mock.method(consensus, '_validateTransaction', () => new Promise(() => {}));
    consensus.processTransactionValidationRequest({transaction_id: 'first'}, ws);
    const slot = consensus._transactionValidationState[ws.nodeID];
    assert.equal(slot.transaction_id, 'first');
    assert.equal(messages[0].content.type, 'validation_start');

    consensus.processTransactionValidationRequest({transaction_id: 'second'}, ws);
    assert.deepEqual(messages[1].content, {transaction_id: 'second', type: 'node_not_available', reason: 'busy'});

    const miss = {transaction_id: 'missing', type: 'validation_response', valid: false, cause: 'transaction_not_found'};
    cache.setCacheItem('validation', 'missing', miss);
    t.after(() => cache.removeCacheItem('validation', 'missing'));
    consensus.processTransactionValidationRequest({transaction_id: 'missing', request_id: 'third'}, ws);
    assert.deepEqual(messages[2].content, {transaction_id: 'missing', type: 'validation_start', request_id: 'third'});
    assert.deepEqual(messages[3].content, miss);
    assert.equal(miss.request_id, undefined);
    assert.equal(validate.mock.callCount(), 1);
    assert.equal(consensus._transactionValidationState[ws.nodeID], slot);
});

test('joined peers time out independently and a retry replaces only its own attempt ID', async t => {
    const {consensus, jobs, connect} = validator(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const first = connect('first');
    const retry = connect('retry');
    const remaining = connect('remaining');
    first.start('one');
    retry.start('two');
    now += 1000;
    retry.start('new');
    remaining.start('three');
    assert.equal(jobs.length, 1);
    for (const [client, attempts] of [[first, ['one']], [retry, ['two', 'new']], [remaining, ['three']]]) {
        assert.deepEqual(client.messages, attempts.map(request_id => ({
            type: 'transaction_validation_response:joined',
            content: {transaction_id: 'joined', type: 'validation_start', request_id}
        })));
    }

    // The retry receives its own acknowledgment without buying extra time.
    now += config.CONSENSUS_VALIDATION_WAIT_TIME_MAX - 1000;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.deepEqual(remaining.results(), []);
    jobs[0].resolve();
    await new Promise(resolve => setImmediate(resolve));
    for (const [client, request_id] of [[first, 'one'], [retry, 'new']]) {
        assert.deepEqual(client.results(), [{
            transaction_id: 'joined', type: 'validation_response', valid: false, cause: 'consensus_timeout', request_id
        }]);
    }
    assert.deepEqual(remaining.results(), [{transaction_id: 'joined', type: 'validation_response', valid: true}]);
    assert.deepEqual(consensus._transactionValidationState, {});
});

for (const [error, expected = error] of [
    [new Error('read failed'), {cause: 'peer_error', transaction_id_fail: 'joined'}],
    [{cause: 'transaction_double_spend', transaction_input_double_spend: {output_transaction_id: 'funding', output_position: 1}}]
]) {
    test('joined peers receive a single untagged ' + expected.cause + ' result each', async t => {
        const {consensus, jobs, connect} = validator(t);
        const clients = [connect('first'), connect('second')];
        clients.forEach((client, i) => client.start('attempt-' + i));
        assert.equal(jobs.length, 1);
        const result = {...expected, transaction_id: 'joined', type: 'validation_response', valid: false};
        jobs[0].reject(error);
        await new Promise(resolve => setImmediate(resolve));
        for (const client of clients) {
            assert.deepEqual(client.results(), [result]);
        }
        assert.equal(cache.getCacheItem('validation', 'joined'), null);
        assert.deepEqual(consensus._transactionValidationState, {});
    });
}

test('a late final response times out only the expired requester before the watchdog runs', async t => {
    const {jobs, connect} = validator(t);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const first = connect('first');
    const later = connect('later');
    first.start('early');
    now += 1000;
    later.start('late');
    now += config.CONSENSUS_VALIDATION_WAIT_TIME_MAX - 1000;
    jobs[0].reject({cause: 'transaction_invalid'});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(first.results(), [{
        transaction_id: 'joined', type: 'validation_response', valid: false, cause: 'consensus_timeout', request_id: 'early'
    }]);
    assert.deepEqual(later.results(), [{
        transaction_id: 'joined', type: 'validation_response', valid: false, cause: 'transaction_invalid'
    }]);
});

test('a shared miss skips disconnected or reassigned sockets and triggers recovery and caching once', async t => {
    const {consensus, jobs, sockets, connect} = validator(t);
    const full = config.MODE_NODE_SYNC_FULL;
    config.MODE_NODE_SYNC_FULL = true;
    t.after(() => {
        config.MODE_NODE_SYNC_FULL = full;
        cache.removeCacheItem('validation', 'joined');
    });
    const sync = t.mock.method(peer, 'transactionSyncByWebSocket', async () => {});
    const fetch = t.mock.method(wallet, 'requestTransactionFromNetwork', async () => {});
    const store = t.mock.method(cache, 'setCacheItem');
    const [offline, reassigned, live, other] = ['offline', 'reassigned', 'live', 'other'].map(connect);
    [offline, reassigned, live, other].forEach((client, i) => client.start('attempt-' + i));
    sockets.delete(offline.socket.connectionID);
    reassigned.socket.nodeID = 'replacement';
    const miss = {cause: 'transaction_not_found', transaction_id_fail: 'ancestor'};
    jobs[0].reject(miss);
    await new Promise(resolve => setImmediate(resolve));
    const cached = connect('cached');
    cached.start('later');
    assert.equal(jobs.length, 1);
    assert.deepEqual(offline.results(), []);
    assert.deepEqual(reassigned.results(), []);
    for (const client of [live, other, cached]) {
        assert.deepEqual(client.results(), [{...miss, transaction_id: 'joined', type: 'validation_response', valid: false}]);
    }
    assert.equal(sync.mock.callCount(), 1);
    assert.equal(sync.mock.calls[0].arguments[0], 'ancestor');
    assert.ok([live.socket, other.socket].includes(sync.mock.calls[0].arguments[1]));
    assert.equal(fetch.mock.callCount(), 1);
    assert.equal(fetch.mock.calls[0].arguments[0], 'ancestor');
    assert.equal(store.mock.callCount(), 1);
    assert.deepEqual(consensus._transactionValidationState, {});
});

test('disconnecting a requester releases only its own connection and the last departure retires the job', async t => {
    const {consensus, jobs, connect} = validator(t);
    const first = connect('first');
    const other = connect('other');
    first.start('one');
    other.start('two');
    consensus.removeValidationRequester(first.socket);
    assert.equal(consensus._transactionValidationState.first, undefined);
    assert.equal(consensus._validationJobs.size, 1);
    consensus.removeValidationRequester(other.socket);
    assert.equal(consensus._validationJobs.size, 0);

    const replacement = connect('replacement');
    replacement.socket.nodeID = first.socket.nodeID;
    replacement.start('new');
    consensus.removeValidationRequester(first.socket);
    assert.equal(jobs.length, 2);
    jobs[0].reject({cause: 'transaction_not_found', transaction_id_fail: 'old'});
    jobs[1].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(first.results(), []);
    assert.deepEqual(other.results(), []);
    assert.deepEqual(replacement.results(), [{transaction_id: 'joined', type: 'validation_response', valid: true}]);
    assert.equal(cache.getCacheItem('validation', 'joined'), null);
});

test('a late completion after reset cannot answer or release the replacement job for the same payment', async t => {
    const {consensus, jobs, connect} = validator(t);
    const first = connect('first');
    const other = connect('other');
    first.start('old');
    other.start('old-other');
    consensus.clearState();
    first.start('new');
    jobs[0].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(first.results(), []);
    assert.deepEqual(other.results(), []);
    other.start('new-other');
    assert.equal(jobs.length, 2);
    jobs[1].resolve();
    await new Promise(resolve => setImmediate(resolve));
    for (const client of [first, other]) {
        assert.deepEqual(client.results(), [{transaction_id: 'joined', type: 'validation_response', valid: true}]);
    }
    assert.deepEqual(consensus._transactionValidationState, {});
});

test('only one of two disputes can outlive its requesters, even with late joins and retries', async t => {
    const {consensus, jobs, connect} = validator(t);
    const log = t.mock.method(console, 'log', () => {});
    const first = connect('first');
    const second = connect('second');
    const joining = connect('joining');
    const waiting = connect('waiting');
    const start = (client, id) => consensus.processTransactionValidationRequest({
        transaction_id: id, request_id: id, notify_available: true
    }, client.socket);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    start(first, 'long');
    start(second, 'other');
    const long = consensus._validationJobs.get('long');
    const other = consensus._validationJobs.get('other');
    consensus._retainDisputedJob(long);
    consensus._retainDisputedJob(other);
    now += 1000;
    start(joining, 'other');
    now += config.CONSENSUS_VALIDATION_WAIT_TIME_MAX - 1000;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(first.results()[0].cause, 'consensus_timeout');
    assert.equal(second.results()[0].cause, 'consensus_timeout');
    assert.deepEqual(joining.results(), []);
    start(first, 'long');
    assert.equal(first.messages.at(-1).content.type, 'validation_start');
    assert.equal(jobs.length, 2);
    start(waiting, 'other');
    assert.equal(waiting.messages.at(-1).content.reason, 'capacity');
    now += 1000;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(joining.results()[0].cause, 'consensus_timeout');
    assert.equal(consensus._validationJobs.has('other'), false);
    assert.equal(waiting.messages.at(-1).type, 'transaction_validation_available');
    const timeouts = log.mock.calls.filter(call => call.arguments[0].endsWith('] validator timeout'));
    assert.equal(JSON.parse(timeouts.at(-1).arguments.at(-1)).releasedForCapacity, true);

    start(waiting, 'fresh');
    jobs[2].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(waiting.results()[0].valid);
    assert.equal(consensus._validationJobs.get('long'), long);
    start(waiting, 'other');
    const replacement = consensus._validationJobs.get('other');
    jobs[1].reject({cause: 'transaction_double_spend'});
    await new Promise(resolve => setImmediate(resolve));
    assert.notEqual(replacement, other);
    assert.equal(consensus._validationJobs.get('other'), replacement);
    assert.equal(joining.results().length, 1);
    assert.equal(consensus._validationResults.get('other'), undefined);
    jobs[3].resolve();
    jobs[0].resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(first.results().at(-1).valid);
    assert.ok(waiting.results().at(-1).valid);
    assert.equal(consensus._validationJobs.size, 0);
    assert.equal(waiting.messages.filter(message => message.type === 'transaction_validation_available').length, 1);
});

for (const limit of [1, 2, 4]) {
    test(`disconnects leave a foreground slot with ${limit} configured workers`, async t => {
        const previous = config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX;
        config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX = limit;
        t.after(() => config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX = previous);
        const {consensus, connect, jobs} = validator(t);
        const clients = Array.from({length: limit}, (_, i) => connect('peer-' + i));
        for (const {socket} of clients) {
            consensus.processTransactionValidationRequest({transaction_id: socket.nodeID}, socket);
            consensus._retainDisputedJob(consensus._validationJobs.get(socket.nodeID));
        }
        for (const {socket} of clients) {
            consensus.removeValidationRequester(socket);
        }
        assert.deepEqual(consensus.getBacklogStats().validator, {
            active: limit - 1, background: limit - 1, limit, waiting: 0
        });
        const fresh = connect('fresh');
        fresh.start('request');
        jobs[limit].resolve();
        await new Promise(resolve => setImmediate(resolve));
        assert.ok(fresh.results()[0].valid);
        assert.ok(clients.every(client => client.results().length === 0));
    });
}

test('a validation deadline check immediately sends a non-voting result and releases the slot', async t => {
    const {consensus, messages, ws} = setup(config.NODE_MILLIX_VERSION);
    const log = t.mock.method(console, 'log', () => {});
    t.mock.method(network, 'getWebSocketByID', id => id === ws.connectionID ? ws : null);
    t.mock.method(consensus, '_validateTransaction', async (id, nodeID) => {
        consensus._transactionValidationState[nodeID].timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
        consensus._checkValidationTime({nodeID}, 1);
    });
    const request = {transaction_id: 'payment', request_id: 'first-attempt'};
    consensus.processTransactionValidationRequest(request, ws);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(consensus._transactionValidationState[ws.nodeID], undefined);
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.deepEqual(messages, [{
        type   : 'transaction_validation_response:payment',
        content: {...request, type: 'validation_start'}
    }, {
        type   : 'transaction_validation_response',
        content: {...request, type: 'validation_response', valid: false, cause: 'consensus_timeout'}
    }]);
    assert.ok(log.mock.calls.some(({arguments: fields}) =>
        fields[0].startsWith('[wallet-transaction-consensus-status]') && fields.includes('payment') && fields.includes(ws.nodeID)));
    assert.equal(cache.getCacheItem('validation', 'payment'), null);
});

test('malformed or oversized attempt IDs are omitted from acknowledgments and timeouts', async t => {
    const {consensus, messages, ws} = setup(config.NODE_MILLIX_VERSION);
    t.mock.method(network, 'getWebSocketByID', () => ws);
    t.mock.method(consensus, '_validateTransaction', async () => {
        throw {cause: 'consensus_timeout'};
    });
    for (const request_id of ['', 'x'.repeat(65), {untrusted: 'value'}]) {
        consensus.processTransactionValidationRequest({transaction_id: 'payment', request_id}, ws);
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(messages.length, 6);
    assert.ok(messages.every(message => !('request_id' in message.content)));
});

test('validation finishing at its deadline returns a timeout even before the next watchdog tick', async t => {
    const {consensus, messages, ws} = setup(config.NODE_MILLIX_VERSION);
    t.mock.method(network, 'getWebSocketByID', () => ws);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.method(consensus, '_validateTransaction', async id => {
        now += config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
        if (id === 'invalid') {
            throw {cause: 'transaction_invalid'};
        }
    });
    for (const id of ['payment', 'invalid']) {
        messages.length = 0;
        consensus.processTransactionValidationRequest({transaction_id: id}, ws);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(messages.length, 2);
        assert.equal(messages[1].content.cause, 'consensus_timeout');
        assert.equal(messages[1].content.valid, false);
    }
    assert.equal(consensus._transactionValidationState[ws.nodeID], undefined);
});

test('the watchdog sends one timeout before a late result and preserves the replacement slot', async t => {
    const {consensus, messages, ws} = setup(config.NODE_MILLIX_VERSION);
    t.mock.method(network, 'getWebSocketByID', () => ws);
    const validate = t.mock.method(consensus, '_validateTransaction', () => new Promise(() => {}));
    for (const fail of [false, true]) {
        consensus.clearState();
        messages.length = 0;
        validate.mock.mockImplementationOnce(async () => {
            if (fail) {
                throw {cause: 'transaction_invalid'};
            }
        });
        consensus.processTransactionValidationRequest({transaction_id: 'old'}, ws);
        const context = consensus._createValidationContext(ws.nodeID);
        consensus._transactionValidationState[ws.nodeID].timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
        const cleanup = consensus.doConsensusTransactionValidationWatchDog();
        consensus.processTransactionValidationRequest({transaction_id: 'new'}, ws);
        await cleanup;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(consensus._transactionValidationState[ws.nodeID].transaction_id, 'new');
        assert.throws(() => consensus._checkValidationTime(context, 1), {cause: 'consensus_timeout'});
        assert.deepEqual(messages.map(message => message.content.type), ['validation_start', 'validation_response', 'validation_start']);
        assert.deepEqual(messages[1], {
            type   : 'transaction_validation_response',
            content: {transaction_id: 'old', type: 'validation_response', valid: false, cause: 'consensus_timeout'}
        });
    }
});

test('a validator cannot send a stale timeout after clearState or a disconnected request', async t => {
    const {consensus, messages, ws} = setup(config.NODE_MILLIX_VERSION);
    const socket = t.mock.method(network, 'getWebSocketByID', () => ws);
    t.mock.method(consensus, '_validateTransaction', async () => {
        throw {cause: 'consensus_timeout'};
    });
    consensus.processTransactionValidationRequest({transaction_id: 'cleared'}, ws);
    consensus.clearState();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(socket.mock.callCount(), 0);

    socket.mock.mockImplementation(() => null);
    consensus.processTransactionValidationRequest({transaction_id: 'disconnected'}, ws);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(consensus._transactionValidationState[ws.nodeID], undefined);
    assert.deepEqual(messages.map(message => message.content.type), ['validation_start', 'validation_start']);
});

test('a saturated validator admits peers joining a live payment and wakes one waiter per completed payment', async t => {
    const {consensus, ws, messages} = setup(config.NODE_MILLIX_VERSION);
    const recipients = new Map();
    t.mock.method(network, 'getWebSocketByID', id => recipients.get(id));
    const completed = [];
    t.mock.method(consensus, '_validateTransaction', () => new Promise(resolve => completed.push(resolve)));
    for (let i = 0; i < config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX; i++) {
        const current = {...ws, nodeID: 'active-' + i, connectionID: 'active-' + i};
        recipients.set(current.connectionID, current);
        consensus.processTransactionValidationRequest({transaction_id: current.nodeID}, current);
    }
    for (const id of ['joined-a', 'joined-b']) {
        const recipient = {...ws, nodeID: id, connectionID: id};
        recipients.set(id, recipient);
        consensus.processTransactionValidationRequest({transaction_id: 'active-0', request_id: id}, recipient);
        assert.deepEqual(messages.at(-1).content, {transaction_id: 'active-0', request_id: id, type: 'validation_start'});
    }
    assert.equal(completed.length, config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX);
    const waiting = id => {
        const recipient = {...ws, nodeID: id, connectionID: id};
        recipients.set(id, recipient);
        return (attempt, optIn = true) => consensus.processTransactionValidationRequest({
            transaction_id: 'waiting', request_id: attempt, notify_available: optIn
        }, recipient);
    };
    waiting('legacy')('legacy', false);
    waiting('malformed')('x'.repeat(65));
    waiting('disconnected')('offline');
    recipients.delete('disconnected');
    const first = waiting('first');
    first('superseded');
    first('first-attempt');
    waiting('second')('second-attempt');
    assert.equal(consensus._capacityWaiters.size, 3);
    assert.equal(messages.at(-1).content.notify_available, true);
    assert.equal(messages.at(-1).content.reason, 'capacity');
    const notices = () => messages.filter(message => message.type === 'transaction_validation_available');
    assert.equal(notices().length, 0);
    completed[0]();
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(messages.filter(message => message.type === 'transaction_validation_response' && message.content.valid).length, 3);
    assert.deepEqual(notices(), [{type: 'transaction_validation_available', content: {request_id: 'first-attempt'}}]);
    assert.equal(consensus._transactionValidationState.first, undefined);
    assert.equal(completed.length, config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX);
    const old = consensus._transactionValidationState['active-1'];
    consensus._timeoutValidation('active-1', old);
    assert.equal(notices().length, 2);
    assert.equal(notices()[1].content.request_id, 'second-attempt');
    assert.equal(consensus._capacityWaiters.size, 0);
    first('new-attempt');
    assert.equal(messages.at(-1).content.type, 'validation_start');
    assert.equal(completed.length, config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX + 1);
    consensus.clearState();
});

test('capacity notifications have bounded storage and expire without waking disconnected peers', async t => {
    const {consensus, ws} = setup(config.NODE_MILLIX_VERSION);
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    const limit = config.NODE_CONNECTION_INBOUND_MAX + config.NODE_CONNECTION_OUTBOUND_MAX;
    for (let i = 0; i < limit; i++) {
        assert.ok(consensus._watchCapacity({...ws, nodeID: 'waiting-' + i}, 'current'));
    }
    assert.equal(consensus._watchCapacity(ws, 'extra'), false);
    now += 60000;
    await consensus.doConsensusTransactionValidationWatchDog();
    assert.equal(consensus._capacityWaiters.size, 0);
    assert.ok(consensus._watchCapacity(ws, 'fresh'));
    consensus.clearState();
    assert.equal(consensus._capacityWaiters.size, 0);
});

function requester(t) {
    const {consensus, ws} = setup(config.NODE_MILLIX_VERSION);
    const registry = network._nodeRegistry;
    const whitelist = config.CONSENSUS_WHITELIST;
    t.after(() => {
        consensus.clearState();
        network._nodeRegistry = registry;
        config.CONSENSUS_WHITELIST = whitelist;
    });
    const other = {...ws, nodeID: 'other', connectionID: 'other'};
    network._nodeRegistry = {[ws.nodeID]: [ws]};
    const round = consensus._consensusRoundState.payment = {
        active: true, requestPeerValidation: t.mock.fn(), consensus_round_count: 0,
        consensus_round_response: [{}], consensus_round_node_discard: new Set()
    };
    const stats = consensus._getRoundStats(round);
    let ms = Date.now();
    t.mock.method(Date, 'now', () => ms);
    const timers = t.mock.method(global, 'setTimeout', () => {});
    const watch = () => consensus._backOffValidator(ws.nodeID, 'capacity', {
        transactionID: 'payment', stats, requestID: 'attempt', connectionID: ws.connectionID, earliestRetryAt: ms + 1000
    });
    const wake = () => consensus.processTransactionValidationAvailable({request_id: 'attempt'}, ws);
    return {consensus, ws, other, round, stats, timers, watch, wake, advance: delta => ms += delta};
}

test('a vacancy takes priority over untried peers for exactly one request, still requiring admission and a vote', async t => {
    const {consensus, ws, other, round, stats, advance} = requester(t);
    const transaction = {transaction_id: 'payment', transaction_input_list: [], transaction_output_list: []};
    t.mock.method(consensus, '_loadVerifiedTransaction', async () => ({transaction}));
    t.mock.method(consensus, '_verifyTransactionPayload', async () => {});
    const requests = [];
    t.mock.method(peer, 'transactionValidationRequest', (data, socket) => new Promise(resolve => requests.push({data, socket, resolve})));
    const done = consensus._startConsensusRound('payment');
    await new Promise(resolve => setImmediate(resolve));
    const request_id = requests[0].data.request_id;
    requests[0].resolve({request_id, type: 'node_not_available', reason: 'capacity', notify_available: true});
    await new Promise(resolve => setImmediate(resolve));
    network._nodeRegistry.other = [other];
    advance(1000);
    consensus.processTransactionValidationAvailable({request_id}, ws);
    consensus.processTransactionValidationAvailable({request_id}, ws);
    assert.deepEqual(requests.map(request => request.socket), [ws, ws]);
    assert.notEqual(requests[1].data.request_id, request_id);
    assert.equal(stats.capacityNotifications, 1);
    assert.equal(stats.capacityHintRequests, 1);
    assert.equal(stats.accepted, 0);
    assert.equal(consensus._roundStatus(round).votes, 0);
    requests[1].resolve({type: 'validation_start'});
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(stats.capacityHintAccepted, 1);
    assert.equal(stats.accepted, 1);
    assert.equal(consensus._roundStatus(round).votes, 0);
    assert.equal(requests[2].socket, other);
    consensus.clearState();
    await done;
});

test('a fresh capacity hint preserves the sender, version, escrow, whitelist and per-round exclusions', t => {
    const {consensus, ws, other, watch, wake, advance} = requester(t);
    watch();
    advance(2000);
    wake();
    network._nodeRegistry.other = [other];
    const select = excluded => consensus._selectNodesForConsensusRound(1, excluded, {});
    assert.deepEqual(select(), [ws]);
    assert.deepEqual(select(new Set([ws.nodeID])), [other]);
    network._nodeRegistry[ws.nodeID] = [{...ws, connectionID: 'replacement'}];
    assert.deepEqual(select(), [other]);
    network._nodeRegistry[ws.nodeID] = [ws];
    config.CONSENSUS_WHITELIST = [other.nodeID];
    assert.deepEqual(select(), [other]);
    config.CONSENSUS_WHITELIST = [];
    ws.features = {version: '1.22.0'};
    assert.deepEqual(select(), [other]);
    ws.features = other.features;
    t.mock.method(escrow, 'isNodeVersionAccepted', candidate => candidate !== ws);
    assert.deepEqual(select(), [other]);
});

test('an immediate vacancy waits for the retry floor and cannot wake a replacement round', t => {
    const {consensus, round, timers, watch, wake, advance} = requester(t);
    watch();
    wake();
    wake();
    assert.equal(timers.mock.callCount(), 1);
    const [retry, wait] = timers.mock.calls[0].arguments;
    assert.equal(wait, 1000);
    assert.deepEqual(consensus._selectNodesForConsensusRound(1), []);
    advance(wait);
    assert.equal(consensus._selectNodesForConsensusRound(1).length, 1);
    round.roundStats = undefined;
    retry();
    assert.equal(round.requestPeerValidation.mock.callCount(), 0);
    assert.deepEqual(consensus._selectNodesForConsensusRound(1), []);
});

test('unused or lost vacancy notices leave a five-second capacity retry', t => {
    const {consensus, ws, other, watch, wake, advance} = requester(t);
    const wait = watch();
    assert.equal(wait, 5000);
    advance(1000);
    wake();
    assert.deepEqual(consensus._selectNodesForConsensusRound(1), [ws]);
    advance(4000);
    wake();
    // At five seconds the offer has expired. The peer is again selectable
    // as a fallback, behind a peer that has not declined.
    network._nodeRegistry.other = [other];
    assert.deepEqual(consensus._selectNodesForConsensusRound(2), [other, ws]);
    const next = watch();
    assert.equal(next, 5000);
    advance(next - 1);
    assert.deepEqual(consensus._selectNodesForConsensusRound(2), [other]);
    advance(1);
    assert.deepEqual(consensus._selectNodesForConsensusRound(2), [other, ws]);
});
