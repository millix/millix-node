import Endpoint from '../endpoint';
import database from '../../database/database';
import config from '../../core/config/config';
import {expireBinaryLog, purgeBinaryLog, turnOffBinaryLog} from '../../database/mysql/binary-log';
import {badRequest, failure, parseInteger, requestParameters} from '../../core/wallet/ledger-read';

const ACTIONS = ['turn_off', 'purge', 'expire'];


/**
 * api set_database_binary_log
 */
class _o3J1BG29TcfvYj8W extends Endpoint {
    constructor() {
        super('o3J1BG29TcfvYj8W');
    }

    /**
     * changes MySQL's binary log, only on the user's choice, one action a
     * call, for the whole MySQL server:
     * turn_off: MySQL 8.4 turns it off only when it starts (skip-log-bin in
     *     its option file, then a restart); the answer says so and nothing
     *     is changed. the node never restarts MySQL.
     * purge: clears the files it holds; answers the size and files before
     *     and after.
     * expire: how long its files are kept (p1 seconds, 0: until cleared),
     *     SET PERSIST, live and kept across restarts; answers the value MySQL
     *     took.
     * when the node's MySQL user lacks the permission, answers that in one
     * sentence and changes nothing.
     * @param app
     * @param req (p0: action<require> turn_off|purge|expire, p1:
     *     binlog_expire_logs_seconds<require for expire>)
     * @param res
     */
    handler(app, req, res) {
        if (config.DATABASE_ENGINE !== 'mysql') {
            return badRequest(res, 'the node keeps its ledger in SQLite, which has no MySQL binary log');
        }
        const parameters = requestParameters(req);
        const action     = parameters.p0;
        if (!ACTIONS.includes(action)) {
            return badRequest(res, `p0<action> is required: ${ACTIONS.join(', ')}`);
        }
        let run;
        if (action === 'expire') {
            const seconds = parseInteger(parameters.p1);
            if (seconds === undefined || seconds === null || seconds < 0) {
                return badRequest(res, 'p1<binlog_expire_logs_seconds> is required for expire, a whole number of seconds (0: kept until cleared)');
            }
            run = expireBinaryLog(database.databaseMillix, seconds);
        }
        else {
            run = action === 'purge' ? purgeBinaryLog(database.databaseMillix) : turnOffBinaryLog(database.databaseMillix);
        }
        run.then(result => {
            if (result.refused) {
                return res.status(403).send({
                    api_status : 'fail',
                    api_message: result.refused
                });
            }
            res.send({
                api_status: 'success',
                engine    : 'mysql',
                action,
                ...result
            });
        }).catch(e => failure(res, e));
    }
}


export default new _o3J1BG29TcfvYj8W();
