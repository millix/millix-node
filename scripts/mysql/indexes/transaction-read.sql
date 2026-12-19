-- The indexes of the transaction repository's reading statements on MySQL
-- (database/repositories/mysql/transaction-read.js), each made from the
-- EXPLAIN of its statement on the explain ledger (200,000 transactions).
-- Run in every database holding transaction tables; a second run passes
-- (an index already there is left as it is).

-- getSuggestedNetworkFee: MIN and MAX of the fee outputs (output_position -1)
-- read from the two ends of the range
CREATE INDEX transaction_output_fee_range ON transaction_output (output_position, amount);

-- getWalletBalance: one wallet's unspent, not double spent outputs, stable or
-- pending, summed and filtered (NFT, bridge) from the index alone, with only
-- each output's transaction read by its key; getWalletUnstableTransactions, countWalletUnstableTransactions,
-- getTransactionByAddressKeyIdentifier: one wallet's outputs and their
-- transactions (status and shard_id make it enough on its own, also for a
-- wallet holding a large share of the outputs)
CREATE INDEX transaction_output_wallet_balance ON transaction_output (address_key_identifier, is_stable, is_spent, is_double_spend, status, shard_id, amount, address);

-- getAddressBalance: one address's unspent, not double spent outputs, stable
-- or pending; getTransactionByOutputAddress: the transactions paying the
-- address by their output's create_date, from the index alone
CREATE INDEX transaction_output_address_balance ON transaction_output (address, is_stable, is_spent, is_double_spend, create_date);

-- getAllWalletBalance: every wallet's unspent, not double spent outputs,
-- stable or pending, grouped by wallet and summed from the index alone
CREATE INDEX transaction_output_unspent_by_wallet ON transaction_output (is_stable, is_spent, is_double_spend, address_key_identifier, status, amount);

-- getAllAddressBalance: every address's unspent, not double spent outputs,
-- stable or pending, grouped by address and summed from the index alone
CREATE INDEX transaction_output_unspent_by_address ON transaction_output (is_stable, is_spent, is_double_spend, address, status, amount);

-- getTransactionByAddressKeyIdentifier, getProxyCandidates: the inputs a
-- wallet spends, with their shard, from the index alone
CREATE INDEX transaction_input_wallet ON transaction_input (address_key_identifier, status, shard_id);

-- getTransactionsByAddressKeyIdentifier: a wallet's latest inputs and
-- outputs, newest first (row_cursor), read until the limit;
-- listWalletRowSince: a wallet's inputs or outputs after a cursor, in order
CREATE INDEX transaction_input_wallet_cursor ON transaction_input (address_key_identifier, row_cursor);
CREATE INDEX transaction_output_wallet_cursor ON transaction_output (address_key_identifier, row_cursor);

-- listTransactionParentOf (direction 'parent'): a transaction's parent links,
-- from the index alone (the key adds transaction_id_parent), by
-- transaction_parent_child, made in transaction-write.sql

-- listTransactionSpender: the inputs spending a transaction's outputs, by
-- transaction_input_spent_output, made in transaction-write.sql

-- listTransactionFiltered: the transactions by their date or create_date
-- (a range, or the newest first to the limit), and a node's: made by it or
-- proxied by it
CREATE INDEX transaction_create_date ON `transaction` (create_date);
-- by transaction_date: transaction_node_range (transaction_date,
-- node_id_origin, node_id_proxy), made in wallet-reads.sql, whose left part it is
CREATE INDEX transaction_node_origin ON `transaction` (node_id_origin);
CREATE INDEX transaction_node_proxy ON `transaction` (node_id_proxy);

-- getStableTransactionsCount and getPendingTransactionsCount: the stable and
-- unstable transactions counted, by date, then id, status and create_date
CREATE INDEX transaction_unstable_by_date ON `transaction` (is_stable, transaction_date, transaction_id, status, create_date);
-- findUnstableTransaction: the unstable transactions first seen first (create_date,
-- then date and id), their status filtered from the index
CREATE INDEX transaction_unstable_by_seen ON `transaction` (is_stable, create_date, transaction_date, transaction_id, status);

-- getFreeTransactions: the transactions no transaction names as parent
CREATE INDEX transaction_free ON `transaction` (is_parent);

-- listTransactions: a shard's transactions by date (a page, the newest first)
CREATE INDEX transaction_shard_date ON `transaction` (shard_id, transaction_date);

-- getSpendQueueEnd, _readOutputSpendQueuePage (a wallet's page): a wallet's
-- outputs by create_date, then row_cursor
CREATE INDEX transaction_output_wallet_date ON transaction_output (address_key_identifier, create_date, row_cursor);

-- pruneShardZero: the oldest transactions, by date then row_cursor (SQLite's
-- row order), to the prune count
CREATE INDEX transaction_date_cursor ON `transaction` (transaction_date, row_cursor);
