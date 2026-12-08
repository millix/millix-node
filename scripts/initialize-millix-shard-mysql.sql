-- initialize-millix-shard-mysql.sql: the shard database of the enterprise (MySQL) version, at the same schema version as
-- initialize-millix-shard-sqlite3.sql. MySQL 8.0.19 or newer. Text is compared byte for byte (utf8mb4_0900_bin), as SQLite does.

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
    KEY idx_transaction_status_is_stable_transaction_date (`status`, is_stable, transaction_date),
    KEY idx_transaction_id_is_stable_is_parent (transaction_id, is_stable, is_parent),
    KEY idx_transaction_date (transaction_date),
    KEY idx_transaction_id_transaction_date (transaction_id, transaction_date),
    KEY idx_transaction_is_parent (is_parent),
    KEY idx_transaction_is_stable_transaction_date (is_stable, transaction_date),
    KEY idx_transaction_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_parent`
(
    transaction_id_child VARCHAR(50) NOT NULL,
    transaction_id_parent VARCHAR(50) NOT NULL,
    shard_id VARCHAR(50) NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (transaction_id_parent, transaction_id_child),
    KEY idx_transaction_parent_transaction_id_child (transaction_id_child),
    KEY idx_transaction_parent_create_date (create_date)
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
    PRIMARY KEY (transaction_id, address_base),
    KEY idx_transaction_signature_address (address_base),
    KEY idx_transaction_signature_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_input`
(
    row_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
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
    UNIQUE KEY uq_transaction_input (transaction_id, input_position),
    KEY idx_transaction_input_status_output_transaction_id (`status`, output_transaction_id),
    KEY idx_transaction_input_address_key_identifier (address_key_identifier),
    KEY idx_transaction_input_address_is_double_spend (address, is_double_spend),
    KEY idx_transaction_input_transaction_id (transaction_id),
    KEY idx_transaction_input_output_transaction_id_output_position (output_transaction_id, output_position),
    KEY idx_transaction_input_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_output`
(
    row_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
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
    UNIQUE KEY uq_transaction_output (transaction_id, output_position),
    -- covering for the balance, spendable outputs and transaction list of a wallet (database/mysql/index-hint.js)
    KEY idx_transaction_output_aki_is_stable_is_spent_status (address_key_identifier, is_stable, is_spent, is_double_spend, `status`, transaction_id, amount, address),
    KEY idx_transaction_output_aki_spent_double_spend_status (address_key_identifier, is_spent, is_double_spend, `status`),
    KEY idx_transaction_output_address_key_identifier_create_date (address_key_identifier, create_date),
    KEY idx_transaction_output_address_is_spent (address, is_spent),
    KEY idx_transaction_output_address_create_date (address, create_date),
    KEY idx_transaction_output_address_stable_spent_double_spend (address, is_stable, is_spent, is_double_spend),
    -- covering for what a transaction moved, by wallet and position (the transaction list of a wallet)
    KEY idx_transaction_output_transaction_id_address_key_identifier (transaction_id, address_key_identifier, output_position, amount),
    KEY idx_transaction_output_transaction_id_is_stable_is_double_spend (transaction_id, is_stable, is_double_spend),
    KEY idx_transaction_output_transaction_id_is_spent (transaction_id, is_spent),
    KEY idx_transaction_output_create_date (create_date),
    KEY idx_transaction_output_output_position (output_position)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_output_attribute`
(
    row_id BIGINT UNSIGNED NOT NULL AUTO_INCREMENT PRIMARY KEY,
    transaction_id VARCHAR(50) NOT NULL,
    attribute_type_id VARCHAR(20) NOT NULL,
    shard_id VARCHAR(50) NOT NULL,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE KEY uq_transaction_output_attribute (transaction_id, attribute_type_id),
    KEY idx_transaction_output_attribute_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `schema_information`
(
    `key` VARCHAR(255) NOT NULL UNIQUE,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_schema_information_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

-- last: a database without this row is made again from the top (every statement above can be run twice)
INSERT IGNORE INTO schema_information (`key`, `value`) VALUES ('version', '29');
