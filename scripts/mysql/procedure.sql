-- The stored procedures of the enterprise (MySQL) version. Every ledger
-- database (the main database and each shard's) is given the same set, and
-- each procedure works on the tables of the database it is in.
--
-- The blocks are split by a line "-- @@"; each is sent to the server whole.
-- They are made again whenever this file or config's PROCEDURE_VERSION
-- changes (database/mysql/pool.js createProcedures), so a change here needs
-- no migration.
--
-- A procedure that reads or writes other ledger databases is told their
-- names (p_ledger, a JSON array, the main database first) and reaches them
-- with prepared statements: the set of shards is the node's, not the
-- schema's.

-- @@
DROP PROCEDURE IF EXISTS transaction_store

-- @@
-- Stores one transaction: what repository.addTransactionFromObject does with
-- some thirty statements on SQLite, in one call and one database transaction.
--
-- p_transaction: {transaction_id, shard_id, version, payload_hash,
--     transaction_date, node_id_origin, node_id_proxy, status,
--     create_date (the transaction's), row_create_date (its inputs' and
--     outputs'), spent_date (the date the outputs it spends are marked spent
--     at), mark (1: its parents and the outputs it spends are marked; 0: it
--     has a signer bound to no key and marks nothing),
--     parent: [transaction id], input: [{input_position, address,
--     address_key_identifier, output_transaction_id, output_position,
--     output_transaction_date, output_shard_id}], output: [{output_position,
--     address, address_key_identifier, amount}], attribute:
--     [{attribute_type_id, value}], signature: [{address_base, signature,
--     status, create_date, signer_data}], address_database: the database the
--     address table is in, address: [{address, address_base, address_version,
--     address_key_identifier}]}
-- p_ledger: the names of the ledger databases, the main database first
--
-- A row that is already there is left as it is, as the node leaves it. Any
-- other error undoes the whole transaction and is passed on: nothing of a
-- transaction that could not be stored whole stays behind.
--
-- Many of these run at once, and two of them can be about each other: one
-- transaction and the one that spends it, or a parent and its child. Each
-- therefore writes its own rows first and only then looks for the other's,
-- with a read that waits for rows not yet committed. Whichever of the two
-- comes second sees the first, so no spent mark and no parent mark is lost,
-- whatever the order. Where both wait for each other MySQL ends one of them
-- and the node calls it again (database/mysql/pool.js).
CREATE PROCEDURE transaction_store(IN p_transaction JSON, IN p_ledger JSON)
BEGIN
    DECLARE v_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT JSON_UNQUOTE(JSON_EXTRACT(p_transaction, '$.transaction_id'));
    DECLARE v_shard_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin DEFAULT JSON_UNQUOTE(JSON_EXTRACT(p_transaction, '$.shard_id'));
    DECLARE v_date BIGINT DEFAULT JSON_EXTRACT(p_transaction, '$.transaction_date');
    DECLARE v_status INT DEFAULT JSON_EXTRACT(p_transaction, '$.status');
    DECLARE v_create_date BIGINT DEFAULT JSON_EXTRACT(p_transaction, '$.create_date');
    DECLARE v_row_create_date BIGINT DEFAULT JSON_EXTRACT(p_transaction, '$.row_create_date');
    DECLARE v_spent_date BIGINT DEFAULT JSON_EXTRACT(p_transaction, '$.spent_date');
    DECLARE v_mark INT DEFAULT JSON_EXTRACT(p_transaction, '$.mark');
    DECLARE v_address_database VARCHAR(200) DEFAULT JSON_UNQUOTE(JSON_EXTRACT(p_transaction, '$.address_database'));
    DECLARE v_before INT DEFAULT 0;
    DECLARE v_parent_date BIGINT DEFAULT NULL;
    DECLARE v_database VARCHAR(200);
    DECLARE v_i INT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    SET @millix_id = v_id, @millix_date = v_date, @millix_spent_date = v_spent_date,
        @millix_parent = JSON_EXTRACT(p_transaction, '$.parent'), @millix_input = JSON_EXTRACT(p_transaction, '$.input'),
        @millix_address = JSON_EXTRACT(p_transaction, '$.address'), @millix_output_old = NULL;

    START TRANSACTION;

    -- what of it is already stored is not touched below
    SELECT COUNT(*) INTO v_before FROM `transaction` WHERE transaction_id = v_id;
    SELECT JSON_ARRAYAGG(output_position) INTO @millix_output_old FROM transaction_output WHERE transaction_id = v_id;

    -- its own rows
    INSERT INTO `transaction` (transaction_id, version, shard_id, payload_hash, transaction_date, node_id_origin, node_id_proxy, parent_date, is_parent, stable_date, is_stable, timeout_date, is_timeout, `status`, create_date)
    VALUES (v_id, JSON_UNQUOTE(JSON_EXTRACT(p_transaction, '$.version')), v_shard_id, JSON_UNQUOTE(JSON_EXTRACT(p_transaction, '$.payload_hash')), v_date,
            JSON_UNQUOTE(JSON_EXTRACT(p_transaction, '$.node_id_origin')), JSON_UNQUOTE(NULLIF(JSON_EXTRACT(p_transaction, '$.node_id_proxy'), CAST('null' AS JSON))),
            NULL, 0, NULL, 0, NULL, 0, v_status, v_create_date)
    ON DUPLICATE KEY UPDATE transaction_id = `transaction`.transaction_id;

    INSERT INTO transaction_output_attribute (transaction_id, shard_id, attribute_type_id, `value`)
    SELECT v_id, v_shard_id, a.attribute_type_id, a.attribute_value
    FROM JSON_TABLE(p_transaction, '$.attribute[*]' COLUMNS (attribute_type_id VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.attribute_type_id', attribute_value LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.value')) a
    ON DUPLICATE KEY UPDATE transaction_id = transaction_output_attribute.transaction_id;

    INSERT INTO transaction_parent (transaction_id_child, transaction_id_parent, shard_id)
    SELECT v_id, p.transaction_id, v_shard_id
    FROM JSON_TABLE(p_transaction, '$.parent[*]' COLUMNS (transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$')) p
    ON DUPLICATE KEY UPDATE transaction_id_child = transaction_parent.transaction_id_child;

    INSERT INTO transaction_input (transaction_id, shard_id, input_position, address, address_key_identifier, output_transaction_id, output_position, output_transaction_date, output_shard_id, double_spend_date, is_double_spend, `status`, create_date)
    SELECT v_id, v_shard_id, i.input_position, i.address, i.address_key_identifier, i.output_transaction_id, i.output_position, i.output_transaction_date, i.output_shard_id, NULL, 0, v_status, v_row_create_date
    FROM JSON_TABLE(p_transaction, '$.input[*]' COLUMNS (
        input_position INT PATH '$.input_position',
        address VARCHAR(72) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.address',
        address_key_identifier VARCHAR(34) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.address_key_identifier',
        output_transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.output_transaction_id',
        output_position INT PATH '$.output_position',
        output_transaction_date BIGINT PATH '$.output_transaction_date',
        output_shard_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.output_shard_id')) i
    ON DUPLICATE KEY UPDATE transaction_id = transaction_input.transaction_id;

    INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount, spent_date, is_spent, stable_date, is_stable, double_spend_date, is_double_spend, `status`, create_date)
    SELECT v_id, v_shard_id, o.output_position, o.address, o.address_key_identifier, o.amount, NULL, 0, NULL, 0, NULL, 0, v_status, v_row_create_date
    FROM JSON_TABLE(p_transaction, '$.output[*]' COLUMNS (
        output_position INT PATH '$.output_position',
        address VARCHAR(72) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.address',
        address_key_identifier VARCHAR(34) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.address_key_identifier',
        amount BIGINT PATH '$.amount')) o
    ON DUPLICATE KEY UPDATE transaction_id = transaction_output.transaction_id;

    -- the signatures: a new one is inserted. one already there is kept, and
    -- only gains what repository.addTransactionSignature lets it gain: the
    -- mark of a signer bound to no key, and its signer data when it had none.
    INSERT INTO transaction_signature (transaction_id, shard_id, address_base, signature, `status`, create_date, signer_data)
    SELECT v_id, v_shard_id, g.address_base, g.signature, g.signer_status, g.create_date, g.signer_data
    FROM JSON_TABLE(p_transaction, '$.signature[*]' COLUMNS (
        address_base VARCHAR(34) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.address_base',
        signature VARCHAR(88) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.signature',
        signer_status INT PATH '$.status',
        create_date BIGINT PATH '$.create_date',
        signer_data LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.signer_data')) g
    ON DUPLICATE KEY UPDATE transaction_id = transaction_signature.transaction_id;

    UPDATE transaction_signature s
            JOIN JSON_TABLE(p_transaction, '$.signature[*]' COLUMNS (
                address_base VARCHAR(34) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.address_base',
                signature VARCHAR(88) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.signature',
                signer_status INT PATH '$.status',
                signer_data LONGTEXT CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH '$.signer_data')) g ON g.address_base = s.address_base
        SET s.`status`     = CASE WHEN g.signer_status = 3 THEN g.signer_status ELSE s.`status` END,
            s.signer_data = COALESCE(s.signer_data, g.signer_data)
        WHERE s.transaction_id = v_id
          AND s.signature = g.signature
          AND ((g.signer_status = 3 AND s.`status` != 3) OR (s.signer_data IS NULL AND g.signer_data IS NOT NULL));

    -- the addresses it names, in the database that holds the address table.
    -- one that is there already is passed over without a lock on it: most
    -- transactions name addresses other transactions name too.
    IF v_address_database IS NOT NULL AND JSON_LENGTH(@millix_address) > 0 THEN
        SET @millix_sql = CONCAT('INSERT INTO `', REPLACE(v_address_database, '`', '``'), '`.address (address, address_base, address_version, address_key_identifier) SELECT a.address, a.address_base, a.address_version, a.address_key_identifier FROM JSON_TABLE(@millix_address, ''$[*]'' COLUMNS (address VARCHAR(72) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH ''$.address'', address_base VARCHAR(34) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH ''$.address_base'', address_version VARCHAR(4) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH ''$.address_version'', address_key_identifier VARCHAR(34) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH ''$.address_key_identifier'')) a WHERE NOT EXISTS (SELECT 1 FROM `', REPLACE(v_address_database, '`', '``'), '`.address x WHERE x.address_base = a.address_base AND x.address_version = a.address_version AND x.address_key_identifier = a.address_key_identifier) ON DUPLICATE KEY UPDATE address_base = a.address_base');
        PREPARE millix_statement FROM @millix_sql;
        EXECUTE millix_statement;
        DEALLOCATE PREPARE millix_statement;
    END IF;

    -- what the other ledger databases hold about it, and what it marks there
    WHILE v_i < JSON_LENGTH(p_ledger) DO
        SET v_database = CONCAT('`', REPLACE(JSON_UNQUOTE(JSON_EXTRACT(p_ledger, CONCAT('$[', v_i, ']'))), '`', '``'), '`');

        IF v_mark = 1 AND JSON_LENGTH(@millix_parent) > 0 THEN
            -- each parent is marked in the first ledger database that holds
            -- it, and is then looked for no further. its parent date is the
            -- date of its earliest child: a parent that has one already is
            -- not written again, so two children of one parent do not wait
            -- for each other.
            SET @millix_sql = CONCAT('UPDATE ', v_database, '.`transaction` t JOIN JSON_TABLE(@millix_parent, ''$[*]'' COLUMNS (transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH ''$'')) p ON p.transaction_id = t.transaction_id SET t.parent_date = @millix_date, t.is_parent = 1 WHERE t.is_parent = 0 OR t.parent_date IS NULL OR t.parent_date > @millix_date');
            PREPARE millix_statement FROM @millix_sql;
            EXECUTE millix_statement;
            DEALLOCATE PREPARE millix_statement;
            SET @millix_sql = CONCAT('SELECT COALESCE(JSON_ARRAYAGG(p.transaction_id), JSON_ARRAY()) INTO @millix_parent FROM JSON_TABLE(@millix_parent, ''$[*]'' COLUMNS (transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH ''$'')) p WHERE NOT EXISTS (SELECT 1 FROM ', v_database, '.`transaction` t WHERE t.transaction_id = p.transaction_id)');
            PREPARE millix_statement FROM @millix_sql;
            EXECUTE millix_statement;
            DEALLOCATE PREPARE millix_statement;
        END IF;

        IF v_mark = 1 AND JSON_LENGTH(@millix_input) > 0 THEN
            -- the outputs this transaction spends are marked spent wherever they are
            SET @millix_sql = CONCAT('UPDATE ', v_database, '.transaction_output o JOIN JSON_TABLE(@millix_input, ''$[*]'' COLUMNS (output_transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH ''$.output_transaction_id'', output_position INT PATH ''$.output_position'')) i ON i.output_transaction_id = o.transaction_id AND i.output_position = o.output_position SET o.spent_date = @millix_spent_date, o.is_spent = 1');
            PREPARE millix_statement FROM @millix_sql;
            EXECUTE millix_statement;
            DEALLOCATE PREPARE millix_statement;
        END IF;

        IF v_before = 0 THEN
            -- the date this transaction became a parent at: a child that
            -- came before it. the first read waits for a child being stored
            -- at this moment; the second reads what is committed.
            SET @millix_sql = CONCAT('SELECT COUNT(*) INTO @millix_wait FROM ', v_database, '.transaction_parent p WHERE p.transaction_id_parent = @millix_id FOR SHARE');
            PREPARE millix_statement FROM @millix_sql;
            EXECUTE millix_statement;
            DEALLOCATE PREPARE millix_statement;
            IF @millix_wait > 0 THEN
                SET @millix_found = NULL;
                SET @millix_sql   = CONCAT('SELECT MIN(t.transaction_date) INTO @millix_found FROM ', v_database, '.transaction_parent p JOIN ', v_database, '.`transaction` t ON t.transaction_id = p.transaction_id_child WHERE p.transaction_id_parent = @millix_id AND NOT EXISTS (SELECT 1 FROM ', v_database, '.transaction_signature s WHERE s.transaction_id = t.transaction_id AND s.status = 3)');
                PREPARE millix_statement FROM @millix_sql;
                EXECUTE millix_statement;
                DEALLOCATE PREPARE millix_statement;
                IF @millix_found IS NOT NULL AND (v_parent_date IS NULL OR @millix_found < v_parent_date) THEN
                    SET v_parent_date = @millix_found;
                END IF;
            END IF;
        END IF;

        -- the transactions that already spend its outputs: the same two reads
        SET @millix_sql = CONCAT('SELECT COUNT(*) INTO @millix_wait FROM ', v_database, '.transaction_input i WHERE i.output_transaction_id = @millix_id FOR SHARE');
        PREPARE millix_statement FROM @millix_sql;
        EXECUTE millix_statement;
        DEALLOCATE PREPARE millix_statement;
        IF @millix_wait > 0 THEN
            SET @millix_sql = CONCAT('UPDATE transaction_output o JOIN (SELECT i.output_position, MIN(t.transaction_date) AS spent_date FROM ', v_database, '.transaction_input i JOIN ', v_database, '.`transaction` t ON t.transaction_id = i.transaction_id WHERE i.output_transaction_id = @millix_id AND i.output_position IS NOT NULL AND EXISTS (SELECT 1 FROM ', v_database, '.transaction_output o2 WHERE o2.transaction_id = i.transaction_id AND o2.status != 3 AND o2.is_double_spend = 0) AND NOT EXISTS (SELECT 1 FROM ', v_database, '.transaction_signature s WHERE s.transaction_id = t.transaction_id AND s.status = 3) GROUP BY i.output_position) AS found ON found.output_position = o.output_position SET o.spent_date = LEAST(COALESCE(o.spent_date, found.spent_date), found.spent_date), o.is_spent = 1 WHERE o.transaction_id = @millix_id AND (@millix_output_old IS NULL OR NOT JSON_CONTAINS(@millix_output_old, CAST(o.output_position AS JSON)))');
            PREPARE millix_statement FROM @millix_sql;
            EXECUTE millix_statement;
            DEALLOCATE PREPARE millix_statement;
        END IF;

        SET v_i = v_i + 1;
    END WHILE;

    IF v_before = 0 AND v_parent_date IS NOT NULL THEN
        UPDATE `transaction` SET parent_date = v_parent_date, is_parent = 1 WHERE transaction_id = v_id;
    END IF;

    COMMIT;
END

-- @@
DROP PROCEDURE IF EXISTS transaction_stable_update

-- @@
-- A transaction becomes stable (repository.updateTransactionAsStable): it and
-- the transactions it spends from are marked stable, and their outputs are
-- marked spent or not by what spends them, in one database transaction.
-- SQLite does this with an UPDATE that reads the table it writes, which
-- MySQL does not take; here the spenders are found first.
-- Where an output has more than one valid spender, its spent date is the
-- earliest one's (SQLite takes whichever it meets first).
-- The outputs it is about are locked first, and the inputs that spend them
-- are read with a read that waits for one being stored at this moment: a
-- spender stored at the same time is either seen here or marks the output
-- after this is done (see transaction_store).
CREATE PROCEDURE transaction_stable_update(IN p_transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin)
BEGIN
    DECLARE v_now BIGINT DEFAULT UNIX_TIMESTAMP();
    DECLARE v_wait INT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    START TRANSACTION;

    SELECT COUNT(*) INTO v_wait
    FROM (SELECT p_transaction_id AS transaction_id
          UNION
          SELECT output_transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id AND output_transaction_id IS NOT NULL) AS target
        JOIN transaction_output o ON o.transaction_id = target.transaction_id
    FOR UPDATE OF o;

    SELECT COUNT(*) INTO v_wait
    FROM (SELECT p_transaction_id AS transaction_id
          UNION
          SELECT output_transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id AND output_transaction_id IS NOT NULL) AS target
        JOIN transaction_input i ON i.output_transaction_id = target.transaction_id
    FOR SHARE OF i;

    UPDATE `transaction` SET is_stable = 1, stable_date = v_now WHERE transaction_id = p_transaction_id;

    UPDATE transaction_input SET is_double_spend = 0, double_spend_date = NULL WHERE transaction_id = p_transaction_id;

    -- its own outputs first, then those of the transactions it spends from:
    -- whether one of those is spent depends on this transaction's outputs,
    -- which the first statement has just cleared of a double spend mark
    UPDATE transaction_output o
        LEFT JOIN (SELECT i.output_position, MIN(t.transaction_date) AS spent_date
                   FROM transaction_input i
                       JOIN `transaction` t ON t.transaction_id = i.transaction_id
                   WHERE i.output_transaction_id = p_transaction_id
                     AND EXISTS (SELECT 1 FROM transaction_output o2 WHERE o2.transaction_id = i.transaction_id AND o2.`status` != 3 AND o2.is_double_spend = 0)
                   GROUP BY i.output_position) AS spender ON spender.output_position = o.output_position
    SET o.is_double_spend   = 0,
        o.double_spend_date = NULL,
        o.is_stable         = 1,
        o.stable_date       = v_now,
        o.is_spent          = (spender.output_position IS NOT NULL),
        o.spent_date        = spender.spent_date
    WHERE o.transaction_id = p_transaction_id;

    UPDATE transaction_output o
        JOIN (SELECT DISTINCT output_transaction_id AS transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id AND output_transaction_id IS NOT NULL) AS target ON target.transaction_id = o.transaction_id
        LEFT JOIN (SELECT i.output_transaction_id, i.output_position, MIN(t.transaction_date) AS spent_date
                   FROM (SELECT DISTINCT output_transaction_id AS transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id AND output_transaction_id IS NOT NULL) AS source
                       JOIN transaction_input i ON i.output_transaction_id = source.transaction_id
                       JOIN `transaction` t ON t.transaction_id = i.transaction_id
                   WHERE EXISTS (SELECT 1 FROM transaction_output o2 WHERE o2.transaction_id = i.transaction_id AND o2.`status` != 3 AND o2.is_double_spend = 0)
                   GROUP BY i.output_transaction_id, i.output_position) AS spender ON spender.output_transaction_id = o.transaction_id AND spender.output_position = o.output_position
    SET o.is_double_spend   = 0,
        o.double_spend_date = NULL,
        o.is_stable         = 1,
        o.stable_date       = v_now,
        o.is_spent          = (spender.output_transaction_id IS NOT NULL),
        o.spent_date        = spender.spent_date;

    UPDATE `transaction` SET is_stable = 1, stable_date = v_now
    WHERE transaction_id IN (SELECT output_transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id);

    COMMIT;
END

-- @@
DROP PROCEDURE IF EXISTS transaction_stable_path

-- @@
-- Every transaction a transaction's inputs lead back to becomes stable
-- (repository.setPathAsStableFrom), in one database transaction.
CREATE PROCEDURE transaction_stable_path(IN p_transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin)
BEGIN
    DECLARE v_now BIGINT DEFAULT UNIX_TIMESTAMP();
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    START TRANSACTION;

    DROP TEMPORARY TABLE IF EXISTS millix_input_chain;
    CREATE TEMPORARY TABLE millix_input_chain (transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL PRIMARY KEY);
    INSERT INTO millix_input_chain (transaction_id)
    WITH RECURSIVE input_chain (transaction_id, input_status) AS (
        SELECT CAST(p_transaction_id AS CHAR(50)) COLLATE utf8mb4_0900_bin, CAST(1 AS SIGNED)
        UNION
        SELECT i.output_transaction_id, i.`status`
        FROM transaction_input i
            JOIN input_chain c ON i.transaction_id = c.transaction_id)
    SELECT DISTINCT transaction_id FROM input_chain WHERE input_status = 1 AND transaction_id IS NOT NULL;

    -- the chain's outputs are cleared of a double spend mark first: whether
    -- one of them is spent depends on its spender's outputs, which may be in
    -- the chain too
    UPDATE transaction_output o JOIN millix_input_chain c ON c.transaction_id = o.transaction_id
    SET o.is_double_spend = 0, o.double_spend_date = NULL, o.is_stable = 1, o.stable_date = v_now;

    DROP TEMPORARY TABLE IF EXISTS millix_spender;
    CREATE TEMPORARY TABLE millix_spender (
        output_transaction_id VARCHAR(50) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin NOT NULL,
        output_position INT NOT NULL,
        spent_date BIGINT NULL,
        PRIMARY KEY (output_transaction_id, output_position));
    INSERT INTO millix_spender (output_transaction_id, output_position, spent_date)
    SELECT i.output_transaction_id, i.output_position, MIN(t.transaction_date)
    FROM millix_input_chain c
        JOIN transaction_input i ON i.output_transaction_id = c.transaction_id
        JOIN `transaction` t ON t.transaction_id = i.transaction_id
    WHERE i.output_position IS NOT NULL
      AND EXISTS (SELECT 1 FROM transaction_output o2 WHERE o2.transaction_id = i.transaction_id AND o2.`status` != 3 AND o2.is_double_spend = 0)
    GROUP BY i.output_transaction_id, i.output_position;

    UPDATE `transaction` t JOIN millix_input_chain c ON c.transaction_id = t.transaction_id
    SET t.is_stable = 1, t.stable_date = v_now;

    UPDATE transaction_input i JOIN millix_input_chain c ON c.transaction_id = i.transaction_id
    SET i.is_double_spend = 0, i.double_spend_date = NULL;

    UPDATE transaction_output o
        JOIN millix_input_chain c ON c.transaction_id = o.transaction_id
        LEFT JOIN millix_spender s ON s.output_transaction_id = o.transaction_id AND s.output_position = o.output_position
    SET o.is_spent   = (s.output_transaction_id IS NOT NULL),
        o.spent_date = s.spent_date;

    DROP TEMPORARY TABLE millix_input_chain;
    DROP TEMPORARY TABLE millix_spender;

    COMMIT;
END
