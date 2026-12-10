-- scripts/mysql/schema/main.sql: every table in MySQL types (InnoDB, utf8mb4_0900_bin) with only its
-- primary and unique keys. Every other index is added by the repository whose statements need it, from EXPLAIN
-- (scripts/mysql/indexes/). Taken from mysql-enterprise's tables, Dec 8 (ticket node-005).

CREATE TABLE IF NOT EXISTS `wallet`
(
    wallet_id VARCHAR(44) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(wallet_id) <= 44),
    wallet_name VARCHAR(20) NULL CHECK (CHAR_LENGTH(wallet_name) <= 20),
    `account` INT NOT NULL DEFAULT 0 CHECK (CHAR_LENGTH(`account`) <= 3),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `keychain`
(
    address_base VARCHAR(34) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(address_base) <= 34),
    address_position BIGINT NOT NULL CHECK (CHAR_LENGTH(address_position) <= 10),
    wallet_id VARCHAR(44) NOT NULL CHECK (CHAR_LENGTH(wallet_id) <= 44),
    is_change TINYINT NOT NULL CHECK (is_change = 0 OR is_change=1),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    UNIQUE (wallet_id, is_change, address_position)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `keychain_address`
(
    address VARCHAR(72) NOT NULL CHECK (CHAR_LENGTH(address) <= 72),
    address_base VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_base) <= 34),
    address_version VARCHAR(4) NOT NULL CHECK (CHAR_LENGTH(address_version) <= 4),
    address_key_identifier VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    PRIMARY KEY (address_base, address_version, address_key_identifier)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `address`
(
    address VARCHAR(72) NOT NULL CHECK (CHAR_LENGTH(address) <= 72),
    address_base VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_base) <= 34),
    address_version VARCHAR(4) NOT NULL CHECK (CHAR_LENGTH(address_version) <= 4),
    address_key_identifier VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    PRIMARY KEY (address_base, address_version, address_key_identifier)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `address_attribute`
(
    address_base VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_base) <= 34),
    address_attribute_type_id VARCHAR(20) NOT NULL CHECK (CHAR_LENGTH(address_attribute_type_id) <= 20),
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    PRIMARY KEY (address_base, address_attribute_type_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `address_attribute_type`
(
    address_attribute_type_id VARCHAR(20) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(address_attribute_type_id) <= 20),
    attribute_type VARCHAR(255) NOT NULL UNIQUE CHECK (CHAR_LENGTH(attribute_type) <= 255),
    `status` INT NOT NULL DEFAULT 0 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction`
(
    transaction_id VARCHAR(50) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(transaction_id) <= 50),
    shard_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(shard_id) <= 50),
    transaction_date BIGINT NOT NULL CHECK (CHAR_LENGTH(transaction_date) <= 10),
    node_id_origin VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(node_id_origin) <= 34),
    node_id_proxy VARCHAR(34) NULL CHECK (CHAR_LENGTH(node_id_proxy) <= 34),
    `version` VARCHAR(4) NOT NULL DEFAULT '0a0' CHECK (CHAR_LENGTH(`version`) <= 4),
    payload_hash VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(payload_hash) <= 50),
    stable_date BIGINT NULL CHECK (CHAR_LENGTH(stable_date) <= 10),
    is_stable TINYINT NOT NULL DEFAULT 0 CHECK (is_stable = 0 OR is_stable = 1),
    parent_date BIGINT NULL CHECK (CHAR_LENGTH(parent_date) <= 10),
    is_parent TINYINT NOT NULL DEFAULT 0 CHECK (is_parent = 0 OR is_parent = 1),
    timeout_date BIGINT NULL CHECK (CHAR_LENGTH(timeout_date) <= 10),
    is_timeout TINYINT NOT NULL DEFAULT 0 CHECK (is_timeout = 0 OR is_timeout = 1),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    -- SQLite's row order of the table, which getTransactionByOffset reads
    -- by, filled by import-sqlite.js from rowid in rowid order
    row_cursor BIGINT NOT NULL AUTO_INCREMENT UNIQUE
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_parent`
(
    transaction_id_child VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(transaction_id_child) <= 50),
    transaction_id_parent VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(transaction_id_parent) <= 50),
    shard_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(shard_id) <= 50),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    PRIMARY KEY (transaction_id_parent, transaction_id_child)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_signature`
(
    transaction_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(transaction_id) <= 50),
    shard_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(shard_id) <= 50),
    address_base VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_base) <= 34),
    `signature` VARCHAR(88) NOT NULL CHECK (CHAR_LENGTH(`signature`) <= 88),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    signer_data MEDIUMTEXT,
    PRIMARY KEY (transaction_id, address_base)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_input`
