// The transaction repository on MySQL: its methods come from
// mysql/transaction-write.js and mysql/transaction-read.js, so two lanes
// write it at once without touching one file. An inherited method sends
// SQLite text and the pool refuses it, naming it.
import Transaction from '../transaction';
import transactionWrite from './transaction-write';
import transactionRead from './transaction-read';

export default class TransactionMysql extends transactionRead(transactionWrite(Transaction)) {
}
