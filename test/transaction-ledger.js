import {promisify} from 'node:util';
import {SHARD_ZERO_NAME} from '../core/config/config';
import database from '../database/database';
import Address from '../database/repositories/address';
import Normalization from '../database/repositories/normalization';
import Transaction from '../database/repositories/transaction';
import AddressMysql from '../database/repositories/mysql/address';
import NormalizationMysql from '../database/repositories/mysql/normalization';
import TransactionMysql from '../database/repositories/mysql/transaction';
import {isMysql, openTestDatabase} from './database';

// Use the node's real shard routing, address definitions and transaction
// serialization. Only the databases created for this test are visible.
export async function openLedger(t) {
    const connection = await openTestDatabase(t, 'main');
    const address = new (isMysql ? AddressMysql : Address)(connection);
    const normalization = new (isMysql ? NormalizationMysql : Normalization)(connection);
    address.setNormalizationRepository(normalization);
    await Promise.all([normalization.load(), address.loadAddressVersion()]);
    const {shards, repositories} = database;
    t.after(() => Object.assign(database, {shards, repositories}));
    database.repositories = {address, normalization};
    database.shards = {};

    function register(pool, id) {
        pool.shardID = id;
        const repository = new (isMysql ? TransactionMysql : Transaction)(pool);
        repository.setAddressRepository(address);
        repository.setNormalizationRepository(normalization);
        database.shards[id] = {getRepository: () => repository};
        return repository;
    }

    return {
        main     : register(connection, SHARD_ZERO_NAME),
        openShard: async id => register(await openTestDatabase(t, 'shard', {shardZero: connection}), id),
        update   : (sql, id) => isMysql ? connection.query(sql, [id]) : promisify(connection.run).call(connection, sql, [id])
    };
}