(
    transaction_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(transaction_id) <= 50),
    shard_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(shard_id) <= 50),
    input_position INT NOT NULL CHECK (CHAR_LENGTH(input_position) <= 3),
    output_transaction_id VARCHAR(50) NULL CHECK (CHAR_LENGTH(output_transaction_id) <= 50),
    output_position INT NULL CHECK (CHAR_LENGTH(output_position) <= 3),
    output_shard_id VARCHAR(50) NULL CHECK (CHAR_LENGTH(output_shard_id) <= 50),
    output_transaction_date BIGINT NULL CHECK (CHAR_LENGTH(output_transaction_date) <= 10),
    double_spend_date BIGINT NULL CHECK (CHAR_LENGTH(double_spend_date) <= 10),
    is_double_spend TINYINT NULL DEFAULT 0 CHECK (is_double_spend = 0 OR is_double_spend = 1 OR is_double_spend IS NULL),
    address VARCHAR(72) NULL CHECK (CHAR_LENGTH(address) <= 72),
    address_key_identifier VARCHAR(34) NULL CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    -- SQLite's rowid, which the API hands out as a cursor (cursor_max,
    -- list_transaction_output_attribute_window, counterparty and spend-queue
    -- cursors), filled by import-sqlite.js from rowid in rowid order
    row_cursor BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
    PRIMARY KEY (transaction_id, input_position)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_output`
(
    transaction_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(transaction_id) <= 50),
    shard_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(shard_id) <= 50),
    output_position INT NOT NULL CHECK (CHAR_LENGTH(output_position) <= 3),
    address VARCHAR(72) NOT NULL CHECK (CHAR_LENGTH(address) <= 72),
    address_key_identifier VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    amount BIGINT NOT NULL,
    stable_date BIGINT NULL CHECK (CHAR_LENGTH(stable_date) <= 10),
    is_stable TINYINT NOT NULL DEFAULT 0 CHECK (is_stable = 0 OR is_stable = 1),
    spent_date BIGINT NULL CHECK (CHAR_LENGTH(spent_date) <= 10),
    is_spent TINYINT NOT NULL DEFAULT 0 CHECK (is_spent = 0 OR is_spent = 1),
    double_spend_date BIGINT NULL CHECK (CHAR_LENGTH(double_spend_date) <= 10),
    is_double_spend TINYINT NOT NULL DEFAULT 0 CHECK (is_double_spend = 0 OR is_double_spend = 1),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    -- SQLite's rowid, which the API hands out as a cursor (cursor_max,
    -- list_transaction_output_attribute_window, counterparty and spend-queue
    -- cursors), filled by import-sqlite.js from rowid in rowid order
    row_cursor BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
    PRIMARY KEY (transaction_id, output_position)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_output_attribute`
