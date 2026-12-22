import Endpoint from '../endpoint';
import databaseMove from '../../database/move/move';
import waiting from '../waiting';
import {failure} from '../../core/wallet/ledger-read';


/**
 * api get_database
 */
class _VR8QJBuBjjzxKW8d extends Endpoint {
    constructor() {
        super('VR8QJBuBjjzxKW8d');
    }

    /**
     * answers the database the node is on (engine, ledger_size), whether that
     * can be changed (is_fixed: it is set where the node is started), whether
     * the user was asked (asked: false at a first run), the MySQL server kept
     * (mysql, without its password), the copy an earlier switch left
     * (old_copy: engine, date, size), a switch under way (move: from, to,
     * stage, rows, done, or reason and error once it failed) and, while the
     * node cannot open its ledger, why (waiting: reason, error)
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        databaseMove.status()
                    .then(status => res.send({
                        api_status: 'success',
                        ...status,
                        waiting   : waiting.state
                    }))
                    .catch(e => failure(res, e));
    }
}


export default new _VR8QJBuBjjzxKW8d();
