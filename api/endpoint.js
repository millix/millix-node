import database from '../database/database';
import walletUtils from '../core/wallet/wallet-utils';
import server from './server';
import {sendApiError} from './api-error';

export default class Endpoint {
    constructor(endpoint) {
        this.endpoint = endpoint;
        this.baseURL  = '/api/:nodeID/:nodeSignature/';
    }

    handler() {
        throw new Error('You must to implement the method handler!');
    }

    /**
     * runs the handler: an error it throws is answered as this api's failure
     * (an error in a promise the handler starts is the handler's to answer)
     */
    runHandler(app, req, res) {
        try {
            this.handler(app, req, res);
        }
        catch (e) {
            sendApiError(res, `api ${this.endpoint} failed`, e);
        }
    }

    getNodePublicKey(nodeID) {
        return database.getRepository('node').getNodeAttribute(nodeID, 'node_public_key');
    }

    onRequest(app, permission, req, res) {
        if (permission.require_identity) {
            const {nodeID, nodeSignature} = req.params;
            this.getNodePublicKey(nodeID)
                    .then(publicKey => {
                        if (!publicKey) {
                            return res.status(401).send({
                                api_status : 'fail',
                                api_message: 'unknown node identity'
                            });
                        }
                        else if (!walletUtils.verify(publicKey, nodeSignature, server.nodeID)) {
                            return res.status(401).send({
                                api_status : 'fail',
                                api_message: 'invalid node identity'
                            });
                        }

                        if (permission.private && server.nodeID !== nodeID) {
                            return res.status(401).send({
                                api_status : 'fail',
                                api_message: 'permission denied'
                            });
                        }

                        this.runHandler(app, req, res);
                    })
                    .catch(e => sendApiError(res, 'could not check the node identity', e));
        }
        else {
            this.runHandler(app, req, res);
        }
    }

    register(app, permission) {
        app.post(this.baseURL + this.endpoint, this.onRequest.bind(this, app, permission));
        app.get(this.baseURL + this.endpoint, this.onRequest.bind(this, app, permission));
    }
}
