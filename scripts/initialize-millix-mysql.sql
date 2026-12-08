-- initialize-millix-mysql.sql: the main database of the enterprise (MySQL) version, at the same schema version as
-- initialize-millix-sqlite3.sql. MySQL 8.0.19 or newer. Text is compared byte for byte (utf8mb4_0900_bin), as SQLite does.

CREATE TABLE IF NOT EXISTS `wallet`
(
    wallet_id VARCHAR(44) NOT NULL PRIMARY KEY,
    wallet_name VARCHAR(20) NULL,
    `account` INT NOT NULL DEFAULT 0,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_wallet_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `keychain`
(
    address_base VARCHAR(34) NOT NULL PRIMARY KEY,
    address_position BIGINT NOT NULL,
    wallet_id VARCHAR(44) NOT NULL,
    is_change TINYINT NOT NULL CHECK (is_change = 0 OR is_change=1),
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE (wallet_id, is_change, address_position),
    KEY idx_keychain_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `keychain_address`
(
    address VARCHAR(72) NOT NULL,
    address_base VARCHAR(34) NOT NULL,
    address_version VARCHAR(4) NOT NULL,
    address_key_identifier VARCHAR(34) NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (address_base, address_version, address_key_identifier),
    KEY idx_keychain_address_address_base_address_key_identifier (address, address_key_identifier),
    KEY idx_keychain_address_address_key_identifier (address_key_identifier),
    KEY idx_keychain_address_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `address`
(
    address VARCHAR(72) NOT NULL,
    address_base VARCHAR(34) NOT NULL,
    address_version VARCHAR(4) NOT NULL,
    address_key_identifier VARCHAR(34) NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (address_base, address_version, address_key_identifier),
    KEY idx_address_address_base_address_key_identifier (address, address_key_identifier),
    KEY idx_address_address_key_identifier (address_key_identifier),
    KEY idx_address_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `address_attribute`
(
    address_base VARCHAR(34) NOT NULL,
    address_attribute_type_id VARCHAR(20) NOT NULL,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (address_base, address_attribute_type_id),
    KEY idx_address_attribute_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `address_attribute_type`
(
    address_attribute_type_id VARCHAR(20) NOT NULL PRIMARY KEY,
    attribute_type VARCHAR(255) NOT NULL UNIQUE,
    `status` INT NOT NULL DEFAULT 0,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_address_attribute_type_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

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

CREATE TABLE IF NOT EXISTS `transaction_output_attribute_type`
(
    attribute_type_id VARCHAR(20) NOT NULL PRIMARY KEY,
    attribute_type VARCHAR(255) NOT NULL UNIQUE,
    `status` INT NOT NULL DEFAULT 0,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_transaction_output_attribute_type_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `node`
(
    node_id VARCHAR(34) NOT NULL PRIMARY KEY,
    node_prefix VARCHAR(10) NOT NULL,
    node_address VARCHAR(45) NOT NULL,
    node_port BIGINT NOT NULL,
    node_port_api BIGINT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    update_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_node_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `node_attribute`
(
    node_id VARCHAR(34) NOT NULL,
    attribute_type_id VARCHAR(20) NOT NULL,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (node_id, attribute_type_id),
    KEY idx_node_attribute_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `node_attribute_type`
(
    attribute_type_id VARCHAR(20) NOT NULL PRIMARY KEY,
    attribute_type VARCHAR(255) NOT NULL UNIQUE,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_node_attribute_type_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_offer`
(
    offer_id VARCHAR(50) NOT NULL PRIMARY KEY,
    address_key_identifier VARCHAR(34) NOT NULL,
    `service` VARCHAR(32) NOT NULL,
    `country` VARCHAR(2) NOT NULL,
    `city` MEDIUMTEXT NULL,
    publish_date BIGINT NOT NULL,
    end_date BIGINT NOT NULL,
    `offer` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE KEY idx_cloud_offer_address_key_identifier_service (address_key_identifier, `service`),
    KEY idx_cloud_offer_service_country (`service`, `country`),
    KEY idx_cloud_offer_end_date (end_date),
    KEY idx_cloud_offer_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `escrow`
(
    escrow_address VARCHAR(72) NOT NULL PRIMARY KEY,
    address_base VARCHAR(34) NOT NULL,
    `role` VARCHAR(5) NOT NULL,
    payee_key_identifier VARCHAR(34) NOT NULL,
    `terms` MEDIUMTEXT NOT NULL,
    funding_transaction_id VARCHAR(50) NULL,
    `receipt` MEDIUMTEXT NULL,
    receipt_signature MEDIUMTEXT NULL,
    receipt_total_bytes BIGINT NOT NULL DEFAULT 0,
    receipt_sequence BIGINT NOT NULL DEFAULT 0,
    unlock_date BIGINT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_escrow_role_status (`role`, `status`),
    KEY idx_escrow_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_certificate`
(
    certificate_id VARCHAR(50) NOT NULL PRIMARY KEY,
    funding_transaction_id VARCHAR(50) NOT NULL UNIQUE,
    holder_public_key VARCHAR(45) NOT NULL,
    `certificate` MEDIUMTEXT NOT NULL,
    piece_issued_count BIGINT NOT NULL DEFAULT 0,
    end_date BIGINT NOT NULL,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    is_trial TINYINT NOT NULL DEFAULT 0,
    payment_amount BIGINT NULL,
    KEY idx_cloud_broker_certificate_create_date (create_date),
    KEY idx_cloud_broker_certificate_is_trial (is_trial)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_receipt`
(
    certificate_id VARCHAR(50) NOT NULL,
    address_key_identifier VARCHAR(34) NOT NULL,
    piece_index BIGINT NOT NULL,
    total_bytes BIGINT NOT NULL,
    `sequence` BIGINT NOT NULL,
    `receipt` MEDIUMTEXT NOT NULL,
    receipt_signature MEDIUMTEXT NOT NULL,
    first_receipt_date BIGINT NOT NULL,
    update_date BIGINT NOT NULL,
    PRIMARY KEY (certificate_id, address_key_identifier),
    KEY idx_cloud_broker_receipt_address_key_identifier (address_key_identifier)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_host`
(
    address_key_identifier VARCHAR(34) NOT NULL PRIMARY KEY,
    payout_address VARCHAR(72) NOT NULL,
    amount_paid BIGINT NOT NULL DEFAULT 0,
    update_date BIGINT NOT NULL,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    amount_paid_trial BIGINT NOT NULL DEFAULT 0
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_payout`
(
    transaction_id VARCHAR(50) NOT NULL,
    address_key_identifier VARCHAR(34) NOT NULL,
    amount BIGINT NOT NULL,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    amount_trial BIGINT NOT NULL DEFAULT 0,
    PRIMARY KEY (transaction_id, address_key_identifier),
    KEY idx_cloud_broker_payout_address_key_identifier (address_key_identifier)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_broker_trial_block`
(
    address_key_identifier VARCHAR(34) NOT NULL PRIMARY KEY,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_pass`
(
    pass_id VARCHAR(32) NOT NULL PRIMARY KEY,
    broker_address VARCHAR(72) NOT NULL,
    holder_public_key VARCHAR(45) NOT NULL,
    funding_transaction_id VARCHAR(50) NULL,
    certificate_id VARCHAR(50) NULL UNIQUE,
    `certificate` MEDIUMTEXT NULL,
    piece_list MEDIUMTEXT NOT NULL DEFAULT ('[]'),
    `status` VARCHAR(10) NOT NULL,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_cloud_pass_status (`status`)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_vpn_certificate`
(
    certificate_id VARCHAR(50) NOT NULL PRIMARY KEY,
    broker_address VARCHAR(72) NOT NULL,
    `certificate` MEDIUMTEXT NOT NULL,
    piece_index_list MEDIUMTEXT NOT NULL DEFAULT ('[]'),
    `receipt` MEDIUMTEXT NULL,
    receipt_signature MEDIUMTEXT NULL,
    receipt_total_bytes BIGINT NOT NULL DEFAULT 0,
    receipt_sequence BIGINT NOT NULL DEFAULT 0,
    reported_sequence BIGINT NOT NULL DEFAULT 0,
    end_date BIGINT NOT NULL,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_cloud_vpn_certificate_reported (receipt_sequence, reported_sequence)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_notice`
(
    notice_id VARCHAR(50) NOT NULL PRIMARY KEY,
    notice_type VARCHAR(6) NOT NULL,
    address_key_identifier VARCHAR(34) NOT NULL,
    `subject` VARCHAR(300) NOT NULL,
    `notice` MEDIUMTEXT NOT NULL,
    anchor_transaction_id VARCHAR(50) NOT NULL,
    anchor_date BIGINT NULL,
    `status` INT NOT NULL DEFAULT 0,
    end_date BIGINT NOT NULL,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_cloud_notice_subject (`subject`, `status`),
    KEY idx_cloud_notice_status (`status`),
    KEY idx_cloud_notice_end_date (end_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `cloud_host`
(
    address_key_identifier VARCHAR(34) NOT NULL PRIMARY KEY,
    first_offer_date BIGINT NOT NULL,
    last_offer_date BIGINT NOT NULL
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `config`
(
    config_id VARCHAR(20) NOT NULL PRIMARY KEY,
    config_name VARCHAR(255) NOT NULL UNIQUE,
    `value` MEDIUMTEXT NOT NULL,
    `type` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_config_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `schema_information`
(
    `key` VARCHAR(255) NOT NULL UNIQUE,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_schema_information_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `address_version`
(
    `version` VARCHAR(4) NOT NULL UNIQUE,
    is_main_network TINYINT NOT NULL DEFAULT 1 CHECK (is_main_network = 0 OR is_main_network = 1),
    regex_pattern MEDIUMTEXT NOT NULL,
    is_default TINYINT NOT NULL DEFAULT 0 CHECK (is_default = 0 OR is_default = 1),
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_address_version_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `api`
(
    api_id VARCHAR(16) NOT NULL UNIQUE,
    `name` VARCHAR(255) NOT NULL,
    `description` VARCHAR(1024) NOT NULL,
    `method` VARCHAR(10) NOT NULL,
    version_released VARCHAR(10) NOT NULL,
    version_deprecated VARCHAR(10) NULL,
    version_removed VARCHAR(10) NULL,
    `permission` MEDIUMTEXT NOT NULL DEFAULT ('true'),
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_api_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `shard`
(
    shard_id VARCHAR(50) NOT NULL PRIMARY KEY,
    shard_name VARCHAR(255) NOT NULL,
    shard_type VARCHAR(255) NOT NULL,
    schema_name VARCHAR(255) NOT NULL,
    schema_path VARCHAR(1024) NOT NULL,
    is_required TINYINT NOT NULL DEFAULT 1 CHECK (is_required = 0 OR is_required = 1),
    record_count BIGINT NOT NULL DEFAULT 0,
    disk_size BIGINT NOT NULL DEFAULT 0,
    node_id_origin VARCHAR(34) NOT NULL,
    shard_date BIGINT NOT NULL,
    node_signature VARCHAR(88) NOT NULL,
    update_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_shard_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `shard_attribute_type`
(
    attribute_type_id VARCHAR(20) NOT NULL PRIMARY KEY,
    attribute_type VARCHAR(255) NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_shard_attribute_type_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `shard_attribute`
(
    shard_id VARCHAR(50) NOT NULL,
    attribute_type_id VARCHAR(20) NOT NULL,
    `value` MEDIUMTEXT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    PRIMARY KEY (shard_id, attribute_type_id),
    KEY idx_shard_attribute_create_date (create_date)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `normalization`
(
    normalization_id VARCHAR(20) NOT NULL PRIMARY KEY,
    normalization_name VARCHAR(255) NOT NULL UNIQUE,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    KEY idx_normalization_create_date (create_date)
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
