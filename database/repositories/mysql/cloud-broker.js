// The cloud-broker repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import CloudBroker from '../cloud-broker';

export default class CloudBrokerMysql extends CloudBroker {
}
