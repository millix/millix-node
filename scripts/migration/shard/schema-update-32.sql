PRAGMA foreign_keys= off;

BEGIN TRANSACTION;

-- the unstable transactions first seen first, then by date (findUnstableTransaction): a signed date is the sender's choice
CREATE INDEX IF NOT EXISTS idx_transaction_is_stable_create_date ON `transaction` (is_stable, create_date, transaction_date, transaction_id);

UPDATE schema_information SET value = "32" WHERE key = "version";

COMMIT;