(
    transaction_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(transaction_id) <= 50),
    attribute_type_id VARCHAR(20) NOT NULL CHECK (CHAR_LENGTH(attribute_type_id) <= 20),
    shard_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(shard_id) <= 50),
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    -- SQLite's rowid, which the API hands out as a cursor (cursor_max,
    -- list_transaction_output_attribute_window, counterparty and spend-queue
    -- cursors), filled by import-sqlite.js from rowid in rowid order
    row_cursor BIGINT NOT NULL AUTO_INCREMENT UNIQUE,
    PRIMARY KEY (transaction_id, attribute_type_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `transaction_output_attribute_type`
(
    attribute_type_id VARCHAR(20) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(attribute_type_id) <= 20),
    attribute_type VARCHAR(255) NOT NULL UNIQUE CHECK (CHAR_LENGTH(attribute_type) <= 255),
    `status` INT NOT NULL DEFAULT 0 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `node`
(
    node_id VARCHAR(34) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(node_id) <= 34),
    node_prefix VARCHAR(10) NOT NULL CHECK (CHAR_LENGTH(node_prefix) <= 10),
    node_address VARCHAR(45) NOT NULL CHECK (CHAR_LENGTH(node_address) <= 45),
    node_port BIGINT NOT NULL CHECK (CHAR_LENGTH(node_port) <= 10),
    node_port_api BIGINT NOT NULL CHECK (CHAR_LENGTH(node_port_api) <= 10),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    update_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(update_date) <= 10),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `node_attribute`
