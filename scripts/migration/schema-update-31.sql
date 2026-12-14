PRAGMA foreign_keys= off;

BEGIN TRANSACTION;

-- the old node_id column of each escrow and tangled cloud table a first
-- version of migrations 24 to 28 made, renamed by schema-update-31.js
?rename

UPDATE schema_information SET value = "31" WHERE key = "version";

COMMIT;
