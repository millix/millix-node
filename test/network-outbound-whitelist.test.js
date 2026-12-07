import {after, before, test} from 'node:test';
import assert from 'node:assert/strict';
import {once} from 'node:events';
import fs from 'node:fs/promises';
import https from 'node:https';
import os from 'node:os';
import path from 'node:path';
import base58 from 'bs58';
import {Server as WebSocketServer} from 'ws';
import config from '../core/config/config';
import eventBus from '../core/event-bus';
import walletUtils from '../core/wallet/wallet-utils';
import database from '../database/database';
import network from '../net/network';
import peer from '../net/peer';

const host = '127.0.0.1';
const portApi = 5500;
let certificate, otherCertificate;

before(async() => {
    const folder = await fs.mkdtemp(path.join(os.tmpdir(), 'millix-outbound-whitelist-'));
    const originalPaths = {
        NODE_KEY_PATH            : config.NODE_KEY_PATH,
        NODE_CERTIFICATE_KEY_PATH: config.NODE_CERTIFICATE_KEY_PATH,
        NODE_CERTIFICATE_PATH    : config.NODE_CERTIFICATE_PATH
    };
    async function createCertificate(name) {
        config.NODE_KEY_PATH = path.join(folder, `${name}.json`);
        config.NODE_CERTIFICATE_KEY_PATH = path.join(folder, `${name}-key.pem`);
        config.NODE_CERTIFICATE_PATH = path.join(folder, `${name}.pem`);
        const keys = await walletUtils.loadNodeKeyAndCertificate();
        return {
            ...keys,
            id       : walletUtils.getNodeIdFromCertificate(keys.certificate_pem, 'pem'),
            publicKey: base58.encode(keys.node_public_key.toBuffer())
        };
    }
    try {
        certificate = await createCertificate('first');
        otherCertificate = await createCertificate('second');
    }
    finally {
        Object.assign(config, originalPaths);
        await fs.rm(folder, {recursive: true, force: true});
    }
});

async function listen(t, identity, onChallenge = reply => reply()) {
    const server = https.createServer({
        key : identity.certificate_private_key_pem,
        cert: identity.certificate_pem
    });
    const wss = new WebSocketServer({server});
    const messages = [];
    let connectionCount = 0;
    wss.on('connection', socket => {
        connectionCount++;
        socket.on('message', data => {
            const {type, content} = JSON.parse(data);
            messages.push({type, content});
            if (type !== 'node_handshake') {
                return;
            }

            socket.send(JSON.stringify({
                type   : 'node_handshake',
                content: {
                    node_id              : identity.id,
                    connection_id        : identity.id,
                    node_network_test    : config.MODE_TEST_NETWORK,
                    node_feature_set     : {version: config.NODE_MILLIX_VERSION},
                    registration_required: false
                }
            }));
            onChallenge((signer = identity) => {
                const response = content.registration_required ? {
                    node_id   : signer.id,
                    public_key: signer.publicKey,
                    signature : walletUtils.signMessage(signer.node_private_key, content.node_id)
                } : {};
                socket.send(JSON.stringify({
                    type   : `node_handshake_challenge_response:${content.connection_id}`,
                    content: response
                }));
            });
        });
    });
    t.after(() => {
        wss.close();
        return new Promise(resolve => server.close(resolve));
    });
    server.listen(0, host);
    await once(server, 'listening');
    return {
        initialPeer: {host, port_protocol: server.address().port, port_api: portApi},
        messages,
        get connectionCount() {
            return connectionCount;
        }
    };
}

async function startNetwork(t, initialPeers, whitelist, knownNode) {
    const options = {
        NODE_INITIAL_LIST                 : initialPeers,
        NODE_CONNECTION_OUTBOUND_WHITELIST: whitelist,
        NODE_NAT_PMP_CHECK                : false,
        NODE_STORAGE_PORT_CHECK           : false,
        NETWORK_LONG_TIME_WAIT_MAX        : 1000
    };
    const original = Object.fromEntries(Object.keys(options).map(key => [key, config[key]]));
    Object.assign(config, options);

    network.clearState();
    network.nodeID = 'local-node-id';
    network.nodePublicIp = host;
    network.initialized = true;
    const onHandshake = network._onNodeHandshake.bind(network);
    eventBus.on('node_handshake', onHandshake);
    t.after(() => {
        eventBus.removeListener('node_handshake', onHandshake);
        Object.assign(config, original);
    });

    const attributes = [];
    t.mock.method(database, 'getRepository', () => ({
        listNodes       : async() => [],
        getNodeAttribute: async id => id === knownNode?.id ? knownNode.publicKey : undefined,
        addNodeAttribute: async(id, type, value) => attributes.push({id, type, value}),
        addNode         : async() => {},
        updateNode      : async() => {}
    }));
    t.mock.method(network, '_requestAllNodeAttribute', () => {});
    t.mock.method(peer, 'sendConnectionReady', () => {});
    const sendNodeList = t.mock.method(peer, 'sendNodeList', async() => {});
    network.connectToNodes();
    await new Promise(resolve => setImmediate(resolve));
    return {attributes, sendNodeList};
}