(
    node_id VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(node_id) <= 34),
    attribute_type_id VARCHAR(20) NOT NULL CHECK (CHAR_LENGTH(attribute_type_id) <= 20),
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    PRIMARY KEY (node_id, attribute_type_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `node_attribute_type`
(
    attribute_type_id VARCHAR(20) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(attribute_type_id) <= 20),
    attribute_type VARCHAR(255) NOT NULL UNIQUE,
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_offer`
(
    offer_id VARCHAR(50) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(offer_id) <= 50),
    address_key_identifier VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    `service` VARCHAR(32) NOT NULL CHECK (CHAR_LENGTH(`service`) <= 32),
    `country` VARCHAR(2) NOT NULL CHECK (CHAR_LENGTH(`country`) = 2),
    `city` MEDIUMTEXT NULL,
    publish_date BIGINT NOT NULL CHECK (CHAR_LENGTH(publish_date) <= 10),
    end_date BIGINT NOT NULL CHECK (CHAR_LENGTH(end_date) <= 10),
    `offer` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    UNIQUE KEY idx_cloud_offer_address_key_identifier_service (address_key_identifier, `service`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `escrow`
(
    escrow_address VARCHAR(72) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(escrow_address) <= 72),
    address_base VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_base) <= 34),
    `role` VARCHAR(5) NOT NULL CHECK (`role` IN ('payer', 'payee')),
    payee_key_identifier VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(payee_key_identifier) <= 34),
    `terms` MEDIUMTEXT NOT NULL,
    funding_transaction_id VARCHAR(50) NULL CHECK (CHAR_LENGTH(funding_transaction_id) <= 50),
    `receipt` MEDIUMTEXT NULL,
    receipt_signature MEDIUMTEXT NULL,
    receipt_total_bytes BIGINT NOT NULL DEFAULT 0,
    receipt_sequence BIGINT NOT NULL DEFAULT 0,
    unlock_date BIGINT NOT NULL CHECK (CHAR_LENGTH(unlock_date) <= 10),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_certificate`
(
    certificate_id VARCHAR(50) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(certificate_id) <= 50),
    funding_transaction_id VARCHAR(50) NOT NULL UNIQUE CHECK (CHAR_LENGTH(funding_transaction_id) <= 50),
    holder_public_key VARCHAR(45) NOT NULL CHECK (CHAR_LENGTH(holder_public_key) <= 45),
    `certificate` MEDIUMTEXT NOT NULL,
    piece_issued_count BIGINT NOT NULL DEFAULT 0,
    end_date BIGINT NOT NULL CHECK (CHAR_LENGTH(end_date) <= 10),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    is_trial TINYINT NOT NULL DEFAULT 0 CHECK (is_trial IN (0, 1)),
    payment_amount BIGINT NULL
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_receipt`
(
    certificate_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(certificate_id) <= 50),
    address_key_identifier VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    piece_index BIGINT NOT NULL,
    total_bytes BIGINT NOT NULL,
    `sequence` BIGINT NOT NULL,
    `receipt` MEDIUMTEXT NOT NULL,
    receipt_signature MEDIUMTEXT NOT NULL,
    first_receipt_date BIGINT NOT NULL CHECK (CHAR_LENGTH(first_receipt_date) <= 10),
    update_date BIGINT NOT NULL CHECK (CHAR_LENGTH(update_date) <= 10),
    PRIMARY KEY (certificate_id, address_key_identifier)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_host`
(
    address_key_identifier VARCHAR(34) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    payout_address VARCHAR(72) NOT NULL CHECK (CHAR_LENGTH(payout_address) <= 72),
    amount_paid BIGINT NOT NULL DEFAULT 0,
    update_date BIGINT NOT NULL CHECK (CHAR_LENGTH(update_date) <= 10),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    amount_paid_trial BIGINT NOT NULL DEFAULT 0
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_payout`
(
    transaction_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(transaction_id) <= 50),
    address_key_identifier VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    amount BIGINT NOT NULL,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    amount_trial BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (transaction_id, address_key_identifier)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_trial_block`
(
    address_key_identifier VARCHAR(34) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_pass`
(
    pass_id VARCHAR(32) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(pass_id) <= 32),
    broker_address VARCHAR(72) NOT NULL CHECK (CHAR_LENGTH(broker_address) <= 72),
    holder_public_key VARCHAR(45) NOT NULL CHECK (CHAR_LENGTH(holder_public_key) <= 45),
    funding_transaction_id VARCHAR(50) NULL CHECK (CHAR_LENGTH(funding_transaction_id) <= 50),
    certificate_id VARCHAR(50) NULL UNIQUE CHECK (CHAR_LENGTH(certificate_id) <= 50),
    `certificate` MEDIUMTEXT NULL,
    piece_list MEDIUMTEXT NOT NULL DEFAULT ('[]'),
    `status` VARCHAR(10) NOT NULL CHECK (CHAR_LENGTH(`status`) <= 10),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_vpn_certificate`
(
    certificate_id VARCHAR(50) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(certificate_id) <= 50),
    broker_address VARCHAR(72) NOT NULL CHECK (CHAR_LENGTH(broker_address) <= 72),
    `certificate` MEDIUMTEXT NOT NULL,
    piece_index_list MEDIUMTEXT NOT NULL DEFAULT ('[]'),
    `receipt` MEDIUMTEXT NULL,
    receipt_signature MEDIUMTEXT NULL,
    receipt_total_bytes BIGINT NOT NULL DEFAULT 0,
    receipt_sequence BIGINT NOT NULL DEFAULT 0,
    reported_sequence BIGINT NOT NULL DEFAULT 0,
    end_date BIGINT NOT NULL CHECK (CHAR_LENGTH(end_date) <= 10),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_notice`
(
    notice_id VARCHAR(50) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(notice_id) <= 50),
    notice_type VARCHAR(6) NOT NULL CHECK (notice_type IN ('user', 'domain')),
    address_key_identifier VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    `subject` VARCHAR(300) NOT NULL CHECK (CHAR_LENGTH(`subject`) <= 300),
    `notice` MEDIUMTEXT NOT NULL,
    anchor_transaction_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(anchor_transaction_id) <= 50),
    anchor_date BIGINT NULL CHECK (anchor_date IS NULL OR CHAR_LENGTH(anchor_date) <= 10),
    `status` INT NOT NULL DEFAULT 0 CHECK (CHAR_LENGTH(`status`) <= 3),
    end_date BIGINT NOT NULL CHECK (CHAR_LENGTH(end_date) <= 10),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_host`
(
    address_key_identifier VARCHAR(34) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(address_key_identifier) <= 34),
    first_offer_date BIGINT NOT NULL CHECK (CHAR_LENGTH(first_offer_date) <= 10),
    last_offer_date BIGINT NOT NULL CHECK (CHAR_LENGTH(last_offer_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `config`
(
    config_id VARCHAR(20) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(config_id) <= 20),
    config_name VARCHAR(255) NOT NULL UNIQUE,
    `value` MEDIUMTEXT NOT NULL,
    `type` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `schema_information`
(
    `key` VARCHAR(255) NOT NULL UNIQUE,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `address_version`
(
    `version` VARCHAR(4) NOT NULL UNIQUE CHECK (CHAR_LENGTH(`version`) <= 4),
    is_main_network TINYINT NOT NULL DEFAULT 1 CHECK (is_main_network = 0 OR is_main_network = 1),
    regex_pattern MEDIUMTEXT NOT NULL,
    is_default TINYINT NOT NULL DEFAULT 0 CHECK (is_default = 0 OR is_default = 1),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `api`
(
    api_id VARCHAR(16) NOT NULL UNIQUE CHECK (CHAR_LENGTH(api_id) <= 16),
    `name` VARCHAR(255) NOT NULL CHECK (CHAR_LENGTH(`name`) <= 255),
    `description` VARCHAR(1024) NOT NULL CHECK (CHAR_LENGTH(`description`) <= 1024),
    `method` VARCHAR(10) NOT NULL CHECK (CHAR_LENGTH(`method`) <= 10),
    version_released VARCHAR(10) NOT NULL CHECK (CHAR_LENGTH(version_released) <= 10),
    version_deprecated VARCHAR(10) NULL CHECK (CHAR_LENGTH(version_deprecated) <= 10),
    version_removed VARCHAR(10) NULL CHECK (CHAR_LENGTH(version_removed) <= 10),
    `permission` MEDIUMTEXT NOT NULL DEFAULT ('true'),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `shard`
(
    shard_id VARCHAR(50) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(shard_id) <= 50),
    shard_name VARCHAR(255) NOT NULL CHECK (CHAR_LENGTH(shard_name) <= 255),
    shard_type VARCHAR(255) NOT NULL CHECK (CHAR_LENGTH(shard_type) <= 255),
    schema_name VARCHAR(255) NOT NULL CHECK (CHAR_LENGTH(schema_name) <= 255),
    schema_path VARCHAR(1024) NOT NULL CHECK (CHAR_LENGTH(schema_path) <= 1024),
    is_required TINYINT NOT NULL DEFAULT 1 CHECK (is_required = 0 OR is_required = 1),
    record_count BIGINT NOT NULL DEFAULT 0 CHECK (CHAR_LENGTH(record_count) <= 3),
    disk_size BIGINT NOT NULL DEFAULT 0 CHECK (CHAR_LENGTH(disk_size) <= 3),
    node_id_origin VARCHAR(34) NOT NULL CHECK (CHAR_LENGTH(node_id_origin) <= 34),
    shard_date BIGINT NOT NULL CHECK (CHAR_LENGTH(shard_date) <= 10),
    node_signature VARCHAR(88) NOT NULL CHECK (CHAR_LENGTH(node_signature) <= 88),
    update_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(update_date) <= 10),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `shard_attribute_type`
(
    attribute_type_id VARCHAR(20) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(attribute_type_id) <= 20),
    attribute_type VARCHAR(255) NOT NULL CHECK (CHAR_LENGTH(attribute_type) <= 255),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `shard_attribute`
(
    shard_id VARCHAR(50) NOT NULL CHECK (CHAR_LENGTH(shard_id) <= 50),
    attribute_type_id VARCHAR(20) NOT NULL CHECK (CHAR_LENGTH(attribute_type_id) <= 20),
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10),
    PRIMARY KEY (shard_id, attribute_type_id)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `normalization`
(
    normalization_id VARCHAR(20) NOT NULL PRIMARY KEY CHECK (CHAR_LENGTH(normalization_id) <= 20),
    normalization_name VARCHAR(255) NOT NULL UNIQUE CHECK (CHAR_LENGTH(normalization_name) <= 255),
    `status` INT NOT NULL DEFAULT 1 CHECK (CHAR_LENGTH(`status`) <= 3),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()) CHECK (CHAR_LENGTH(create_date) <= 10)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

INSERT IGNORE INTO address_version(version, is_main_network, is_default, regex_pattern)
VALUES ('0a0', 1, 1, '(?<address>.*)(?<version>0a0)(?<identifier>.*)'),
       ('0b0', 1, 0, '(?<address>.*)(?<version>0b0)(?<identifier>.*)'),
       ('0c0', 1, 0, '(?<address>.*)(?<version>0c0)(?<identifier>.*)'),
       ('lal', 0, 1, '(?<address>.*)(?<version>lal)(?<identifier>.*)'),
       ('la0l', 0, 1, '(?<address>.*)(?<version>la0l)(?<identifier>.*)'),
       ('lb0l', 0, 0, '(?<address>.*)(?<version>lb0l)(?<identifier>.*)'),
       ('lcl', 0, 0, '(?<address>.*)(?<version>lcl)(?<identifier>.*)'),
       ('0d0', 1, 0, '(?<address>.*)(?<version>0d0)(?<identifier>.*)'),
       ('ldl', 0, 0, '(?<address>.*)(?<version>ldl)(?<identifier>.*)'),
       ('0e0', 1, 0, '(?<address>.*)(?<version>0e0)(?<identifier>.*)'),
       ('lel', 0, 0, '(?<address>.*)(?<version>lel)(?<identifier>.*)');

INSERT IGNORE INTO normalization (normalization_name, normalization_id)
VALUES ('mode_debug', 'AK5rcMMbWw5xIfXVdRVL'),
       ('mode_test_network', 'mHUyg4ZLca4mt7umomEW'),
       ('node_port', 'A4FpnTLmqGSH7nvU9j4x'),
       ('node_port_api', '3rCLWGPWIhqgnjWp5EtV'),
       ('node_host', 'yIarmjiV0B7KgefJI5Kr'),
       ('websocket_protocol', '72lDSYwxagTBZz3ZFxI4'),
       ('rpc_interface', 'CIn93tK47ywajdrlsYxv'),
       ('node_public', '9NUpixQHFRL0Ij6vz1lA'),
       ('node_initial_list_main_network', 'TwWXH3VSHGRhCdRC64Y5'),
       ('node_initial_list_test_network', 'ljXQvhkeXv8dyUCmcGMF'),
       ('node_initial_list', '5aYWBvK3RlMMlM2SHjbO'),
       ('consensus_round_node_count', 'BCtRYOLJ82Zou0HbGwbE'),
       ('consensus_round_validation_required', '5dZrGlCiE7fhZwWplVgv'),
       ('consensus_round_validation_max', '8iM6bSsJ4XGknV6kUtVM'),
       ('consensus_round_not_found_max', 'TcsDuXPzfOCSSAHsNW6U'),
       ('consensus_round_double_spend_max', '6kxA1HYsXx4fYEsJDWZr'),
       ('consensus_validation_depth_max', '0i9B8K4WrfZlBO9xzdMM'),
       ('consensus_validation_request_depth_max', 'Zzh8JnPGTOsi9ZaJHFng'),
       ('consensus_validation_wait_time_max', 'DBvU4CSipttmG9SCn1Lo'),
       ('consensus_validation_retry_wait_time', 'JMDLznR9sfSyuwfK1R5G'),
       ('node_connection_inbound_max', 'of16lAY1fS7K9K7ufSDR'),
       ('node_connection_outbound_max', 'b7qm0K1dHuu00nmIgwCR'),
       ('heartbeat_timeout', 'IvKT7CLUhiUvQ4W286TM'),
       ('heartbeat_response_timeout', 'NUTODkCDasmliuHDQuGF'),
       ('wallet_startup_address_balance_scan_count', 'tlCRczQCuztpgMbAsWIA'),
       ('wallet_log_size_max', 'EdAFKivNnHLl9jIrVSHT'),
       ('wallet_transaction_default_version', 'O3bneunmkY2tbqa1FOVp'),
       ('wallet_transaction_queue_size_max', 'dbdTZKYgnIJgpkq0r7K7'),
       ('wallet_transaction_queue_size_normal', 'FlzDh0b1QlEpOAERQatJ'),
       ('network_long_time_wait_max', 'qvSfStkxR5BKWbYlbQxA'),
       ('network_short_time_wait_max', 'EYAbwP2MDkqYgpIwvUeL'),
       ('database_engine', '7cqxMOo2vMfr8oQGUi3R'),
       ('database_connection', 'wcFVmxvQQM7XdTtrSOpJ'),
       ('millix_circulation', 'EjPRFNdkNJGb8WFr4RkF'),
       ('mode_test', '1ReNaaJHFoaursWbgEnb'),
       ('node_test_host', 'iVcXf6042sKwNQ17YvrQ'),
       ('node_test_port', 'BPkvfTYL4QRmuYtOpt0e'),
       ('node_millix_version', 'ZqKGkHGpChkHfdwBhMJx'),
       ('data_base_dir_main_network', 'h7bOhKpGWtR5y9gkUBqG'),
       ('data_base_dir_test_network', '1b9W3r8XqBoj7Yntr71P'),
       ('node_key_path', '1dBK9jRTqK4r6SKAgb3r'),
       ('node_certificate_key_path', 'n7W8tfvrrCewkCNxQylw'),
       ('node_certificate_path', 'tRuUYRNdJDoeaWkWZzb2'),
       ('wallet_key_path', 'eGs9xpLg5IhnuNWTrDwp'),
       ('job_config_path', 'kixVXMz7RUxUKIgOn8Ii'),
       ('peer_rotation_settings', 'useBqrZ9F8Gv6aVH85pB'),
       ('peer_rotation_more_than_average', 'Z2z0wVCm6Ai1p7OG4MfN'),
       ('peer_rotation_more_than_most', 'hVEmlU6bL4l3DNeOhdM3'),
       ('peer_rotation_more_than_all', 'wpwt2V5vrT28ngz9u3J3'),
       ('peer_rotation_config', 'H2ODFHCxOl1FErIqCDqG'),
       ('shard_zero_name', 'rMSuKEh42OZaeVEgzG62'),
       ('key_public', '9MgxVxyXsM2EozHVUZgw'),
       ('node_key_public', 'GKj5UNJmpx5qCGQnaJjA'),
       ('node_bind_ip', 'Apw9ovpclfW6LvSVYqYD'),
       ('address_default', 'T4CefCfUyoc4CWv7cZ5V'),
       ('node_about', 'ijDj2VlTyJBl5R4iTCmG'),
       ('peer_connection', '8FPirjQYaFIEIF2y7OEA'),
       ('transaction_fee', '360NCKsWffvH48QDlh4a'),
       ('node_public_key', 'KkwWuh5VaHBYlk8lsduD'),
       ('peer_count', 'OfhGqiGJID8WTOZHzl2b'),
       ('shard_protocol', 'kbkMAkuyqOlSNKv7udFz'),
       ('transaction_count', 'qhTfPzLhZENklxNbTQYW'),
       ('transaction_fee_proxy', 'qTCYsDQzIoVbaX8iIjry'),
       ('transaction_fee_network', '9hJcCunmEibhDgoLHzC8'),
       ('transaction_fee_default', 'eoSDGGFKD3dYfcKF1nFO'),
       ('wallet_aggregation_auto_enabled', 'n2aXBpCWhSVHx8kl8lwj'),
       ('wallet_aggregation_auto_output_min', 'Q1Ok1vhMqDsKNrADxbhh'),
       ('transaction_output_metadata', 'Adl87cz8kC190Nqc');

INSERT IGNORE INTO address_attribute_type (address_attribute_type_id, attribute_type) VALUES ('9MgxVxyXsM2EozHVUZgw', 'key_public');

INSERT IGNORE INTO transaction_output_attribute_type (attribute_type_id, attribute_type) VALUES ('360NCKsWffvH48QDlh4a', 'transaction_fee');

-- last: a database without this row is made again from the top (every statement above can be run twice)
INSERT IGNORE INTO schema_information (`key`, `value`) VALUES ('version', '29');
