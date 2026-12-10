import Endpoint from '../endpoint';
import database from '../../database/database';
import config from '../../core/config/config';
import {setBufferPool} from '../../database/mysql/buffer-pool';
import {badRequest, failure, parseInteger, requestParameters} from '../../core/wallet/ledger-read';


/**
 * api set_database_cache
 */
class _UYB34NHCZfwTzlKF extends Endpoint {
    constructor() {
        super('UYB34NHCZfwTzlKF');
    }

    /**
     * sets MySQL's cache (innodb_buffer_pool_size) to the size given, only
     * when the user asks: SET PERSIST, live with no restart and kept across
     * restarts, for the whole MySQL server. answers the size MySQL took (it
     * rounds to whole buffer_pool_units). when the node's MySQL user may not
     * change it, answers that in one sentence and changes nothing.
     * @param app
     * @param req (p0: innodb_buffer_pool_size<require>, in bytes)
     * @param res
     */
    handler(app, req, res) {
        if (config.DATABASE_ENGINE !== 'mysql') {
            return badRequest(res, 'the node keeps its ledger in SQLite, which has no MySQL cache to set');
        }
        const size = parseInteger(requestParameters(req).p0);
        if (size === undefined || size === null || size < 1) {
            return badRequest(res, 'p0<innodb_buffer_pool_size> is required, a whole number of bytes');
        }
        setBufferPool(database.databaseMillix, size)
            .then(result => {
                if (result.refused) {
                    return res.status(403).send({
                        api_status : 'fail',
                        api_message: result.refused
                    });
                }
                res.send({
                    api_status             : 'success',
                    engine                 : 'mysql',
                    innodb_buffer_pool_size: result.size
                });
            })
            .catch(e => failure(res, e));
    }
}


export default new _UYB34NHCZfwTzlKF();
