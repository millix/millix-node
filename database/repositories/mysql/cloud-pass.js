// The cloud-pass repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import CloudPass from '../cloud-pass';

export default class CloudPassMysql extends CloudPass {
}
