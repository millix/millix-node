// The config repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Config from '../config';
import database, {Database} from '../../database';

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

    // a config added under the normalized id (else a new one); refused when
    // its id or name is there already
    addConfig(name, value, type) {
        const id = database.getRepository('normalization').get(name) || Database.generateID(20);
        return this.database.query('INSERT INTO config (config_id, config_name, value, type) VALUES (?, ?, ?, ?)', [
            id,
            name.toLowerCase(),
            value,
            type
        ]).then(() => undefined, () => Promise.reject(undefined));
    }

    // a config's value (and type, when given), by config_name's unique key
    updateConfig(name, value, type) {
        name = name.toLowerCase();
        return this.database.query('UPDATE config SET value = ?' + (type !== undefined ? ', type = ?' : '') + ' WHERE config_name = ?',
            [value].concat(type !== undefined ? [
                type,
                name
            ] : [name])).then(() => undefined, () => undefined);
    }

    // a config's value, by config_id's primary key
    updateConfigByID(configID, value) {
        const {
                  sql,
                  parameters
              } = Database.buildUpdate('UPDATE config', {value}, {config_id: configID});
        return this.database.query(sql, parameters).then(() => undefined, err => Promise.reject(err.message));
    }

    // a config set whole: a row there already under its id or its name takes
    // the id, name, value and type given and starts again (status and
    // create_date anew), as the SQLite repository's replace leaves it
    upsertConfig(configID, configName, value, type) {
        const id = database.getRepository('normalization').get(configName);
        if (id && id !== configID) {
            return Promise.reject(`config_id missmatch. got ${configID} expected ${id}`);
        }

        return this.database.query('INSERT INTO config (config_id, config_name, value, type) VALUES (?, ?, ?, ?) AS new ' +
                                   'ON DUPLICATE KEY UPDATE config_id = new.config_id, config_name = new.config_name, value = new.value, type = new.type, status = DEFAULT(status), create_date = UNIX_TIMESTAMP()', [
            configID,
            configName,
            value,
            type
        ]).then(() => undefined, err => Promise.reject(err.message));
    }

    // the config rows by the columns given, each name in capitals
    list(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM config', where, orderBy, limit);
        return this.database.query(sql, parameters).then(rows => rows.map(named), () => undefined);
    }
}
