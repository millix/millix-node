import Endpoint from '../endpoint';
import server from '../server';
import databaseMove from '../../database/move/move';
import waiting from '../waiting';
import {DATABASE_ENGINE_LIST} from '../../core/config/config';
import {badRequest, isFlag, requestParameters} from '../../core/wallet/ledger-read';
import {parseServer, refused} from '../database-request';


/**
 * api switch_database
 */
class _BuNPbLwE5fIhdfI6 extends Endpoint {
    constructor() {
        super('BuNPbLwE5fIhdfI6');
    }

    /**
     * begins the switch and answers at once: get_database tells how far it
     * is. asked for the engine the node is on, it only notes that the user
     * was asked. while the node's MySQL server does not answer, mysql names
     * where the ledger is now, and sqlite goes on without the server
     * @param app
     * @param req (p0: engine<require>, sqlite or mysql; p1: mysql, as in
     *     check_database_server, the server kept when left out; p2:
     *     while_stopped, copy with the node stopped: for a MySQL user who may
     *     not make triggers)
     * @param res
     */
    handler(app, req, res) {
        const {p0: engine, p1, p2} = requestParameters(req);
        const {mysql, error}       = parseServer(p1);
        if (!DATABASE_ENGINE_LIST.includes(engine)) {
            return badRequest(res, `p0<engine> is required: ${DATABASE_ENGINE_LIST.join(' or ')}`);
        }
        if (error) {
            return badRequest(res, error);
        }
        const begun = waiting.state ? waiting.answer(engine, mysql) : databaseMove.start(engine, mysql, server.nodeID, isFlag(p2));
        begun.then(() => res.send({api_status: 'success'}))
             .catch(e => refused(res, e));
    }
}


export default new _BuNPbLwE5fIhdfI6();
