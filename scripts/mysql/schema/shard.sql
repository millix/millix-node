-- scripts/mysql/schema/shard.sql: every table in MySQL types (InnoDB, utf8mb4_0900_bin) with only its
-- primary and unique keys. Every other index is added by the repository whose statements need it, from EXPLAIN
-- (scripts/mysql/indexes/). Taken from mysql-enterprise's tables, Dec 8 (ticket node-006).

CREATE TABLE IF NOT EXISTS `transaction`
(
    transaction_id VARCHAR(50) NOT NULL PRIMARY KEY,
    shard_id VARCHAR(50) NOT NULL,
    transaction_date BIGINT NOT NULL,
    node_id_origin VARCHAR(34) NOT NULL,
    node_id_proxy VARCHAR(34) NULL,
    `version` VARCHAR(4) NOT NULL DEFAULT '0a0',
    payload_hash VARCHAR(50) NOT NULL,
    stable_date BIGINT NULL,
    is_stable TINYINT NOT NULL DEFAULT 0 CHECK (is_stable = 0 OR is_stable = 1),
    parent_date BIGINT NULL,
    is_parent TINYINT NOT NULL DEFAULT 0 CHECK (is_parent = 0 OR is_parent = 1),
    timeout_date BIGINT NULL,
    is_timeout TINYINT NOT NULL DEFAULT 0 CHECK (is_timeout = 0 OR is_timeout = 1),
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    -- SQLite's row order of the table, which getTransactionByOffset reads
    -- by, filled by import-sqlite.js from rowid in rowid order
    row_cursor BIGINT NOT NULL AUTO_INCREMENT UNIQUE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_parent`
(
    transaction_id_child VARCHAR(50) NOT NULL,
    transaction_id_parent VARCHAR(50) NOT NULL,
    shard_id VARCHAR(50) NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (transaction_id_parent, transaction_id_child)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_signature`
(
    transaction_id VARCHAR(50) NOT NULL,
    shard_id VARCHAR(50) NOT NULL,
    address_base VARCHAR(34) NOT NULL,
    `signature` VARCHAR(88) NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    signer_data MEDIUMTEXT,
    PRIMARY KEY (transaction_id, address_base)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_input`
(
    transaction_id VARCHAR(50) NOT NULL,
    shard_id VARCHAR(50) NOT NULL,
    input_position INT NOT NULL,
    output_transaction_id VARCHAR(50) NULL,
    output_position INT NULL,
    output_shard_id VARCHAR(50) NULL,
    output_transaction_date BIGINT NULL,
    double_spend_date BIGINT NULL,
    is_double_spend TINYINT NULL DEFAULT 0 CHECK (is_double_spend = 0 OR is_double_spend = 1 OR is_double_spend IS NULL),
    address VARCHAR(72) NULL,
    address_key_identifier VARCHAR(34) NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    -- SQLite's rowid, which the API hands out as a cursor (cursor_max,
    -- list_transaction_output_attribute_window, counterparty and spend-queue
    -- cursors), filled by import-sqlite.js from rowid in rowid order
    row_cursor BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
    PRIMARY KEY (transaction_id, input_position)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_output`
(
    transaction_id VARCHAR(50) NOT NULL,
    shard_id VARCHAR(50) NOT NULL,
    output_position INT NOT NULL,
    address VARCHAR(72) NOT NULL,
    address_key_identifier VARCHAR(34) NOT NULL,
    amount BIGINT NOT NULL,
    stable_date BIGINT NULL,
    is_stable TINYINT NOT NULL DEFAULT 0 CHECK (is_stable = 0 OR is_stable = 1),
    spent_date BIGINT NULL,
    is_spent TINYINT NOT NULL DEFAULT 0 CHECK (is_spent = 0 OR is_spent = 1),
    double_spend_date BIGINT NULL,
    is_double_spend TINYINT NOT NULL DEFAULT 0 CHECK (is_double_spend = 0 OR is_double_spend = 1),
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    -- SQLite's rowid, which the API hands out as a cursor (cursor_max,
    -- list_transaction_output_attribute_window, counterparty and spend-queue
    -- cursors), filled by import-sqlite.js from rowid in rowid order
    row_cursor BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
    PRIMARY KEY (transaction_id, output_position)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_output_attribute`
(
    transaction_id VARCHAR(50) NOT NULL,
    attribute_type_id VARCHAR(20) NOT NULL,
    shard_id VARCHAR(50) NOT NULL,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    -- SQLite's rowid, which the API hands out as a cursor (cursor_max,
    -- list_transaction_output_attribute_window, counterparty and spend-queue
    -- cursors), filled by import-sqlite.js from rowid in rowid order
    row_cursor BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
    PRIMARY KEY (transaction_id, attribute_type_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `schema_information`
(
    `key` VARCHAR(255) NOT NULL UNIQUE,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

-- last: a database without this row is made again from the top (every statement above can be run twice)
INSERT IGNORE INTO schema_information (`key`, `value`) VALUES ('version', '29');
