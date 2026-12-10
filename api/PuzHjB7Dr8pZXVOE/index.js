import Endpoint from '../endpoint';
import database from '../../database/database';
import config from '../../core/config/config';
import {describeBufferPool} from '../../database/mysql/buffer-pool';
import {failure} from '../../core/wallet/ledger-read';


/**
 * api get_database_cache
 */
class _PuzHjB7Dr8pZXVOE extends Endpoint {
    constructor() {
        super('PuzHjB7Dr8pZXVOE');
    }

    /**
     * on mysql: MySQL's cache (innodb_buffer_pool_size) now, the size it is
     * made in (buffer_pool_unit), this machine's memory, what the browser and
     * the node keep of it, the ledger's size on disk (the main and every
     * shard database) and the recommended size with its reason in plain
     * words. memory_total and the recommendation are null when MySQL runs on
     * another machine. on sqlite: {engine: 'sqlite'} only. it reads, and
     * changes nothing (set_database_cache changes the size).
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        if (config.DATABASE_ENGINE !== 'mysql') {
            return res.send({engine: 'sqlite'});
        }
        describeBufferPool(database, config.DATABASE_CONNECTION)
            .then(answer => res.send(answer))
            .catch(e => failure(res, e));
    }
}


export default new _PuzHjB7Dr8pZXVOE();
