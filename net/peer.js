import network from './network';
import eventBus from '../core/event-bus';
import config, {TRANSACTION_TIME_LIMIT_PROXY} from '../core/config/config';
import crypto from 'crypto';
import _ from 'lodash';
import database from '../database/database';
import async from 'async';
import walletSync from '../core/wallet/wallet-sync';
import peerRotation from './peer-rotation';
import statistics from '../core/statistics';
import wallet from '../core/wallet/wallet';
import cache from '../core/cache';
import base58 from 'bs58';
import walletUtils from '../core/wallet/wallet-utils';
import escrow from '../core/wallet/escrow';


class Peer {

    constructor() {
        this.noop                              = () => {
        };
        this.pendingTransactionSync            = {};
        this.pendingTransactionSpendSync       = {};
        this.pendingTransactionOutputSpendSync = {};
        this.pendingTransactionIncludePathSync = {};
        this.pendingValidationAcks             = new Map();
        this.nodeAttributeCache                = {};
    }

    transactionFileSyncResponse(data, ws) {
        return new Promise((resolve, reject) => {
            if (!ws) {
                return reject();
            }
            let payload = {
                type   : `transaction_file_response:${network.nodeID}:${data.transaction_id}`,
                content: data
            };
            eventBus.emit('node_event_log', payload);
            data = JSON.stringify(payload);
            try {
                ws.nodeConnectionReady && ws.send(data);
                resolve();
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
                reject();
            }
        });
    }

    transactionFileSyncRequest(addressKeyIdentifier, transactionDate, transactionID, transactionFileList, ws) {
        let payload = {
            type   : 'transaction_file_request',
            content: {
                address_key_identifier: addressKeyIdentifier,
                transaction_date      : transactionDate,
                transaction_id        : transactionID,
                transaction_file_list : transactionFileList
            }
        };

        const nodeID = ws.nodeID;
        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        return new Promise((resolve, reject) => {
            if (ws.nodeConnectionReady) {
                try {
                    eventBus.removeAllListeners(`transaction_file_response:${nodeID}:${transactionID}`);
                    let timeLimitTriggered = false;
                    let responseProcessed  = false;
                    let timeoutHandler     = undefined;
                    eventBus.once(`transaction_file_response:${nodeID}:${transactionID}`, (response) => {
                        responseProcessed = true;
                        if (!timeLimitTriggered) {
                            if (response.transaction_file_not_found) {
                                reject();
                            }
                            else {
                                resolve(response);
                            }
                            clearTimeout(timeoutHandler);
                        }
                    });

                    timeoutHandler = setTimeout(() => {
                        timeLimitTriggered = true;
                        if (!responseProcessed) {
                            console.log('[peer] self-triggered transaction file request timeout for transaction', transactionID);
                            reject();
                        }
                    }, config.NETWORK_LONG_TIME_WAIT_MAX);

                    ws.nodeConnectionReady && ws.send(data);
                }
                catch (e) {
                    console.log('[WARN]: try to send data over a closed connection.');
                    ws && ws.close();
                    reject();
                }
            }
            else {
                reject();
            }
        });
    }

    transactionFileChunkRequest(serverEndpoint, addressKeyIdentifier, transactionDate, transactionId, fileHash, chunkNumber, ws) {
        return new Promise((resolve, reject) => {
            if (!ws) {
                return reject();
            }
            let payload = {
                type   : 'transaction_file_chunk_request',
                content: {
                    address_key_identifier: addressKeyIdentifier,
                    receiver_endpoint     : serverEndpoint,
                    transaction_id        : transactionId,
                    transaction_date      : transactionDate,
                    chunk_number          : chunkNumber,
                    file_hash             : fileHash
                }
            };
            eventBus.emit('node_event_log', payload);
            let data = JSON.stringify(payload);
            try {
                ws.nodeConnectionReady && ws.send(data);
                resolve();
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
                reject();
            }
        });
    }

