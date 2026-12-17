import {test} from 'node:test';
import assert from 'node:assert/strict';
import cache from '../core/cache';
import config from '../core/config/config';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';

function setup(version) {
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const messages = [];
    const ws = {
        nodeID             : 'requester',
        nodeConnectionReady: true,
        features           : version ? {version} : undefined,
        send               : payload => messages.push(JSON.parse(payload))
    };
    return {consensus, messages, ws};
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
            for (let i = 0; i < config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX; i++) {
                consensus._transactionValidationState['busy-' + i] = {transaction_id: 'pending-' + i};
            }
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
    const validate = t.mock.method(consensus, '_validateTransactionInConsensusRound', () => {});
    consensus.processTransactionValidationRequest({transaction_id: 'first'}, ws);
    const slot = consensus._transactionValidationState[ws.nodeID];
    assert.equal(slot.transaction_id, 'first');
    assert.equal(messages[0].content.type, 'validation_start');

    consensus.processTransactionValidationRequest({transaction_id: 'second'}, ws);
    assert.deepEqual(messages[1].content, {transaction_id: 'second', type: 'node_not_available', reason: 'busy'});

    const miss = {transaction_id: 'missing', type: 'validation_response', valid: false, cause: 'transaction_not_found'};
    cache.setCacheItem('validation', 'missing', miss);
    t.after(() => cache.removeCacheItem('validation', 'missing'));
    consensus.processTransactionValidationRequest({transaction_id: 'missing'}, ws);
    assert.equal(messages[2].content.type, 'validation_start');
    assert.deepEqual(messages[3].content, miss);
    assert.equal(validate.mock.callCount(), 1);
    assert.equal(consensus._transactionValidationState[ws.nodeID], slot);
});

test('a late result from an expired validation cannot release a replacement slot or send a vote', async t => {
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
        consensus._transactionValidationState[ws.nodeID].timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
        const cleanup = consensus.doConsensusTransactionValidationWatchDog();
        consensus.processTransactionValidationRequest({transaction_id: 'new'}, ws);
        await cleanup;
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(consensus._transactionValidationState[ws.nodeID].transaction_id, 'new');
        assert.deepEqual(messages.map(message => message.content.type), ['validation_start', 'validation_start']);
    }
});
