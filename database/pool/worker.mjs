import {parentPort} from 'worker_threads';
import {performance} from 'perf_hooks';
import sqlite3 from 'sqlite3';
import path from 'path';
import fs from 'fs';
import runTransaction from './run-transaction.cjs';
import sqliteLock from './sqlite-lock.cjs';
import competingInputs from '../repositories/sqlite-competing-inputs.cjs';
import validationQuery from '../repositories/validation-query.cjs';

let database;

// Each worker owns a single connection and runs one job at a time. Reuse
// bytecode for fixed SQL shapes only. Every call binds fresh parameters
// and reads a new SQLite snapshot, including after any competing spend.
const probeBindings = new Map([
    ...validationQuery.sqliteProbes,
    ...Object.values(competingInputs.single).map(sql => [sql, 3]),
    ...Object.values(competingInputs.batch).map(sql => [sql, 2])
]);
const prepared = new Map();

function clearProbes() {
    for (const statement of prepared.values()) {
        statement.finalize();
    }
    prepared.clear();
}

function initializeDB(databaseRootFolder, databaseName, initializeScriptFile) {
    return new Promise((resolve, reject) => {
        if (!fs.existsSync(databaseRootFolder)) {
            fs.mkdirSync(path.join(databaseRootFolder));
        }

        let dbFile = path.join(databaseRootFolder, databaseName);

        let doInitialize = false;
        if (!fs.existsSync(dbFile)) {
            doInitialize = true;
        }

        database = new sqlite3.Database(dbFile, (err) => {
            if (err) {
                return reject(`${err.message} - ${dbFile}`);
            }

            database.configure('busyTimeout', sqliteLock.BUSY_TIMEOUT_MS);
            if (doInitialize) {
                fs.readFile(initializeScriptFile, 'utf8', (err, data) => {
                    if (err) {
                        return reject(`${err.message} - ${dbFile}`);
                    }

                    database.exec(data, (err) => {
                        if (err) {
                            return reject(`${err.message} - ${dbFile}`);
                        }
                        database.run('PRAGMA journal_mode = WAL', () => database.run('PRAGMA synchronous = NORMAL', () => resolve()));
                    });
                });
            } else {
                database.run('PRAGMA journal_mode = WAL', () => database.run('PRAGMA synchronous = NORMAL', () => resolve()));
            }
        });
    });
}

parentPort.on('message', ({
                              type,
                              data
                          }) => {

    if (type === 'init') {
        initializeDB(data.database_folder, data.database_name, data.init_script_file)
                .then(() => parentPort.postMessage({
                    type: 'init_response',
                    initialized: true
                }))
                .catch(e => {
                    throw Error(e)
                });
    } else if (type === 'close') {
        clearProbes();
        // Let sqlite3 finish its native close callback before the caller can
        // exit the process in response to our acknowledgement.
        database.close(err => setImmediate(() => {
            parentPort.postMessage({type: 'close_response', closed: !err, err});
            parentPort.close();
        }));
    } else if (type === 'all' || type === 'get' || type === 'run' || type === 'exec') {
        const {
            sql,
            parameters
        } = data;
        if (prepared.size && /^(?:ATTACH|DETACH)\b/i.test(sql.trimStart())) {
            clearProbes();
        }
        const reusable = type === 'all' && Array.isArray(parameters) && probeBindings.get(sql) === parameters.length;
        const startedAt = performance.now();
        sqliteLock.execute(database, type, sql, parameters, (err, data) => {
            parentPort.postMessage({err, data, workerMs: Math.round(performance.now() - startedAt)});
        }, reusable ? prepared : null);
    } else if (type === 'transaction') {
        runTransaction(database, data.parameters, {deferLock: data.deferLock})
            .then(changes => parentPort.postMessage({data: changes}))
            .catch(err => parentPort.postMessage({err}));
    } else {
        throw Error('execution type not supported');
    }
});
