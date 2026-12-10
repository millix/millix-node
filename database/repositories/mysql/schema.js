// The schema repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Schema from '../schema';
import {Database} from '../../database';
import _ from 'lodash';

export default class SchemaMysql extends Schema {

    // the schema's version: its row by key's unique key
    getVersion() {
        return this.database.query('SELECT value FROM schema_information WHERE `key` = ?', ['version'])
                   .then(rows => rows[0].value);
    }

    // one schema_information row by the columns given (key, MySQL's word,
    // named in backticks: key's unique key)
    get(where) {
        const named = where && Object.prototype.hasOwnProperty.call(where, 'key') ? {..._.omit(where, 'key'), '`key`': where.key} : where;
        const {
                  sql,
                  parameters
              }     = Database.buildQuery('SELECT * FROM schema_information', named);
        return this.database.query(sql, parameters).then(rows => rows[0]);
    }
}
