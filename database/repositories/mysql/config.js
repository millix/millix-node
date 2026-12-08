// The config repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Config from '../config';
import {Database} from '../../database';

// a row as the node reads it: its name in capitals
function named(row) {
    if (row) {
        row['config_name'] = row['config_name'].toUpperCase();
    }
    return row;
}

export default class ConfigMysql extends Config {

    // every config row deleted (every row by its nature)
    deleteAll() {
        return this.database.query('DELETE FROM config').then(() => undefined, () => undefined);
    }

    // one config by its name: config_name's unique key
    getConfig(name) {
        return this.database.query('SELECT * FROM config WHERE config_name = ?', [name.toLowerCase()])
                   .then(rows => named(rows[0]), () => undefined);
    }

    // one config by the columns given (config_id or config_name: each one's
    // key)
    get(where) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM config', where);
        return this.database.query(sql, parameters).then(rows => named(rows[0]), () => undefined);
    }
}
