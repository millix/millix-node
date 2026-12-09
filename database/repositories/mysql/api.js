// The api repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import API from '../api';
import console from '../../../core/console';

export default class APIMysql extends API {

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
