// The transaction repository's writing methods on MySQL (the
// transaction-write lane). mysql/transaction.js applies this to the SQLite
// repository, so each method written here takes the place of the one it
// inherits.
export default Base => class TransactionWriteMysql extends Base {
};
