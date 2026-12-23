import Endpoint from '../endpoint';
import server from '../server';
import {DatabaseMove} from '../../database/move/move';
import {badRequest, requestParameters} from '../../core/wallet/ledger-read';
import {parseServer, refused} from '../database-request';


/**
 * api check_database_server
 */
class _EGRJNEFMsLzNq87h extends Endpoint {
    constructor() {
        super('EGRJNEFMsLzNq87h');
    }

    /**
     * answers the server's version, the main database's name there and
     * whether it holds this node's own ledger (holds_ledger: a switch goes
     * back to it as it is); or, with api_status fail, the reason (unreachable,
     * refused, not_allowed, version, taken) and a sentence that says it
     * @param app
     * @param req (p0: mysql<require> {host, port, socket, user, password, database, ssl, ssl_ca};
     *     a password left out is the one kept)
     * @param res
     */
    handler(app, req, res) {
        const {mysql, error} = parseServer(requestParameters(req).p0);
        if (error || !mysql) {
            return badRequest(res, error || 'p0<mysql> is required');
        }
        DatabaseMove.check(DatabaseMove.connectionTo(mysql), server.nodeID)
                    .then(result => res.send({
                        api_status: 'success',
                        ...result
                    }))
                    .catch(e => refused(res, e));
    }
}


export default new _EGRJNEFMsLzNq87h();
