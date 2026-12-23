import Endpoint from '../endpoint';
import databaseMove from '../../database/move/move';
import {refused} from '../database-request';


/**
 * api cancel_database_switch
 */
class _Kh0JwRfD5m65UGye extends Endpoint {
    constructor() {
        super('Kh0JwRfD5m65UGye');
    }

    /**
     * stops the switch under way, or takes away the note of one that failed
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        databaseMove.cancel()
                    .then(() => res.send({api_status: 'success'}))
                    .catch(e => refused(res, e));
    }
}


export default new _Kh0JwRfD5m65UGye();
