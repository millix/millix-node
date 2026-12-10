// The api repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import API from '../api';
import console from '../../../core/console';

export default class APIMysql extends API {

    // every api, as SQLite's * gives them; the table holds one row an api
    // (some two hundred), read whole by design
    list() {
        return this.database.query('SELECT * FROM api');
    }

    // an api taken out, by api_id's unique key
    removeAPI(apiID) {
        return this.database.query('DELETE FROM api WHERE api_id = ?', [apiID])
                   .then(() => undefined, err => Promise.reject(err.message));
    }

    // an api added; one there already (api_id's unique key) is left as it
    // is, and said so; resolves either way
    addAPI(api) {
        return this.database.query('INSERT INTO api (api_id, name, description, method, version_released, permission, status) VALUES (?, ?, ?, ?, ?, ?, ?)', [
            api.id,
            api.name,
            api.description,
            api.method,
            api.version_released,
            api.permission,
            api.enable
        ]).then(() => undefined, err => {
            err.code === 'ER_DUP_ENTRY' ? console.log(`[database] apis ${api.id} already exits`) : console.error(err.message);
        });
    }
}