    sendNodeAddress(ipAddress, messageID, ws) {
        if (!ws) {
            return;
        }

        let payload = {
            type   : 'node_address_response:' + messageID,
            content: {ip_address: ipAddress}
        };
        eventBus.emit('node_event_log', payload);
        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    getNodeAddress() {
        return new Promise((resolve, reject) => {
            let id      = crypto.randomBytes(20).toString('hex');
            let payload = {
                type   : 'node_address_request',
                content: {request_id: id}
            };

            eventBus.emit('node_event_log', payload);
            eventBus.once('node_address_response:' + id, (data) => {
                resolve(data);
            });

            setTimeout(() => {
                if (eventBus.listenerCount('node_address_response:' + id) > 0) {
                    reject('get_address_timeout');
                    eventBus.removeAllListeners('node_address_response:' + id);
                }
            }, config.NETWORK_LONG_TIME_WAIT_MAX);

            let data = JSON.stringify(payload);
            network.registeredClients.forEach(ws => {
                try {
                    ws.nodeConnectionReady && ws.send(data);
                }
                catch (e) {
                    console.log('[WARN]: try to send data over a closed connection.');
                    ws && ws.close();
                }
            });
        });
    }

    sendNodeList(ws) {
        return new Promise(resolve => {
            const nodes = [];
            _.each(network.registeredClients, nodeWS => {
                const node = {
                    ..._.pick(network.nodeList[nodeWS.node], [
                        'node_prefix',
                        'node_address',
                        'node_port_api',
                        'node_port',
                        'node_id'
                    ]),
                    node_online: true
                };
                if (node) {
                    nodes.push(node);
                }
            });

            if (nodes.length === 0) {
                return resolve();
            }

            nodes.push({
                node_prefix  : config.WEBSOCKET_PROTOCOL,
                node_address : network.nodePublicIp,
                node_port_api: config.NODE_PORT_API,
                node_port    : config.NODE_PORT,
                node_id      : network.nodeID,
                node_online  : true
            }); // add self

            let payload = {
                type   : 'node_list',
                content: nodes
            };

            eventBus.emit('node_event_log', payload);

            let data = JSON.stringify(payload);
            if (ws) { // send to a single node
                try {
                    ws.nodeConnectionReady && ws.send(data);
                }
                catch (e) {
                    console.log('[WARN]: try to send data over a closed connection.');
                    ws && ws.close();
                }
            }
            else {
                network.registeredClients.forEach(ws => {
                    try {
                        ws.nodeConnectionReady && ws.send(data);
                    }
                    catch (e) {
                        console.log('[WARN]: try to send data over a closed connection.');
                        ws && ws.close();
                    }
                });
            }
            resolve();
        });
    }

    propagateTransactionList(transactions) {
        const payload = {
            type   : 'transaction_list_propagate',
            content: {transaction_id_list: transactions}
        };

        eventBus.emit('node_event_log', payload);

        const data = JSON.stringify(payload);
        network.registeredClients.forEach(ws => {
            try {
                ws.nodeConnectionReady && ws.send(data);
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
            }
        });
    }

    transactionSend(transaction, excludeWS) {
        if (!transaction) {
            return;
        }

        let payload = {
            type   : 'transaction_new',
            content: {transaction}
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        network.registeredClients.forEach(ws => {
            try {
                // escrow transactions go only to nodes that know the escrow
                // rules
                if (excludeWS !== ws && escrow.isNodeVersionAccepted(ws, transaction.transaction_input_list, transaction.transaction_output_list)) {
                    ws.nodeConnectionReady && ws.send(data);
                }
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
            }
        });

        return transaction;
    }

    transactionSendToNode(transaction, ws) {
        if (!transaction) {
            return;
        }

        let payload = {
            type   : 'transaction_new',
            content: {transaction}
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && escrow.isNodeVersionAccepted(ws, transaction.transaction_input_list, transaction.transaction_output_list) && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }

        return transaction;
    }

    transactionProxyResponse(response, ws) {
        let payload = {
            type   : `transaction_new_response_proxy:${network.nodeID}:${response.transaction_id}`,
            content: {...response}
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    transactionProxyResult(result, ws) {
        let payload = {
            type   : `transaction_new_proxy:${network.nodeID}:${result.transaction_id}`,
            content: {...result}
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    transactionProxy(transactionList, proxyTimeLimit, ws) {
        return new Promise((resolve, reject) => {
            let payload = {
                type   : 'transaction_new_proxy',
                content: {
                    transaction_list: transactionList,
                    proxy_time_limit: proxyTimeLimit
                }
            };

            const transaction = transactionList[0];

            eventBus.emit('node_event_log', payload);

            let data = JSON.stringify(payload);
            try {
                const nodeID        = ws.nodeID;
                const transactionID = transaction.transaction_id;
                eventBus.removeAllListeners(`transaction_new_proxy:${nodeID}:${transactionID}`);
                let timeLimitTriggered = false;
                let responseProcessed  = false;
                let timeoutHandler     = undefined;
                eventBus.once(`transaction_new_proxy:${nodeID}:${transactionID}`, (response) => {
                    responseProcessed = true;
                    if (!timeLimitTriggered) {
                        if (response.transaction_proxy_success) {
                            console.log('[peer] transaction ', transactionID, ' proxied by node ', nodeID);
                            resolve(transactionList);
                        }
                        else if (response.cause === 'proxy_time_limit_exceed') {
                            console.log('[peer] transaction proxy timeout on ', nodeID, 'for transaction', transactionID);
                            reject({error: 'proxy_time_limit_exceed'});
                        }
                        else {
                            console.log('[peer] transaction proxy rejected by ', nodeID, 'for transaction', transactionID, 'cause:', response.cause);
                            reject({
                                error: 'transaction_proxy_rejected',
                                data : response
                            });
                        }
                        clearTimeout(timeoutHandler);
                    }
                });

                timeoutHandler = setTimeout(() => {
                    timeLimitTriggered = true;
                    if (!responseProcessed) {
                        console.log('[peer] self-triggered transaction proxy timeout on for transaction', transactionID);
                        reject({error: 'proxy_time_limit_exceed'});
                    }
                }, proxyTimeLimit + config.NETWORK_SHORT_TIME_WAIT_MAX);
                ws.nodeConnectionReady && ws.send(data);
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
                reject({error: 'proxy_network_error'});
            }
        });
    }

    transactionProxyRequest(transactionList, proxyData) {
        const transaction = transactionList[0];
        const feeOutput   = transactionList[transactionList.length - 1].transaction_output_list[0];
        return network._connectTo(proxyData.node_prefix, proxyData.node_host, proxyData.node_port, proxyData.node_port_api, proxyData.node_id)
                      .catch(() => Promise.reject({error: 'proxy_network_error'}))
                      .then(ws => {
                          return new Promise((resolve, reject) => {
                              let payload = {
                                  type   : 'transaction_new_request_proxy',
                                  content: {
                                      transaction_id        : transaction.transaction_id,
                                      transaction_date      : transaction.transaction_date,
                                      transaction_input_list: transaction.transaction_input_list,
                                      transaction_output_fee: feeOutput
                                  }
                              };

                              eventBus.emit('node_event_log', payload);

                              let data = JSON.stringify(payload);
                              try {
                                  if (ws.nodeConnectionReady) {
                                      const transactionID = transaction.transaction_id;
                                      const nodeID        = ws.nodeID;
                                      let callbackCalled  = false;
                                      eventBus.removeAllListeners(`transaction_new_response_proxy:${nodeID}:${transactionID}`);
                                      eventBus.once(`transaction_new_response_proxy:${nodeID}:${transactionID}`, (eventData, eventWS) => {
                                          if (!callbackCalled) {
                                              callbackCalled = true;
                                              console.log('[peer] received transaction proxy response for ', transactionID, ' from node ', nodeID);
                                              eventBus.emit('node_event_log', {
                                                  type   : 'transaction_new_response_proxy',
                                                  content: eventData,
                                                  from   : eventWS.node
                                              });
                                              resolve([
                                                  transactionList,
                                                  eventData,
                                                  eventWS
                                              ]);
                                          }
                                      });

                                      ws.send(data);

                                      setTimeout(function() {
                                          if (!callbackCalled) {
                                              callbackCalled = true;
                                              eventBus.removeAllListeners(`transaction_new_proxy:${nodeID}:${transactionID}`);
                                              reject({error: 'proxy_timeout'});
                                          }
                                      }, config.TRANSACTION_TIME_LIMIT_PROXY * 2);

                                  }
                                  else {
                                      return reject({error: 'proxy_connection_state_invalid'});
                                  }
                              }
                              catch (e) {
                                  console.log('[WARN]: try to send data over a closed connection.');
                                  ws && ws.close();
                                  return reject({error: 'proxy_network_error'});
                              }
                          });
                      });
    }

    transactionIncludePathRequest(transactionID, excludeTransactions) {
        if (this.pendingTransactionIncludePathSync[transactionID]) {
            return Promise.reject();
        }

        this.pendingTransactionIncludePathSync[transactionID] = true;

        return new Promise((resolve, reject) => {

            let payload = {
                type   : 'transaction_include_path_request',
                content: {
                    transaction_id             : transactionID,
                    transaction_id_exclude_list: excludeTransactions
                }
            };

            let data = JSON.stringify(payload);

            eventBus.emit('node_event_log', payload);

            let nodesWS = _.shuffle(network.registeredClients);

            async.eachSeries(nodesWS, (ws, callback) => {
                let callbackCalled = false;
                let nodeID         = ws.nodeID;
                try {
                    if (ws.nodeConnectionReady) {

                        eventBus.removeAllListeners('transaction_include_path_response:' + transactionID);
                        eventBus.once('transaction_include_path_response:' + transactionID, function(eventData, eventWS) {
                            console.log('[peer] received include path for transaction id ', transactionID, ' from node ', nodeID);

                            if (!callbackCalled) {
                                resolve([
                                    eventData,
                                    eventWS
                                ]);
                                callbackCalled = true;
                                callback(true);
                            }

                        });

                        ws.send(data);

                        setTimeout(function() {
                            if (!callbackCalled) {
                                callbackCalled = true;
                                callback();
                            }
                        }, config.NETWORK_SHORT_TIME_WAIT_MAX);

                    }
                    else {
                        callback();
                    }

                }
                catch (e) {
                    console.log('[WARN]: try to send data over a closed connection.');
                    ws && ws.close();
                    if (!callbackCalled) {
                        callbackCalled = true;
                        callback();
                    }
                }
            }, (done) => {
                eventBus.removeAllListeners('transaction_include_path_response:' + transactionID);
                delete this.pendingTransactionIncludePathSync[transactionID];

                if (!done) {
                    console.log('[peer] transaction_include_path_response:' + transactionID + ' not received. skip...');
                    reject();
                }
            });

        });
    }

    transactionSpendResponse(transactionID, transactions, ws) {
        let payload = {
            type   : 'transaction_spend_response:' + transactionID,
            content: {transaction_id_list: transactions}
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }

    }

    transactionOutputSpendResponse(transactionID, outputPosition, transactions, ws) {
        let payload = {
            type   : 'transaction_output_spend_response',
            content: {
                transaction_id  : transactionID,
                output_position : outputPosition,
                transaction_list: transactions
            }
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }

    }

    transactionOutputSpendRequest(transactionID, outputPosition, tryOnce = false) {
        const transactionOutputID = `${transactionID}_${outputPosition}`;
        if (this.pendingTransactionOutputSpendSync[transactionOutputID]) {
            return Promise.reject();
        }

        this.pendingTransactionOutputSpendSync[transactionOutputID] = true;

        return new Promise((resolve, reject) => {

            let payload = {
                type   : 'transaction_output_spend_request',
                content: {
                    transaction_id : transactionID,
                    output_position: outputPosition
                }
            };

            let data = JSON.stringify(payload);

            eventBus.emit('node_event_log', payload);

            let nodesWS = _.shuffle(network.registeredClients);

            if (tryOnce) {
                nodesWS = [nodesWS[0]];
            }

            async.eachSeries(nodesWS, (ws, callback) => {
                let callbackCalled = false;
                let nodeID         = ws.nodeID;
                try {
                    if (ws.nodeConnectionReady) {

                        eventBus.removeAllListeners(`transaction_output_spend_response:${transactionOutputID}`);
                        eventBus.once(`transaction_output_spend_response:${transactionOutputID}`, function(eventData) {
                            console.log(`[peer] received transaction output spend for transaction id ${transactionID} output position ${outputPosition} from node ${nodeID}`);

                            if (!callbackCalled) {
                                callbackCalled = true;
                                if (!eventData || _.isEmpty(_.filter(eventData.transaction_list, i => !_.isNil(i)))) {
                                    callback();
                                }
                                else {
                                    resolve(eventData);
                                    callback(true);
                                }
                            }

                        });

                        ws.send(data);

                        setTimeout(function() {
                            if (!callbackCalled) {
                                callbackCalled = true;
                                callback();
                            }
                        }, config.NETWORK_SHORT_TIME_WAIT_MAX);

                    }
                    else {
                        callback();
                    }

                }
                catch (e) {
                    console.log('[WARN]: try to send data over a closed connection.');
                    ws && ws.close();
                    if (!callbackCalled) {
                        callbackCalled = true;
                        callback();
                    }
                }
            }, (done) => {
                eventBus.removeAllListeners(`transaction_output_spend_response:${transactionOutputID}`);
                delete this.pendingTransactionOutputSpendSync[transactionOutputID];

                if (!done) {
                    console.log(`[peer] transaction_output_spend_response:${transactionOutputID} not received. skip...`);
                    reject();
                }
            });

        });
    }

    transactionSpendRequest(transactionID) {
        if (this.pendingTransactionSpendSync[transactionID]) {
            return Promise.reject();
        }

        this.pendingTransactionSpendSync[transactionID] = true;

        return new Promise((resolve, reject) => {

            let payload = {
                type   : 'transaction_spend_request',
                content: {transaction_id: transactionID}
            };

            let data = JSON.stringify(payload);

            eventBus.emit('node_event_log', payload);

            let nodesWS = _.shuffle(network.registeredClients);

            async.eachSeries(nodesWS, (ws, callback) => {
                let callbackCalled = false;
                let nodeID         = ws.nodeID;
                try {
                    if (ws.nodeConnectionReady) {

                        eventBus.removeAllListeners('transaction_spend_response:' + transactionID);
                        eventBus.once('transaction_spend_response:' + transactionID, function(eventData) {
                            console.log('[peer] received transaction spend sync for transaction id ', transactionID, ' from node ', nodeID);

                            if (!callbackCalled) {
                                callbackCalled = true;
                                if (!eventData || !eventData.transaction_id_list || eventData.transaction_id_list.length === 0) {
                                    callback();
                                }
                                else {
                                    resolve(eventData);
                                    callback(true);
                                }
                            }

                        });

                        ws.send(data);

                        setTimeout(function() {
                            if (!callbackCalled) {
                                callbackCalled = true;
                                callback();
                            }
                        }, config.NETWORK_SHORT_TIME_WAIT_MAX);

                    }
                    else {
                        callback();
                    }

                }
                catch (e) {
                    console.log('[WARN]: try to send data over a closed connection.');
                    ws && ws.close();
                    if (!callbackCalled) {
                        callbackCalled = true;
                        callback();
                    }
                }
            }, (done) => {
                eventBus.removeAllListeners('transaction_spend_response:' + transactionID);
                delete this.pendingTransactionSpendSync[transactionID];

                if (!done) {
                    console.log('[peer] transaction_spend_response:' + transactionID + ' not received. skip...');
                    reject();
                }
            });

        });
    }

    transactionIncludePathResponse(message, ws) {
        let payload = {
            type   : 'transaction_include_path_response:' + message.transaction_id,
            content: message
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }

        return message;
    }

    // Admission replies share one event name across all validators of a
    // transaction. Only the matching connection can settle a pending request.
    _getValidationAcks(messageID) {
        let group = this.pendingValidationAcks.get(messageID);
        if (!group) {
            const requests = new Set();
            const findRequest = ws => {
                for (const request of requests) {
                    if (ws && ws.nodeID === request.nodeID && ws.connectionID === request.connectionID) {
                        return request;
                    }
                }
            };
            const listener = (data, ws) => {
                const request = findRequest(ws);
                // Older validators may omit the ID. A tagged reply belongs only to its own attempt.
                if (request && (data?.request_id === undefined || data.request_id === request.requestID)) {
                    request.finish(null, data);
                }
            };
            group = {requests, listener, findRequest};
            this.pendingValidationAcks.set(messageID, group);
            eventBus.on(messageID, listener);
        }
        return group;
    }

    transactionValidationRequest(content, ws) {
        return new Promise((resolve, reject) => {
            const payload = {
                type: 'transaction_validation_start',
                content
            };

            eventBus.emit('node_event_log', payload);
            console.log('[peer] validation request from node ', ws.node);

            if (!ws.nodeConnectionReady) {
                return reject('node_connection_not_ready');
            }

            const data = JSON.stringify(payload);
            const messageID = 'transaction_validation_response:' + content.transaction_id;
            const {requests, listener, findRequest} = this._getValidationAcks(messageID);
            let timeout;
            const finish = (error, reply) => {
                if (!requests.delete(request)) {
                    return;
                }
                clearTimeout(timeout);
                if (requests.size === 0) {
                    eventBus.removeListener(messageID, listener);
                    this.pendingValidationAcks.delete(messageID);
                }
                if (error) {
                    console.log('[peer] validation request failed for', content.transaction_id, 'on node', ws.node, error);
                    reject(error);
                    if (error === 'node_connection_closed') {
                        ws.close();
                    }
                    return;
                }
                console.log('[peer] received validation response for ', content.transaction_id, ' from node ', ws.node);
                resolve(reply);
            };
            // Only the current attempt needs a listener on this connection.
            const previous = findRequest(ws);
            const request = {nodeID: ws.nodeID, connectionID: ws.connectionID, requestID: content.request_id, finish};
            requests.add(request);
            previous?.finish('node_request_superseded');
            timeout = setTimeout(() => finish('node_timeout'), config.NETWORK_LONG_TIME_WAIT_MAX * 15);
            try {
                ws.send(data, error => {
                    if (error) {
                        finish('node_connection_closed');
                    }
                });
            }
            catch {
                finish('node_connection_closed');
            }
        });
    }

    transactionValidationResponse(message, ws, isValidationResult) {
        this._sendValidationMessage({
            type   : isValidationResult ? 'transaction_validation_response' : 'transaction_validation_response:' + message.transaction_id,
            content: message
        }, ws);
        return message;
    }

    transactionValidationAvailable(requestID, ws) {
        this._sendValidationMessage({
            type   : 'transaction_validation_available',
            content: {request_id: requestID}
        }, ws);
    }

    _sendValidationMessage(payload, ws) {
        eventBus.emit('node_event_log', payload);

        const data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    shardSyncResponse(content, ws) {
        let payload = {
            type: 'shard_sync_response:' + content.shard_id,
            content
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }

    }

    shardSync(shardID, ws) {
        return new Promise((resolve, reject) => {
            let payload = {
                type   : 'shard_sync_request',
                content: {shard_id: shardID}
            };

            eventBus.emit('node_event_log', payload);

            let data = JSON.stringify(payload);
            try {
                if (ws.nodeConnectionReady) {
                    let timeoutID;
                    let listener = function(data) {
                        resolve(data);
                        clearTimeout(timeoutID);
                    };

                    eventBus.once('shard_sync_response:' + shardID, listener);

                    ws.send(data);
                    ws        = null;
                    timeoutID = setTimeout(() => {
                        eventBus.removeListener('shard_sync_response:' + shardID, listener);
                        reject('shard_sync_response_timeout');
                    }, config.NETWORK_SHORT_TIME_WAIT_MAX);
                }
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
                reject();
            }
        });
    }

    walletTransactionSyncResponse(transactions, ws) {
        const payload = {
            type   : 'wallet_transaction_sync_response',
            content: {
                transaction_id_list: transactions
            }
        };

        eventBus.emit('node_event_log', payload);

        const data = JSON.stringify(payload);
        if (ws) {
            try {
                ws.nodeConnectionReady && ws.send(data);
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
            }
        }
    }

    walletTransactionSync(addressKeyIdentifier, ws) {

        if (network.registeredClients.length === 0) {
            return;
        }

        console.log('[peer] requesting transaction sync for wallet: ', addressKeyIdentifier);
        let payload = {
            type   : 'wallet_transaction_sync',
            content: {
                address_key_identifier: addressKeyIdentifier
            }
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        if (ws) {
            try {
                ws.nodeConnectionReady && ws.send(data);
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
            }
        }
    }

    transactionSyncResponse(content, ws) {
        let payload = {
            type: 'transaction_sync_response',
            content
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }

        return content;
    }

    async transactionSyncRequest(transactionID, options = {}) {
        const {
                  depth          : currentDepth,
                  request_node_id: requestNodeID,
                  routing,
                  priority,
                  dispatch_request  : dispatchRequest,
                  queued            : alreadyQueued,
                  force_request_sync: forceRequestSync,
                  timestamp,
                  attempt
              } = options;

        if (!forceRequestSync && !dispatchRequest && await walletSync.hasPendingTransaction(transactionID)) {
            return;
        }

        wallet.flagTransactionAsRequested(transactionID);

        return (forceRequestSync || options.routing ? Promise.resolve() : walletSync.getTransactionUnresolvedData(transactionID))
            .then(unresolvedTransaction => {
                if (unresolvedTransaction) {
                    return;
                }
                return new Promise((resolve, reject) => {

                    if (!alreadyQueued && !options.routing) {
                        walletSync.add(transactionID, {
                            delay: !dispatchRequest ? 0 : config.NETWORK_LONG_TIME_WAIT_MAX * 10,
                            timestamp,
                            attempt,
                            priority
                        });
                    }

                    if (network.registeredClients.length === 0 || this.pendingTransactionSync[transactionID]) {
                        return reject();
                    }
                    else if (!dispatchRequest) {
                        return resolve();
                    }

                    console.log('[peer] requesting transaction sync for :', transactionID);
                    let payload = {
                        type   : 'transaction_sync',
                        content: {
                            transaction_id         : transactionID,
                            depth                  : currentDepth || 0,
                            routing                : routing,
                            routing_request_node_id: requestNodeID
                        }
                    };

                    eventBus.emit('node_event_log', payload);

                    let data = JSON.stringify(payload);

                    this.pendingTransactionSync[transactionID] = true;


                    let nodesWS = _.shuffle(network.registeredClients);

                    async.eachSeries(nodesWS, (ws, callback) => {
                        let timeoutID      = undefined;
                        let nodeID         = ws.nodeID;
                        let startTimestamp = Date.now();
                        try {
                            if (ws.nodeConnectionReady) {
                                eventBus.removeAllListeners(`transaction_sync_response:${transactionID}`);
                                eventBus.once(`transaction_sync_response:${transactionID}`, function(eventData) {
                                    clearTimeout(timeoutID);
                                    if (eventData.transaction_not_found) {
                                        console.log(`[peer] transaction id  ${transactionID} not found at node ${nodeID} (${Date.now() - startTimestamp}ms)`);
                                        callback();
                                    }
                                    else {
                                        console.log(`[peer] received transaction id  ${transactionID} sync from node ${nodeID} (${Date.now() - startTimestamp}ms)`);
                                        callback(true);
                                    }
                                });
                                ws.send(data);
                                timeoutID = setTimeout(function() {
                                    console.log(`[peer] timeout transaction id  ${transactionID} sync from node ${nodeID} (${Date.now() - startTimestamp}ms)`);
                                    eventBus.removeAllListeners(`transaction_sync_response:${transactionID}`);
                                    callback();
                                }, Math.round(config.NETWORK_SHORT_TIME_WAIT_MAX));
                            }
                            else {
                                callback();
                            }
                        }
                        catch (e) {
                            console.log('[WARN]: try to send data over a closed connection.');
                            ws && ws.close();
                            clearTimeout(timeoutID);
                            eventBus.removeAllListeners('transaction_sync_response:' + transactionID);
                            callback();
                        }
                    }, (done) => {
                        eventBus.removeAllListeners('transaction_sync_response:' + transactionID);
                        delete this.pendingTransactionSync[transactionID];

                        if (!done) {
                            console.log('[peer] transaction_sync_response:' + transactionID + ' not received. skip...');
                            if (!alreadyQueued && !options.routing) {
                                walletSync.add(transactionID, {
                                    timestamp,
                                    attempt,
                                    priority
                                });
                            }
                        }
                        resolve();
                    });
                });
            });
    }

    transactionSyncByWebSocket(transactionID, ws, currentDepth) {
        return walletSync.getTransactionUnresolvedData(transactionID)
                         .then(unresolvedTransaction => {
                             if (unresolvedTransaction) {
                                 return;
                             }

                             return new Promise((resolve) => {

                                 let startTimestamp = Date.now();
                                 let nodeID         = ws.nodeID;

                                 if (this.pendingTransactionSync[transactionID]) {
                                     return resolve();
                                 }

                                 console.log('[peer] requesting transaction sync for :', transactionID);
                                 let payload = {
                                     type   : 'transaction_sync',
                                     content: {
                                         transaction_id: transactionID,
                                         depth         : currentDepth || 0
                                     }
                                 };

                                 eventBus.emit('node_event_log', payload);

                                 let data = JSON.stringify(payload);

                                 try {
                                     if (ws.nodeConnectionReady) {
                                         eventBus.removeAllListeners('transaction_sync_response:' + transactionID);

                                         eventBus.once('transaction_sync_response:' + transactionID, function(data, eventWS) {
                                             if (!data.transaction_not_found) {
                                                 console.log(`[peer] transaction id  ${transactionID} not found at node ${nodeID} (${Date.now() - startTimestamp}ms)`);
                                             }
                                         });

                                         ws.send(data);
                                         ws = null;
                                         setTimeout(() => {
                                             console.log(`[peer] timeout transaction id  ${transactionID} sync from node ${nodeID} (${Date.now() - startTimestamp}ms)`);
                                             if (!this.pendingTransactionSync[transactionID]) {
                                                 eventBus.removeAllListeners('transaction_sync_response:' + transactionID);
                                             }
                                         }, Math.round(config.NETWORK_SHORT_TIME_WAIT_MAX));
                                     }
                                 }
                                 catch (e) {
                                     console.log('[WARN]: try to send data over a closed connection.');
                                     ws && ws.close();
                                 }

                                 resolve();
                             });
                         });
    }

    _onNewPeer(node, ws) {
        eventBus.emit('node_event_log', {
            type   : 'peer_new',
            content: node,
            from   : ws.node
        });
        node.node_port_api = node.node_port_api || config.NODE_PORT_API;
        network.addNode(node.node_prefix, node.node_address, node.node_port, node.node_port_api, node.node_id, node.node_online);
    }

    _onNodeList(nodes, ws) {
        eventBus.emit('node_event_log', {
            type   : 'node_list',
            content: nodes,
            from   : ws.node
        });
        const nodeRepository = database.getRepository('node');
        async.eachSeries(nodes, (data, callback) => {
            data.node_port_api = data.node_port_api || config.NODE_PORT_API;
            network.addNode(data.node_prefix, data.node_address, data.node_port, data.node_port_api, data.node_id, data.node_online);
            callback();
        }, () => {
            nodeRepository.addNodeAttribute(ws.nodeID, 'peer_count', nodes.length)
                          .then(_ => _)
                          .catch(_ => _);
        });
    }

    sendConnectionReady(content, ws) {
        ws.nodeConnectionState = !ws.nodeConnectionState ? 'waiting' : 'open';
        if (ws.nodeConnectionState === 'open') {
            ws.nodeConnectionReady = true;
        }
        let payload = {
            type: 'connection_ready',
            content
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    sendNATCheckResponse(content, ws) {
        let payload = {
            type: 'nat_check_response',
            content
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    sendNATCheck(content, ws) {
        let payload = {
            type: 'nat_check',
            content
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    sendEndpointProbeRequest(content, ws) {
        let payload = {
            type: 'endpoint_probe_request',
            content
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    replyInboundStreamRequest(enabled, ws) {
        let payload = {
            type   : 'inbound_stream_response',
            content: {
                'inbound_stream_enabled': !!enabled
            }
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    nodeAttributeRequest(content, ws) {
        let payload = {
            type: 'node_attribute_request',
            content
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    nodeAttributeResponse(content, ws) {
        let payload = {
            type: 'node_attribute_response',
            content
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);
        try {
            ws.nodeConnectionReady && ws.send(data);
        }
        catch (e) {
            console.log('[WARN]: try to send data over a closed connection.');
            ws && ws.close();
        }
    }

    _onNodeAttributeRequest(content, ws) {
        eventBus.emit('node_event_log', {
            type: 'node_attribute_request',
            from: ws.node,
            content
        });
        database.getRepository('node')
                .getNodeAttribute(content.node_id, content.attribute_type)
                .then(attributeValue => {
                    if (attributeValue) {
                        this.nodeAttributeResponse({
                            node_id       : content.node_id,
                            attribute_type: content.attribute_type,
                            value         : attributeValue
                        }, ws);
                    }
                })
                .catch(_ => _);
    }

    _onNodeAttributeResponse(content, ws) {
        eventBus.emit('node_event_log', {
            type: 'node_attribute_response',
            from: ws.node,
            content
        });
        if (content.node_id && content.attribute_type && content.value !== undefined) {
            if (!this.nodeAttributeCache[content.node_id]) {
                this.nodeAttributeCache[content.node_id] = {};
            }

            const now = Date.now();
            if (!this.nodeAttributeCache[content.node_id][content.attribute_type]) {
                this.nodeAttributeCache[content.node_id] = {
                    [content.attribute_type]: {
                        value    : content.value,
                        updatedAt: now
                    }
                };
            }
            else {
                this.nodeAttributeCache[content.node_id][content.attribute_type].value = content.value;
                if (now < this.nodeAttributeCache[content.node_id][content.attribute_type].updatedAt + 60000) {
                    return;
                }
                this.nodeAttributeCache[content.node_id][content.attribute_type].updatedAt = now;
            }

            statistics.newEvent('add_or_update_attribute');

            if (content.attribute_type === 'address_default_key_public') {
                const addressRepository = database.getRepository('address');
                const addressBase         = walletUtils.getAddressFromPublicKey(base58.decode(content.value));
                addressRepository.upsertAddressAttribute(addressBase, 'key_public', content.value).then(_ => _).catch(_ => _);
            }

            const nodeRepository = database.getRepository('node');
            nodeRepository.addNodeAttribute(content.node_id, content.attribute_type, content.value)
                          .then(_ => _)
                          .catch(_ => _);
        }
    }

    _doPeerRotation() {
        return peerRotation.doPeerRotation();
    }

    _onNewPeerConnection(newWS) {
        const node = {
            ..._.pick(network.nodeList[newWS.node], [
                'node_prefix',
                'node_address',
                'node_port_api',
                'node_port',
                'node_id'
            ]),
            node_online: true
        };

        let payload = {
            type   : 'peer_new',
            content: node
        };

        eventBus.emit('node_event_log', payload);

        let data = JSON.stringify(payload);

        network.registeredClients.forEach(ws => {
            const cacheKey = `peer_new_notified_${newWS.nodeID !== ws.nodeID}_${ws.nodeID}`;
            if (newWS !== ws && newWS.nodeID !== ws.nodeID && !cache.getCacheItem('peer', cacheKey)) {
                cache.setCacheItem('peer', cacheKey, true, 600000);
                try {
                    ws.nodeConnectionReady && ws.send(data);
                }
                catch (e) {
                    console.log('[WARN]: try to send data over a closed connection.');
                    ws && ws.close();
                }
            }
        });
    }

    initialize() {
        eventBus.on('node_list', this._onNodeList.bind(this));
        eventBus.on('peer_new', this._onNewPeer.bind(this));
        eventBus.on('node_attribute_request', this._onNodeAttributeRequest.bind(this));
        eventBus.on('node_attribute_response', this._onNodeAttributeResponse.bind(this));
        eventBus.on('peer_connection_new', this._onNewPeerConnection.bind(this));
    }

    stop() {
        eventBus.removeAllListeners('node_list');
        eventBus.removeAllListeners('peer_new');
        eventBus.removeAllListeners('node_attribute_request');
        eventBus.removeAllListeners('node_attribute_response');
        eventBus.removeAllListeners('peer_connection_new');
    }
}


export default new Peer();
