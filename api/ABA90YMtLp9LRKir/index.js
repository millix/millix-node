import Endpoint from '../endpoint';
import config from '../../core/config/config';
import cloudSync, {PAGE_LIMIT_DEFAULT, PAGE_MAX_DEFAULT} from '../../net/cloud-sync';
import {badRequest, failure, parseInteger, requestParameters} from '../../core/wallet/ledger-read';


/**
 * api start_cloud_sync
 */
class _ABA90YMtLp9LRKir extends Endpoint {
    constructor() {
        super('ABA90YMtLp9LRKir');
    }

    /**
     * buys a cloud sync from the host of a ledger_sync offer and copies the
     * host's hibernated transactions into this node's shard, on SQLite or
     * MySQL alike: pays the host CLOUD_SYNC_PRICE (100,000,000 MLX) to the
     * address in its offer, once, unless a sync already paid to that host is
     * unfinished; then asks for up to p3 pages, checks each transaction with
     * the node's own verifyTransaction (signatures and hash) and stores it as
     * the host had it (hibernated, stable). a transaction that fails the
     * check is not stored and is named in transaction_invalid_list. answers
     * the progress (payment_transaction_id, shard_id, cursor, page_count,
     * transaction_count, transaction_invalid_list, done) and, when it
     * stopped on a refusal, refused: one plain sentence. asked again, it
     * resumes from the cursor without paying again.
     * @param app
     * @param req (p0: offer_id<require>, p1: shard_id=the genesis shard, p2:
     *     record_limit=100 transactions a page (at most
     *     CLOUD_SYNC_PAGE_LIMIT_MAX), p3: page_max=10 pages this call)
     * @param res
     */
    handler(app, req, res) {
        const parameters = requestParameters(req);
        const limit      = parseInteger(parameters.p2, PAGE_LIMIT_DEFAULT);
        const pageMax    = parseInteger(parameters.p3, PAGE_MAX_DEFAULT);
        if (typeof parameters.p0 !== 'string' || !parameters.p0) {
            return badRequest(res, 'p0<offer_id> is required');
        }
        if (limit === null || limit < 1 || limit > config.CLOUD_SYNC_PAGE_LIMIT_MAX) {
            return badRequest(res, `p2<record_limit> must be a whole number from 1 to ${config.CLOUD_SYNC_PAGE_LIMIT_MAX}`);
        }
        if (pageMax === null || pageMax < 1) {
            return badRequest(res, 'p3<page_max> must be a whole number from 1');
        }
        cloudSync.sync(parameters.p0, {
            shardID: typeof parameters.p1 === 'string' && parameters.p1 ? parameters.p1 : undefined,
            limit,
            pageMax
        }).then(progress => res.send({
            api_status: progress.refused && progress.payment_transaction_id === undefined ? 'fail' : 'success',
            ...progress
        })).catch(e => failure(res, e));
    }
}


export default new _ABA90YMtLp9LRKir();
