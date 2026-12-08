-- initialize-millix-job-engine-mysql.sql: the job engine database of the enterprise (MySQL) version, at the same schema version as
-- initialize-millix-job-engine-sqlite3.sql. MySQL 8.0.19 or newer. Text is compared byte for byte (utf8mb4_0900_bin), as SQLite does.

CREATE TABLE IF NOT EXISTS `object`
(
    object_id VARCHAR(44) NOT NULL PRIMARY KEY,
    object_name VARCHAR(50) NOT NULL,
    object_name_field VARCHAR(50) NULL,
    object_key VARCHAR(50) NULL,
    object_type VARCHAR(50) NULL,
    id_length VARCHAR(50) NULL,
    search_prefix VARCHAR(50) NULL,
    time_to_live BIGINT NULL,
    allow_prune TINYINT NOT NULL DEFAULT 0,
    allow_list TINYINT NOT NULL DEFAULT 1,
    conn_string VARCHAR(255) NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `job_type`
(
    job_type_id VARCHAR(44) NOT NULL PRIMARY KEY,
    job_type VARCHAR(50) NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `job_group`
(
    job_group_id VARCHAR(44) NOT NULL PRIMARY KEY,
    job_group_name VARCHAR(50) UNIQUE NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `job_processor`
(
    processor_id VARCHAR(44) NOT NULL PRIMARY KEY,
    ip_address VARCHAR(50) NOT NULL,
    `port` BIGINT NULL,
    rpc_user VARCHAR(50) NULL,
    rpc_password VARCHAR(50) NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE (ip_address, port, rpc_user)
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `job`
(
    job_id VARCHAR(44) NOT NULL PRIMARY KEY,
    job_name VARCHAR(50) UNIQUE NOT NULL,
    processor_id VARCHAR(44) NOT NULL,
    job_group_id VARCHAR(44) NOT NULL,
    job_type_id VARCHAR(44) NOT NULL,
    job_payload MEDIUMTEXT NOT NULL,
    `timeout` BIGINT NOT NULL DEFAULT 0,
    run_always TINYINT NOT NULL DEFAULT 0,
    run_every BIGINT NULL,
    run_on_the BIGINT NULL,
    run_at VARCHAR(7) NULL,
    run_delay BIGINT NOT NULL DEFAULT 0,
    run_date MEDIUMTEXT NULL,
    in_progress TINYINT NOT NULL DEFAULT 0,
    last_date_begin BIGINT NULL,
    last_date_end BIGINT NULL,
    last_elapse BIGINT NULL,
    last_response MEDIUMTEXT NULL,
    `priority` BIGINT NOT NULL,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;

CREATE TABLE IF NOT EXISTS `job_object`
(
    job_object_id VARCHAR(44) NOT NULL PRIMARY KEY,
    job_id VARCHAR(44) NOT NULL,
    object_id VARCHAR(44) NOT NULL,
    locked TINYINT NOT NULL DEFAULT 0,
    `status` INT NOT NULL DEFAULT 1,
    create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP()),
    UNIQUE (object_id, job_id)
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
