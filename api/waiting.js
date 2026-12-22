// What the node answers while its ledger is not open: a switch of the database
// engine is being finished, or the MySQL server the ledger is on does not
// answer. The same address, certificate and key check as the node's API, and
// only its database calls: how far it is, where the server is now, or go on
// without it.
import https from 'https';
import express from 'express';
import bodyParser from 'body-parser';
import cors from 'cors';
import helmet from 'helmet';
import base58 from 'bs58';
import apiConfig from '../core/config/api.json';
import config from '../core/config/config';
import choice from '../core/config/database-choice';
import console from '../core/console';
import walletUtils from '../core/wallet/wallet-utils';
import databaseMove, {DatabaseMove, DatabaseMoveError} from '../database/move/move';
import server from './server';

const CALLS       = ['get_database', 'check_database_server', 'switch_database'];
const ASKED_AGAIN = 5000;
// what a server that comes up, or the user, can put right
const WAITED_FOR  = ['unreachable', 'refused', 'not_allowed', 'no_ledger'];

class Waiting {
    constructor() {
        // why the ledger is not open: {reason, error}, or null
        this.state   = null;
        this.sockets = new Set();
    }

    /**
     * answers while a switch is being finished
     */
    async during(finish) {
        if (!databaseMove.isMoving) {
            return finish();
        }
        await this._listen();
        try {
            await finish();
        }
        finally {
            await this._close();
        }
    }

    /**
     * resolves once the ledger can be opened: at once on SQLite, on MySQL when
     * the server answers and has it
     */
    async untilAnswered() {
        while (config.DATABASE_ENGINE === 'mysql') {
            this.state = await this._ask();
            if (!this.state) {
                break;
            }
            console.log('[api] waiting for the database:', this.state.error);
            await this._listen();
            await new Promise(resolve => {
                this.wake = resolve;
                setTimeout(resolve, ASKED_AGAIN);
            });
        }
        this.state = null;
        await this._close();
    }

    // why the ledger cannot be opened, or null
    async _ask() {
        try {
            const connection = choice.connection('mysql');
            const mark       = await DatabaseMove.markOf(connection);
            // where a switch put the ledger it left a mark: a server without
            // it is another one, or was emptied
            if (choice.kept.mysql && !choice.isFixed && !mark) {
                return {reason: 'no_ledger', error: 'This node\'s ledger is not on the MySQL server that answers.'};
            }
        }
        catch (error) {
            if (error instanceof DatabaseMoveError && WAITED_FOR.includes(error.reason)) {
                return {reason: error.reason, error: error.message};
            }
        }
        return null;
    }

    /**
     * the user's answer while the server does not: mysql, where it is now, or
     * sqlite, to go on without it
     */
    async answer(engine, mysql) {
        if (choice.isFixed) {
            throw new DatabaseMoveError('fixed', 'The database is set where the node is started (MILLIX_DATABASE_ENGINE).');
        }
        if (engine === 'sqlite') {
            await databaseMove.useSqlite();
        }
        else if (mysql) {
            const {holds_ledger: isThere} = await DatabaseMove.check(DatabaseMove.connectionTo(mysql), server.nodeID);
            if (!isThere) {
                throw new DatabaseMoveError('no_ledger', 'This node\'s ledger is not on that MySQL server.');
            }
            choice.setMysql(mysql);
            choice.save();
            choice.apply('mysql');
        }
        this.wake && this.wake();
    }

    async _listen() {
        if (this.server) {
            return;
        }
        let keys;
        try {
            keys = await walletUtils.loadNodeKeyAndCertificate();
        }
        catch (e) {
            return; // a node that never ran has no key to be asked with
        }
        const nodeID    = walletUtils.getNodeIdFromCertificate(keys.certificate_pem, 'pem');
        const publicKey = base58.encode(keys.node_public_key.toBuffer());
        server.nodeID   = nodeID;
        const app       = express();
        app.use(helmet());
        app.use(bodyParser.json({limit: '1mb'}));
        app.use(cors());
        for (const {id} of apiConfig.endpoint_list.filter(api => CALLS.includes(api.name))) {
            const endpoint = require('./' + id + '/index').default;
            app.all(endpoint.baseURL + id, (req, res) => {
                let isNode = false;
                try {
                    isNode = req.params.nodeID === nodeID && walletUtils.verify(publicKey, req.params.nodeSignature, nodeID);
                }
                catch (ignore) {
                }
                if (!isNode) {
                    return res.status(401).send({
                        api_status : 'fail',
                        api_message: 'invalid node identity'
                    });
                }
                endpoint.runHandler(app, req, res);
            });
        }
        app.use((req, res) => res.status(503).send({
            api_status : 'fail',
            api_message: 'the node has not opened its ledger yet'
        }));
        await new Promise(resolve => {
            this.server = https.createServer({
                key      : keys.certificate_private_key_pem,
                cert     : keys.certificate_pem,
                ecdhCurve: 'prime256v1'
            }, app);
            this.server.on('connection', socket => {
                this.sockets.add(socket);
                socket.on('close', () => this.sockets.delete(socket));
            });
            this.server.on('error', error => {
                console.error('[api] waiting for the database:', error.message);
                this.server = null;
                resolve();
            });
            this.server.listen(config.NODE_PORT_API, config.NODE_BIND_IP, resolve);
        });
    }

    // the port is the node's own API's next
    async _close() {
        const listening = this.server;
        this.server     = null;
        if (listening) {
            await new Promise(resolve => {
                listening.close(resolve);
                // answers under way are let out first
                setTimeout(() => this.sockets.forEach(socket => socket.destroy()), 200);
            });
        }
    }
}


export default new Waiting();
