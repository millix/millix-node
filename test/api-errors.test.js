import {afterEach, beforeEach, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import database from '../database/database';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import cache from '../core/cache';
import server from '../api/server';
import Endpoint from '../api/endpoint';
import Node from '../database/repositories/node';
import {describeError} from '../api/api-error';
import statSummary from '../api/rKclyiLtHx0dx55M/index';
import session from '../api/OBexeX0f0MsnL1S3/index';
import {stubRepositories} from './helper';

// an api that fails answers what failed and why, never
// "unexpected generic api error: (undefined)"

const NODE_ID   = '1NodeIdAAAAAAAAAAAAAAAAAAAAAAAAAA';
const KEY       = '1WalletKeyAAAAAAAAAAAAAAAAAAAAAAAA';
const PRIVATE   = {require_identity: true, private: true};
const BUSY      = () => new Error('SQLITE_BUSY: database is locked');

/**
 * a response that collects every answer
 */
function response() {
    const res = {
        answers    : [],
        statusCode : 200,
        headersSent: false,
        status(code) {
            res.statusCode = code;
            return res;
        },
        send(body) {
            res.answers.push(body);
            res.headersSent = true;
            res.done(body);
            return res;
        }
    };
    res.answered = new Promise(resolve => res.done = resolve);
    return res;
}

class Probe extends Endpoint {
    constructor(handler) {
        super('probeApiId');
        this.handler = handler;
    }
}

function request(endpoint, permission = PRIVATE) {
    const res = response();
    endpoint.onRequest(null, permission, {
        params: {
            nodeID       : NODE_ID,
            nodeSignature: 'signature'
        }
    }, res);
    return res;
}

describe('describeError', () => {
    test('a missing reason is said so', () => {
        assert.equal(describeError(undefined), 'no reason given');
        assert.equal(describeError(null), 'no reason given');
        assert.equal(describeError(''), 'no reason given');
    });

    test('an error gives its message, with its name when it says more than Error', () => {
        assert.equal(describeError(BUSY()), 'SQLITE_BUSY: database is locked');
        assert.equal(describeError(new TypeError('x is not a function')), 'TypeError: x is not a function');
        assert.equal(describeError(new Error()), 'Error');
    });

    test('the database pool\'s own errors and strings are read too', () => {
        assert.equal(describeError({error: 'database_closed', message: 'database closed'}), 'database closed');
        assert.equal(describeError('[address] attribute not found'), '[address] attribute not found');
        assert.equal(describeError({error: 'invalid_execution_type'}), '{"error":"invalid_execution_type"}');
    });
});

describe('the node identity check', () => {
    let restore, verify, nodeID;
    beforeEach(() => {
        verify             = walletUtils.verify;
        nodeID             = server.nodeID;
        walletUtils.verify = () => true;
        server.nodeID      = NODE_ID;
    });
    afterEach(() => {
        restore && restore();
        walletUtils.verify = verify;
        server.nodeID      = nodeID;
    });

    test('a database error is answered with its reason', async() => {
        restore   = stubRepositories({node: {getNodeAttribute: () => Promise.reject(BUSY())}});
        const res = request(new Probe(() => assert.fail('the handler must not run')));
        assert.deepEqual(await res.answered, {
            api_status : 'fail',
            api_message: 'could not check the node identity: SQLITE_BUSY: database is locked'
        });
    });

    test('a stalled identity lookup fails the stat request once, even if the key arrives later', async t => {
        t.mock.timers.enable({apis: ['setTimeout']});
        let finish;
        restore = stubRepositories({node: {getNodeAttribute: () => new Promise(resolve => finish = resolve)}});
        const handler = t.mock.method(statSummary, 'handler', () => {});
        const res = request(statSummary);
        t.mock.timers.tick(5000);
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual(res.answers, [{
            api_status : 'fail',
            api_message: 'could not check the node identity: node public key lookup timed out'
        }]);
        finish('public-key');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(handler.mock.callCount(), 0);
        assert.equal(res.answers.length, 1);
    });

    test('a rejection without a reason never says undefined', async() => {
        restore    = stubRepositories({node: {getNodeAttribute: () => Promise.reject()}});
        const body = await request(new Probe(() => assert.fail('the handler must not run'))).answered;
        assert.equal(body.api_message, 'could not check the node identity: no reason given');
    });

    test('a handler that throws is answered once, naming the api and the error', async() => {
        restore   = stubRepositories({node: {getNodeAttribute: () => Promise.resolve('public-key')}});
        const res = request(new Probe(() => {
            throw new TypeError('wallet.thing is not a function');
        }));
        assert.equal((await res.answered).api_message, 'api probeApiId failed: TypeError: wallet.thing is not a function');
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(res.answers.length, 1);
    });

    test('a handler that throws without identity checks is answered too', async() => {
        const res = request(new Probe(() => {
            throw new Error('boom');
        }), {require_identity: false});
        assert.equal((await res.answered).api_message, 'api probeApiId failed: boom');
    });

    test('a handler that answers is left alone', async() => {
        restore   = stubRepositories({node: {getNodeAttribute: () => Promise.resolve('public-key')}});
        const res = request(new Probe((app, req, res) => res.send({api_status: 'success'})));
        assert.deepEqual(await res.answered, {api_status: 'success'});
    });
});

describe('the node repository', () => {
    test('a node attribute that cannot be read rejects with the database error', async() => {
        const error      = BUSY();
        const repository = new Node({get: (sql, parameters, callback) => callback(error)});
        await assert.rejects(repository.getNodeAttribute(NODE_ID, 'node_public_key'), reason => reason === error);
        await assert.rejects(repository.getNodeAttributeByAttributeID(NODE_ID, 'attribute-id'), reason => reason === error);
    });
});

describe('get_session', () => {
    let restore, walletState;
    beforeEach(() => {
        walletState                   = {
            initialized         : wallet.initialized,
            getActiveWallets    : wallet.getActiveWallets,
            getDefaultActive    : wallet.getDefaultActiveWallet,
            defaultKeyIdentifier: wallet.defaultKeyIdentifier
        };
        wallet.initialized            = true;
        wallet.getActiveWallets       = () => ({'wallet-1': true});
        wallet.getDefaultActiveWallet = () => 'wallet-1';
        wallet.defaultKeyIdentifier   = KEY;
        restore                       = stubRepositories();
    });
    afterEach(() => {
        restore();
        wallet.initialized            = walletState.initialized;
        wallet.getActiveWallets       = walletState.getActiveWallets;
        wallet.getDefaultActiveWallet = walletState.getDefaultActive;
        wallet.defaultKeyIdentifier   = walletState.defaultKeyIdentifier;
    });

    test('a public key that cannot be read is answered instead of left hanging', async() => {
        database.getRepository('address').getAddressBaseAttribute = () => Promise.reject(BUSY());
        const res                                                 = response();
        session.handler(null, null, res);
        assert.deepEqual(await res.answered, {
            api_status : 'fail',
            api_message: 'could not read the wallet public key: SQLITE_BUSY: database is locked'
        });
    });
});

describe('get_stat_summary', () => {
    const state                 = {};
    const transactionRepository = {
        countTransactionOutputs                                : () => Promise.resolve(2),
        getWalletBalance                                       : () => Promise.resolve(5),
        getReceivedTransactionOutputCountByAddressKeyIdentifier: () => Promise.resolve(3),
        countWalletUnstableTransactions                        : () => Promise.resolve(1),
        countAllUnstableTransactions                           : () => Promise.resolve(7),
        countAllTransactions                                   : () => state.countAll()
    };
    const ask                   = () => {
        const res = response();
        statSummary.handler(null, null, res);
        return res.answered;
    };

    let restore, walletState;
    beforeEach(() => {
        restore                       = stubRepositories({transaction: transactionRepository});
        walletState                   = {
            applyShards         : database.applyShards,
            getDefaultActive    : wallet.getDefaultActiveWallet,
            defaultKeyIdentifier: wallet.defaultKeyIdentifier
        };
        database.applyShards          = func => Promise.all([func('stand-in-shard')]);
        wallet.getDefaultActiveWallet = () => 'wallet-1';
        wallet.defaultKeyIdentifier   = KEY;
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
        cache.stop();
    });

    test('a count that fails is answered with the step and the reason, and the next request retries', async() => {
        state.countAll = () => Promise.reject(BUSY());
        assert.deepEqual(await ask(), {
            api_status : 'fail',
            api_message: 'stat summary failed while counting all transactions: SQLITE_BUSY: database is locked'
        });

        state.countAll = () => Promise.resolve(9000000);
        const next     = await ask();
        assert.equal(next.transaction.transaction_count, 9000000);
    });

    test('a count that fails after the deadline can be retried without a second response', async t => {
        t.mock.timers.enable({apis: ['setTimeout']});
        let fail;
        state.countAll = () => new Promise((resolve, reject) => fail = reject);
        const res = response();
        statSummary.handler(null, null, res);
        await new Promise(resolve => setImmediate(resolve));
        t.mock.timers.tick(250);
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(res.answers[0].transaction.transaction_count, null);
        fail(BUSY());
        await new Promise(resolve => setImmediate(resolve));
        assert.equal(res.answers.length, 1);
        state.countAll = () => Promise.resolve(9000000);
        assert.equal((await ask()).transaction.transaction_count, 9000000);
    });
});
