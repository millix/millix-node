import Endpoint from '../endpoint';
import server from '../server';
import config from '../../core/config/config';
import walletUtils from '../../core/wallet/wallet-utils';
import cloudSync, {PAGE_LIMIT_DEFAULT} from '../../net/cloud-sync';
import {badRequest, failure, parseInteger, requestParameters} from '../../core/wallet/ledger-read';


/**
 * api serve_cloud_sync
 */
class _sRjHuYc0lWsx3Gq5 extends Endpoint {
    constructor() {
        super('sRjHuYc0lWsx3Gq5');
    }

    /**
     * the host of a cloud sync: a page of the shard's hibernated
     * transactions (status 2), as stored (transaction, inputs, outputs,
     * signatures, parents), after the cursor, to a node whose stable payment
     * of CLOUD_SYNC_PRICE to this node's ledger_sync offer address is in
     * this node's ledger. the caller is the node of the url's node id,
     * proved by its signature of this node's id with the node key p4 names.
     * one payment, one sync to the end: an empty page (done) ends it. a
     * refusal answers api_status fail and one sentence (api_message).
     * @param app
     * @param req (p0: payment transaction_id<require>, p1: shard_id<require>,
     *     p2: cursor (a transaction id, the last of the previous page), p3:
     *     record_limit=100 (at most CLOUD_SYNC_PAGE_LIMIT_MAX), p4: the
     *     caller's node public key<require>)
     * @param res
     */
    handler(app, req, res) {
        const parameters = requestParameters(req);
        const {nodeID, nodeSignature} = req.params;
        const limit      = parseInteger(parameters.p3, PAGE_LIMIT_DEFAULT);
        if (!walletUtils.isValidNodeIdentity(nodeID, parameters.p4, server.nodeID, nodeSignature)) {
            return res.status(401).send({
                api_status : 'fail',
                api_message: 'invalid node identity'
            });
        }
        if (typeof parameters.p0 !== 'string' || !parameters.p0 || typeof parameters.p1 !== 'string' || !parameters.p1) {
            return badRequest(res, 'p0<payment transaction_id> and p1<shard_id> are required');
        }
        if (limit === null || limit < 1 || limit > config.CLOUD_SYNC_PAGE_LIMIT_MAX) {
            return badRequest(res, `p3<record_limit> must be a whole number from 1 to ${config.CLOUD_SYNC_PAGE_LIMIT_MAX}`);
        }
        cloudSync.servePage(nodeID, {
            paymentID: parameters.p0,
            shardID  : parameters.p1,
            cursor   : typeof parameters.p2 === 'string' ? parameters.p2 : '',
            limit
        }).then(page => {
            if (page.refused) {
                return res.send({
                    api_status : 'fail',
                    api_message: page.refused,
                    cursor_next: page.cursor_next
                });
            }
            res.send({
                api_status: 'success',
                ...page
            });
        }).catch(e => failure(res, e));
    }
}


export default new _sRjHuYc0lWsx3Gq5();
