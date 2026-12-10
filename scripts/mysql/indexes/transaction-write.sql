-- The indexes of the transaction repository's writing statements on MySQL
-- (database/repositories/mysql/transaction-write.js and the procedures in
-- scripts/mysql/procedures/transaction.sql), each made from the EXPLAIN of its
-- statement on the explain ledger (200,000 transactions). Run in every
-- database holding transaction tables; a second run passes (an index already
-- there is left as it is).

-- transaction_store_ledger: the inputs that spend a transaction's outputs, the
-- earliest per output (getOutputSpendDate)
CREATE INDEX transaction_input_spent_output ON transaction_input (output_transaction_id, output_position);

-- deleteTransactions and deleteTransaction (transaction_delete_transactions):
-- the parents of a transaction by its id as the child; the same index as the
-- transaction-read lane's (scripts/mysql/indexes/transaction-read.sql)
CREATE INDEX transaction_parent_child ON transaction_parent (transaction_id_child);

-- transaction_expire_transactions_on_shard: the transactions of status 1
-- dated at or before the expiry time
CREATE INDEX transaction_status_date ON `transaction` (`status`, transaction_date);

-- checkup: the invalid inputs (status 3), few on any ledger
CREATE INDEX transaction_input_status ON transaction_input (`status`);
