-- The indexes of the transaction repository's reading statements on MySQL
-- (database/repositories/mysql/transaction-read.js), each made from the
-- EXPLAIN of its statement on the explain ledger (200,000 transactions).
-- Run in every database holding transaction tables; a second run passes
-- (an index already there is left as it is).

-- getSuggestedNetworkFee: MIN and MAX of the fee outputs (output_position -1)
-- read from the two ends of the range
CREATE INDEX transaction_output_fee_range ON transaction_output (output_position, amount);

-- getWalletBalance: one wallet's unspent, not double spent outputs, stable or
-- pending
CREATE INDEX transaction_output_wallet_balance ON transaction_output (address_key_identifier, is_stable, is_spent, is_double_spend);

-- getAddressBalance: one address's unspent, not double spent outputs, stable
-- or pending
CREATE INDEX transaction_output_address_balance ON transaction_output (address, is_stable, is_spent, is_double_spend);

-- getAllWalletBalance: every wallet's unspent, not double spent outputs,
-- stable or pending, grouped by wallet and summed from the index alone
CREATE INDEX transaction_output_unspent_by_wallet ON transaction_output (is_stable, is_spent, is_double_spend, address_key_identifier, status, amount);

-- getAllAddressBalance: every address's unspent, not double spent outputs,
-- stable or pending, grouped by address and summed from the index alone
CREATE INDEX transaction_output_unspent_by_address ON transaction_output (is_stable, is_spent, is_double_spend, address, status, amount);
