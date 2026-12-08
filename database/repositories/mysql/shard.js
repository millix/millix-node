// The shard repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Shard from '../shard';

export default class ShardMysql extends Shard {
}
