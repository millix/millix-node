// The shard repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Shard from '../shard';
import {Database} from '../../database';
import console from '../../../core/console';

export default class ShardMysql extends Shard {

    // the shards by the columns given (a node holds a handful: shard is
    // read whole)
    listShard(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM shard', where, orderBy, limit);
        return this.database.query(sql, parameters).catch(err => {
            console.log(err);
            return Promise.reject(err);
        });
    }

    // a shard added; refused when its id is there already
    addShard(shardID, shardName, shardType, schemaName, schemaPath, isRequired, nodeID, shardDate, nodeSignature) {
        return this.database.query('INSERT INTO shard (shard_id, shard_name, shard_type, schema_name, schema_path, is_required, node_id_origin, shard_date, node_signature) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [
            shardID,
            shardName,
            shardType,
            schemaName,
            schemaPath,
            isRequired,
            nodeID,
            shardDate,
            nodeSignature
        ]).then(() => undefined);
    }

    // one shard by the columns given (shard_id: its primary key)
    getShard(where) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM shard', where);
        return this.database.query(sql, parameters).then(rows => rows[0]);
    }

    // whether a shard is required, by shard_id's primary key
    updateShardRequired(shardID, isRequired) {
        return this.database.query('UPDATE shard SET is_required = ? WHERE shard_id = ?', [
            isRequired,
            shardID
        ]).then(() => undefined);
    }
}
