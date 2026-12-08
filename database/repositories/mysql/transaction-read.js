// The transaction repository's reading methods on MySQL (the
// transaction-read lane). mysql/transaction.js applies this to the SQLite
// repository, so each method written here takes the place of the one it
// inherits.
export default Base => class TransactionReadMysql extends Base {
};