after(() => network.clearState());

function dial(initialPeer, id, prefix = config.WEBSOCKET_PROTOCOL) {
    return network._connectTo(prefix, initialPeer.host, initialPeer.port_protocol, initialPeer.port_api, id);
}

test('dials an initial peer without an ID and accepts its whitelisted certificate', async t => {
    const remote = await listen(t, certificate);
    const state = await startNetwork(t, [remote.initialPeer], [certificate.id]);
    const url = `${config.WEBSOCKET_PROTOCOL}${host}:${remote.initialPeer.port_protocol}`;
    assert.equal(network.nodeList[url].node_id, undefined);

    const socket = await dial(remote.initialPeer);
    assert.equal(socket.nodeID, certificate.id);
    assert.equal(network.getNodeSocket(certificate.id), socket);
    assert.equal(network.nodeList[url].node_id, certificate.id);
    assert.deepEqual(state.attributes.map(({id}) => id), [certificate.id]);
    assert.equal(state.sendNodeList.mock.callCount(), 1);
});

test('rejects an unlisted certificate before sending a handshake and skips the next retry', async t => {
    const remote = await listen(t, certificate);
    const state = await startNetwork(t, [remote.initialPeer], [otherCertificate.id]);
    const url = `${config.WEBSOCKET_PROTOCOL}${host}:${remote.initialPeer.port_protocol}`;

    await assert.rejects(dial(remote.initialPeer), error => error === 'outbound_connection_blocked');
    assert.equal(remote.connectionCount, 1);
    assert.deepEqual(remote.messages, []);
    assert.equal(network.getNodeSocket(certificate.id), undefined);
    assert.equal(network.nodeList[url].node_id, certificate.id);
    assert.equal(state.sendNodeList.mock.callCount(), 0);

    await network.retryConnectToInactiveNodes();
    assert.equal(remote.connectionCount, 1);
    await assert.rejects(dial(remote.initialPeer, otherCertificate.id), error => error === 'outbound_connection_blocked');
    assert.equal(remote.connectionCount, 2);
    assert.deepEqual(remote.messages, []);
});

test('blocks unlisted known IDs and unknown endpoints outside the initial list before dialing', async t => {
    const remote = await listen(t, certificate);
    const {initialPeer} = remote;
    await startNetwork(t, [initialPeer], [certificate.id]);

    await assert.rejects(dial(initialPeer, otherCertificate.id), error => error === undefined);
    await assert.rejects(dial({...initialPeer, host: 'localhost'}), error => error === undefined);
    await assert.rejects(dial({...initialPeer, port_protocol: 1}), error => error === undefined);
    await assert.rejects(dial(initialPeer, undefined, 'ws://'), error => error === undefined);
    assert.equal(remote.connectionCount, 0);
});

test('rejects a valid registration from an ID different from the certificate ID', async t => {
    const remote = await listen(t, certificate, reply => reply(otherCertificate));
    const state = await startNetwork(t, [remote.initialPeer], [certificate.id, otherCertificate.id]);

    await assert.rejects(dial(remote.initialPeer), error => error === 'invalid_node_identity');
    assert.deepEqual(state.attributes, []);
    assert.equal(state.sendNodeList.mock.callCount(), 0);
});

test('matches simultaneous challenge replies to their respective sockets', async t => {
    const replies = [];
    const enqueueReply = reply => {
        replies.push(reply);
        if (replies.length === 2) {
            replies[1]();
            replies[0]();
        }
    };
    const first = await listen(t, certificate, enqueueReply);
    const second = await listen(t, otherCertificate, enqueueReply);
    const initialPeers = [first.initialPeer, second.initialPeer];
    const state = await startNetwork(t, initialPeers, [certificate.id, otherCertificate.id]);

    const sockets = await Promise.all(initialPeers.map(initialPeer => dial(initialPeer)));
    assert.deepEqual(sockets.map(socket => socket.nodeID), [certificate.id, otherCertificate.id]);
    assert.deepEqual(new Set(state.attributes.map(({id}) => id)), new Set([certificate.id, otherCertificate.id]));
    assert.equal(state.sendNodeList.mock.callCount(), 2);
});

test('dials a peer outside the initial list without an ID when the whitelist is empty', async t => {
    const remote = await listen(t, certificate);
    const state = await startNetwork(t, [], [], certificate);

    const socket = await dial(remote.initialPeer);
    assert.equal(socket.nodeID, certificate.id);
    assert.equal(remote.messages[0].content.registration_required, false);
    assert.deepEqual(state.attributes.map(({value}) => value), [certificate.publicKey]);
    assert.equal(state.sendNodeList.mock.callCount(), 1);
});
