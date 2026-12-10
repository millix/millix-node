-- The indexes of the wallet pages' reads on MySQL (core/wallet/mysql/ledger-read.js,
-- core/wallet/mysql/wallet-page.js), each made from the EXPLAIN of its
-- statement on the explain ledger (200,000 transactions). Run in every
-- database holding transaction tables.

-- outputPaidQuery (list_transaction_output_paid): a wallet's outputs, or one
-- address's of it, the fee output left out or not, read from the index alone
-- (it holds every output column the read gives) and each joined to its
-- transaction by its key: also for a wallet holding most of the outputs,
-- where the optimizer would otherwise read every transaction first
CREATE INDEX transaction_output_paid ON transaction_output (address_key_identifier, address, output_position, amount, is_stable, is_spent, shard_id);

-- nodeTransactionCountQuery (list_node_transaction_count): the transactions
-- of a date range with their nodes, from the index alone
CREATE INDEX transaction_node_range ON `transaction` (transaction_date, node_id_origin, node_id_proxy);

-- listFreeOutputPage (a spend's or an aggregation's outputs,
-- core/wallet/free-output.js): a wallet's free outputs in amount order from
-- where the page before ended, so a page reads only its own rows
CREATE INDEX transaction_output_free_amount ON transaction_output (address_key_identifier, is_spent, is_stable, is_double_spend, amount, transaction_id, output_position);
