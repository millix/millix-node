import Endpoint from '../endpoint';
import server from '../server';
import databaseMove from '../../database/move/move';
import {refused} from '../database-request';


/**
 * api delete_database_copy
 */
class _lElx5PURXq3UrqI3 extends Endpoint {
    constructor() {
        super('lElx5PURXq3UrqI3');
    }

    /**
     * deletes the old copy
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        databaseMove.deleteOldCopy(server.nodeID)
                    .then(() => res.send({api_status: 'success'}))
                    .catch(e => refused(res, e));
    }
}


export default new _lElx5PURXq3UrqI3();
