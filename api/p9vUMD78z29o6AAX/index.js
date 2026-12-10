import Endpoint from '../endpoint';
import database from '../../database/database';
import config from '../../core/config/config';
import {describeBinaryLog} from '../../database/mysql/binary-log';
import {failure} from '../../core/wallet/ledger-read';


/**
 * api get_database_binary_log
 */
class _p9vUMD78z29o6AAX extends Endpoint {
    constructor() {
        super('p9vUMD78z29o6AAX');
    }

    /**
     * on mysql: whether MySQL keeps a binary log (binary_log), its files'
     * total size and count (null when the node's MySQL user may not see
     * them), how long they are kept (binlog_expire_logs_seconds,
     * binlog_expire_logs_auto_purge) and the recommendation in plain words:
     * turn it off, and what that means. on sqlite: {engine: 'sqlite'} only.
     * it reads, and changes nothing (set_database_binary_log does).
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        if (config.DATABASE_ENGINE !== 'mysql') {
            return res.send({engine: 'sqlite'});
        }
        describeBinaryLog(database.databaseMillix)
            .then(answer => res.send(answer))
            .catch(e => failure(res, e));
    }
}


export default new _p9vUMD78z29o6AAX();
