// The normalization repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Normalization from '../normalization';

export default class NormalizationMysql extends Normalization {

    // every normalized name and its id, kept both ways (normalization is a
    // small fixed list: read whole)
    load() {
        return this.database.query('SELECT normalization_id, normalization_name FROM normalization')
                   .then(rows => {
                       rows.forEach(row => {
                           this.entries[row.normalization_name] = row.normalization_id;
                           this.types[row.normalization_id]     = row.normalization_name;
                       });
                   }, err => Promise.reject(err.message));
    }
}
