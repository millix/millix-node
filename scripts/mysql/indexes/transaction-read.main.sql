-- The indexes of the transaction repository's reading statements on tables
-- only the main database holds (database/repositories/mysql/transaction-read.js).
-- Loaded into the main database only, never into a shard's: the loader
-- (Database.mysqlScripts) gives a shard only its listed files, and every
-- other indexes file to the main database.

-- getProxyCandidates: the addresses holding an attribute of one type (the
-- proxy key), read by the type from the index alone; status after
-- address_base so the read is by the type (a range on status <> 3 would
-- make it a scan of the whole index)
CREATE INDEX address_attribute_type ON address_attribute (address_attribute_type_id, address_base, status);
