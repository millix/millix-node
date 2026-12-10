PRAGMA foreign_keys= off;

BEGIN TRANSACTION;

-- a wallet's free outputs in amount order, a page at a time (listFreeOutputPage, core/wallet/free-output.js)
CREATE INDEX IF NOT EXISTS idx_transaction_output_free_amount ON transaction_output (address_key_identifier, is_spent, is_stable, is_double_spend, amount, transaction_id, output_position);

UPDATE schema_information SET value = "30" WHERE key = "version";

COMMIT;
