// The one place that knows which database engine the node runs on
// (config.DATABASE_ENGINE): 'sqlite', the normal version, keeps the ledger in
// files in the data folder; 'mysql', the enterprise version, keeps it on a
// MySQL server. Both give the repositories the same pool: all, get, run,
// exec, runTransaction, serialize, close.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import config from '../core/config/config';
import {Pool as SqlitePool} from './pool/pool';
import {Pool as MysqlPool} from './mysql/pool';

export function isMysql() {
    return config.DATABASE_ENGINE === 'mysql';
}

/**
 * the name of the node's main MySQL database (shard zero)
 */
export function mainDatabaseName(connection = config.DATABASE_CONNECTION) {
    return connection.DATABASE || (config.MODE_TEST_NETWORK ? connection.DATABASE_TEST_NETWORK : connection.DATABASE_MAIN_NETWORK);
}

/**
 * the name of a shard's MySQL database. a shard's id is case sensitive and
 * a MySQL database's name need not be (it is a folder's name on the
 * server), so the name is made from a hash of the id.
 */
export function shardDatabaseName(shardID, connection) {
    return `${mainDatabaseName(connection)}_shard_${crypto.createHash('sha256').update(String(shardID)).digest('hex').substring(0, 24)}`;
}

export function jobEngineDatabaseName(connection) {
    return `${mainDatabaseName(connection)}_job_engine`;
}

export function readPasswordFile(connection = config.DATABASE_CONNECTION) {
    if (connection.PASSWORD_FILE && !connection.PASSWORD) {
        connection.PASSWORD = fs.readFileSync(connection.PASSWORD_FILE, 'utf8').replace(/\r?\n$/, '');
    }
}

function ensureFolder(folder) {
    if (!fs.existsSync(folder)) {
        fs.mkdirSync(folder, {recursive: true});
    }
}

/**
 * the main database (shard zero)
 */
export function createMillixPool(databaseRootFolder) {
    const connection = config.DATABASE_CONNECTION;
    if (!isMysql()) {
        return new SqlitePool(databaseRootFolder, connection.FILENAME_MILLIX, connection.SCRIPT_INIT_MILLIX);
    }
    readPasswordFile();
    // the keys and the work queues stay in the data folder
    ensureFolder(databaseRootFolder);
    return new MysqlPool(connection, mainDatabaseName(), connection.SCRIPT_INIT_MILLIX, {
        procedureScriptFile: connection.SCRIPT_PROCEDURE,
        procedureVersion   : connection.PROCEDURE_VERSION
    });
}

export function createJobEnginePool(databaseRootFolder) {
    const connection = config.DATABASE_CONNECTION;
    if (!isMysql()) {
        return new SqlitePool(databaseRootFolder, connection.FILENAME_JOB_ENGINE, connection.SCRIPT_INIT_MILLIX_JOB_ENGINE, 1);
    }
    readPasswordFile();
    return new MysqlPool(connection, jobEngineDatabaseName(), connection.SCRIPT_INIT_MILLIX_JOB_ENGINE, {size: 2});
}

/**
 * a shard's database: on sqlite the file databaseFile names, on mysql the
 * database named after the shard's id
 */
export function createShardPool(databaseFile, shardID) {
    const connection = config.DATABASE_CONNECTION;
    if (!isMysql()) {
        return new SqlitePool(path.dirname(databaseFile), path.basename(databaseFile), connection.SCRIPT_INIT_MILLIX_SHARD);
    }
    readPasswordFile();
    return new MysqlPool(connection, shardDatabaseName(shardID), connection.SCRIPT_INIT_MILLIX_SHARD, {
        shardZero          : mainDatabaseName(),
        procedureScriptFile: connection.SCRIPT_PROCEDURE,
        procedureVersion   : connection.PROCEDURE_VERSION
    });
}
