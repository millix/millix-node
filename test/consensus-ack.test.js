import {test} from 'node:test';
import assert from 'node:assert/strict';
import eventBus from '../core/event-bus';
import peer from '../net/peer';

const payment = {transaction_id: 'payment'};
const event = 'transaction_validation_response:payment';

function socket(id) {
    return {
        nodeID             : 'peer-' + id,
        connectionID       : 'connection-' + id,
        nodeConnectionReady: true,
        send() {},
        close() {}
    };
}

function trackTimers(t) {
    const pending = new Set();
    t.mock.method(global, 'setTimeout', callback => {
        pending.add(callback);
        return callback;
    });
    t.mock.method(global, 'clearTimeout', callback => pending.delete(callback));
    return pending;
}

test('concurrent validation requests receive only their own acknowledgments', async t => {
    const timers = trackTimers(t);
    const observer = t.mock.fn();
    eventBus.on(event, observer);
    t.after(() => eventBus.removeListener(event, observer));

    const sockets = Array.from({length: 24}, (_, i) => socket(i));
    const requests = sockets.map(ws => peer.transactionValidationRequest(payment, ws));
    assert.equal(eventBus.listenerCount(event), 2);
    assert.equal(timers.size, sockets.length);

    const decline = {...payment, type: 'node_not_available', reason: 'capacity'};
    eventBus.emit(event, decline, {...sockets[0], connectionID: 'previous'});
    eventBus.emit(event, decline, {...sockets[0], nodeID: 'other'});
    assert.equal(timers.size, sockets.length);

    const replies = sockets.map((_, i) => i % 2 ? decline : {...payment, type: 'validation_start'});
    for (let i = sockets.length - 1; i >= 0; i--) {
        eventBus.emit(event, replies[i], sockets[i]);
    }
    assert.equal(timers.size, 0);
    assert.deepEqual(await Promise.all(requests), replies);
    assert.deepEqual(eventBus.listeners(event), [observer]);
});

test('a validation timeout leaves other pending acknowledgments intact', async t => {
    const timers = trackTimers(t);
    const first = socket(1);
    const second = socket(2);
    const expired = peer.transactionValidationRequest(payment, first);
    const pending = peer.transactionValidationRequest(payment, second);
    const [expire] = timers;
    expire();
    await assert.rejects(expired, error => error === 'node_timeout');
    eventBus.emit(event, {...payment, type: 'node_not_available'}, first);
    assert.equal(timers.size, 1);
    const accepted = {...payment, type: 'validation_start'};
    eventBus.emit(event, accepted, second);
    assert.equal(await pending, accepted);
    assert.equal(timers.size, 0);
    assert.equal(eventBus.listenerCount(event), 0);
});

test('a stale request cannot consume the acknowledgment for a retry on the same connection', async t => {
    const timers = trackTimers(t);
    const ws = socket(1);
    const previous = peer.transactionValidationRequest({...payment, request_id: 'first'}, ws);
    const retry = peer.transactionValidationRequest({...payment, request_id: 'second'}, ws);
    await assert.rejects(previous, error => error === 'node_request_superseded');
    eventBus.emit(event, {...payment, request_id: 'first', type: 'validation_start'}, ws);
    assert.equal(timers.size, 1);
    const reply = {...payment, request_id: 'second', type: 'node_not_available', reason: 'busy'};
    eventBus.emit(event, reply, ws);
    assert.equal(timers.size, 0);
    assert.equal(await retry, reply);
    assert.equal(eventBus.listenerCount(event), 0);
});

test('failed validation sends clean up their timers and listeners', async t => {
    const timers = trackTimers(t);
    const ws = socket(1);
    ws.nodeConnectionReady = false;
    await assert.rejects(peer.transactionValidationRequest(payment, ws), error => error === 'node_connection_not_ready');
    ws.nodeConnectionReady = true;
    ws.close = t.mock.fn();
    for (const send of [
        () => { throw new Error('closed'); },
        (data, done) => queueMicrotask(() => done(new Error('closed')))
    ]) {
        ws.send = send;
        await assert.rejects(peer.transactionValidationRequest(payment, ws), error => error === 'node_connection_closed');
        assert.equal(timers.size, 0);
        assert.equal(eventBus.listenerCount(event), 0);
    }
    assert.equal(ws.close.mock.callCount(), 2);
});
