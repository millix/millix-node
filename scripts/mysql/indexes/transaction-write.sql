-- The indexes of the transaction repository's writing statements on MySQL
-- (database/repositories/mysql/transaction-write.js and the procedures in
-- scripts/mysql/procedures/transaction.sql), each made from the EXPLAIN of its
-- statement on the explain ledger (200,000 transactions). Run in every
-- database holding transaction tables; a second run passes (an index already
-- there is left as it is).

-- transaction_store_ledger: the inputs that spend a transaction's outputs, the
-- earliest per output (getOutputSpendDate)
CREATE INDEX transaction_input_spent_output ON transaction_input (output_transaction_id, output_position);
