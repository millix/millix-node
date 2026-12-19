-- scripts/mysql/procedures/transaction.sql: the transaction repository's writing methods that take several
-- statements, each one stored procedure, written by hand for MySQL (the transaction-write lane, Dec 8).
-- Loaded into every shard's database (and the main one, which holds shard zero's tables) on each start: a
-- procedure is dropped and made again.

DELIMITER $$

-- transaction_store_ledger(transaction, parents, found, parent date, spent): this database's part of storing
-- a transaction in the ledger, for transaction_store (here or in another of the node's ledger databases).
--   parents: the transaction's parents not found in a database before this one (a JSON array of ids)
--   found: those of them this database holds; their parent date is the transaction's date when ledger_mark is 1
--          (updateTransactionParentDate)
--   the outputs the inputs spend held here are marked spent with output_spent_date when ledger_mark is 1
--          (updateTransactionOutput)
--   parent date: the earliest date of a child of the transaction held here whose signers are bound
--          (getTransactionParentDate; develop takes the first child SQLite reads, the earliest of each shard's)
--   spent: [{output_position, spent_date}], each output's earliest spender held here whose signers are bound
--          and which has an output neither unbound nor double spent (getOutputSpendDate)
CREATE PROCEDURE transaction_store_ledger(IN p_transaction JSON, IN p_parents JSON, OUT p_found JSON,
                                          OUT p_parent_date BIGINT, OUT p_spent JSON)
BEGIN
    DECLARE v_transaction_id VARCHAR(50) DEFAULT JSON_VALUE(p_transaction, '$.transaction_id');
    DECLARE v_transaction_date BIGINT DEFAULT JSON_VALUE(p_transaction, '$.transaction_date' RETURNING SIGNED);
    DECLARE v_mark INT DEFAULT COALESCE(JSON_VALUE(p_transaction, '$.ledger_mark' RETURNING SIGNED), 0);
    DECLARE v_spent_date BIGINT DEFAULT JSON_VALUE(p_transaction, '$.output_spent_date' RETURNING SIGNED);

    SELECT JSON_ARRAYAGG(t.transaction_id)
    INTO p_found
    FROM JSON_TABLE(p_parents, '$[*]' COLUMNS (
        transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$'
        )) AS p
        JOIN `transaction` AS t ON t.transaction_id = p.transaction_id;

    IF v_mark = 1 THEN
        UPDATE `transaction` AS t
            JOIN JSON_TABLE(p_parents, '$[*]' COLUMNS (
                transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$'
                )) AS p ON t.transaction_id = p.transaction_id
        SET t.parent_date = v_transaction_date,
            t.is_parent   = IF(COALESCE(v_transaction_date, 0) <> 0, 1, 0);

        UPDATE transaction_output AS spent
            JOIN JSON_TABLE(p_transaction, '$.transaction_input_list[*]' COLUMNS (
                output_transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$.output_transaction_id',
                output_position INT PATH '$.output_position'
                )) AS i ON spent.transaction_id = i.output_transaction_id AND spent.output_position = i.output_position
        SET spent.spent_date = v_spent_date,
            spent.is_spent   = 1
        WHERE v_spent_date IS NOT NULL;
    END IF;

    SELECT MIN(t.transaction_date)
    INTO p_parent_date
    FROM transaction_parent AS c
        JOIN `transaction` AS t ON t.transaction_id = c.transaction_id_child
    WHERE c.transaction_id_parent = v_transaction_id
      AND NOT EXISTS (SELECT 1 FROM transaction_signature AS s WHERE s.transaction_id = t.transaction_id AND s.status = 3);

    SELECT JSON_ARRAYAGG(JSON_OBJECT('output_position', x.output_position, 'spent_date', x.spent_date))
    INTO p_spent
    FROM (SELECT i.output_position, MIN(t.transaction_date) AS spent_date
          FROM transaction_input AS i
              JOIN `transaction` AS t ON t.transaction_id = i.transaction_id
          WHERE i.output_transaction_id = v_transaction_id
            AND EXISTS (SELECT 1 FROM transaction_output AS o
                        WHERE o.transaction_id = i.transaction_id AND o.status <> 3 AND o.is_double_spend = 0)
            AND NOT EXISTS (SELECT 1 FROM transaction_signature AS s WHERE s.transaction_id = t.transaction_id AND s.status = 3)
          GROUP BY i.output_position) AS x;
END$$

-- transaction_store(transaction, copied): stores a transaction's own rows in one transaction, as
-- addTransactionFromObject stores them on SQLite: its transaction row (addTransaction), its parents
-- (addTransactionParent) and its signatures (addTransactionSignature) (ticket node-020); its inputs
-- (addTransactionInput) and the spent mark of the outputs they spend in this database (updateTransactionOutput
-- with a spent date) (ticket node-021); its outputs (addTransactionOutput), their attributes
-- (addTransactionOutputAttribute) and the addresses of its inputs and outputs the node does not hold yet
-- (addressRepository.addAddress, in shard zero's database) (ticket node-022).
--
-- copied 1: the transaction is a copy of one another shard holds, stored as addTransactionFromShardObject
-- stores it (ticket node-024): its rows already stored take the copy's values (updateTransaction,
-- updateTransactionInput, updateTransactionOutput, updateTransactionOutputAttribute), its parent date and its
-- outputs' spent dates are the copy's (nothing read from the ledger), and no address is written.
--
-- transaction is the transaction as the node holds it, with the values its caller decides:
--   transaction_id, shard_id, payload_hash, version, node_id_origin, node_id_proxy,
--   transaction_date (seconds), stable_date, timeout_date (seconds or null),
--   parent_date (seconds; null: the earliest date of a child the ledger already holds),
--   status (null: 1), create_date (seconds; null: now),
--   transaction_parent_list: [transaction id, ...],
--   transaction_input_list: [{input_position, address, address_base, address_version, address_key_identifier,
--                             output_transaction_id, output_position, output_transaction_date, output_shard_id,
--                             double_spend_date (seconds or null), status (null: 1), create_date (null: now)}, ...],
--   transaction_output_list: [{output_position, address, address_base, address_version, address_key_identifier,
--                              amount, stable_date, double_spend_date (seconds or null),
--                              spent_date (seconds; null: the earliest date of an input the ledger already holds
--                                          that spends it),
--                              status (null: 1), create_date (null: now)}, ...],
--   transaction_output_attribute_list: [{attribute_type_id, value (text)}, ...],
--   ledger_databases: the node's ledger databases, shard zero's (the main one) first (null: this one only),
--   ledger_mark: 1: the parents' parent date and the spent mark of the outputs the inputs spend are written in
--                the ledger; 0: they are not (develop writes neither for a transaction with an unbound signer),
--   output_spent_date: the date (seconds) the outputs the inputs spend are marked spent with,
--   transaction_signature_list: [{address_base, signature, status (null: 1), create_date (null: now),
--                                 signer_data (text or null)}, ...]
--
-- What the store reads and writes in the rest of the ledger, as develop does it across the shards (ticket
-- node-023), each ledger database's part done by its own transaction_store_ledger, called by name in each:
-- every parent's parent date in the first database that holds it, shard zero's first; the spent mark of the
-- outputs the inputs spend wherever they are; the earliest child and the earliest spender already stored.
--
-- Not copied: a transaction or a parent already stored is kept as it is (SQLite's insert fails and the node
-- goes on). A
-- signature already stored is kept, unless the same signature comes again marked unbound (status 3) or with
-- signer data it lacks: then it takes that mark and that data (SQLite's ON CONFLICT ... DO UPDATE ... WHERE).
-- An input, output, output attribute or address already stored is kept as it is. The public keys of the
-- signers (address_attribute key_public) are not written here: develop checks a stored key before it
-- replaces it (saveVerifiedAddressPublicKey), which only the node's code can.
CREATE PROCEDURE transaction_store(IN p_transaction JSON, IN p_copied TINYINT)
BEGIN
    DECLARE v_transaction_id VARCHAR(50) DEFAULT JSON_VALUE(p_transaction, '$.transaction_id');
    DECLARE v_inserted INT DEFAULT 0;
    DECLARE v_shard_id VARCHAR(50) DEFAULT JSON_VALUE(p_transaction, '$.shard_id');
    DECLARE v_ledger JSON DEFAULT COALESCE(JSON_EXTRACT(p_transaction, '$.ledger_databases'), JSON_ARRAY(DATABASE()));
    DECLARE v_index INT DEFAULT 0;
    DECLARE v_database VARCHAR(64);
    -- the parents not found yet, the children's earliest date, each output's spenders' earliest dates
    DECLARE v_parents JSON DEFAULT COALESCE(JSON_EXTRACT(p_transaction, '$.transaction_parent_list'), JSON_ARRAY());
    DECLARE v_parent_date BIGINT DEFAULT NULL;
    DECLARE v_spent JSON DEFAULT JSON_ARRAY();
    DECLARE v_found JSON;
    DECLARE v_ledger_parent_date BIGINT;
    DECLARE v_ledger_spent JSON;
    -- shard zero's database (the main one), which keeps the addresses: a shard's database is named
    -- <main>_shard_<24 hex> (database/engine.js shardDatabaseName); shard zero's tables are in the main one
    DECLARE v_shard_zero VARCHAR(64) DEFAULT IF(REGEXP_LIKE(DATABASE(), '_shard_[0-9a-f]{24}$', 'c'),
                                                LEFT(DATABASE(), CHAR_LENGTH(DATABASE()) - 31), DATABASE());
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    START TRANSACTION;

    -- the rest of the ledger, database by database, shard zero's first
    WHILE v_index < JSON_LENGTH(v_ledger) DO
        SET v_database = JSON_UNQUOTE(JSON_EXTRACT(v_ledger, CONCAT('$[', v_index, ']')));
        IF v_database = DATABASE() THEN
            CALL transaction_store_ledger(p_transaction, v_parents, v_found, v_ledger_parent_date, v_ledger_spent);
        ELSE
            -- another database's own procedure, named at run time
            SET @transaction_store_transaction = p_transaction, @transaction_store_parents = v_parents;
            SET @transaction_store_ledger = CONCAT('CALL `', REPLACE(v_database, '`', '``'), '`.transaction_store_ledger',
                                                   '(?, ?, @transaction_store_found, @transaction_store_parent_date, @transaction_store_spent)');
            PREPARE transaction_store_ledger FROM @transaction_store_ledger;
            EXECUTE transaction_store_ledger USING @transaction_store_transaction, @transaction_store_parents;
            DEALLOCATE PREPARE transaction_store_ledger;
            SET v_found = @transaction_store_found, v_ledger_parent_date = @transaction_store_parent_date,
                v_ledger_spent = @transaction_store_spent;
        END IF;
        IF v_found IS NOT NULL THEN
            SELECT COALESCE(JSON_ARRAYAGG(p.transaction_id), JSON_ARRAY())
            INTO v_parents
            FROM JSON_TABLE(v_parents, '$[*]' COLUMNS (transaction_id VARCHAR(50) PATH '$')) AS p
            WHERE NOT JSON_CONTAINS(v_found, JSON_QUOTE(p.transaction_id));
        END IF;
        IF v_ledger_parent_date IS NOT NULL THEN
            SET v_parent_date = LEAST(COALESCE(v_parent_date, v_ledger_parent_date), v_ledger_parent_date);
        END IF;
        IF v_ledger_spent IS NOT NULL THEN
            SET v_spent = JSON_MERGE_PRESERVE(v_spent, v_ledger_spent);
        END IF;
        SET v_index = v_index + 1;
    END WHILE;
    SET @transaction_store_transaction = NULL, @transaction_store_parents = NULL;

    INSERT IGNORE INTO `transaction` (transaction_id, `version`, shard_id, payload_hash, transaction_date,
                                      node_id_origin, node_id_proxy, parent_date, is_parent, stable_date,
                                      is_stable, timeout_date, is_timeout, `status`, create_date)
    SELECT v_transaction_id,
           t.version,
           v_shard_id,
           t.payload_hash,
           t.transaction_date,
           t.node_id_origin,
           t.node_id_proxy,
           IF(p_copied = 1, t.parent_date, COALESCE(t.parent_date, v_parent_date)),
           IF(COALESCE(t.parent_date, IF(p_copied = 1, NULL, v_parent_date), 0) <> 0, 1, 0),
           t.stable_date,
           IF(COALESCE(t.stable_date, 0) <> 0, 1, 0),
           t.timeout_date,
           IF(COALESCE(t.timeout_date, 0) <> 0, 1, 0),
           COALESCE(t.status, 1),
           COALESCE(t.create_date, UNIX_TIMESTAMP())
    FROM JSON_TABLE(p_transaction, '$' COLUMNS (
        `version` VARCHAR(4) PATH '$.version',
        payload_hash VARCHAR(50) PATH '$.payload_hash',
        transaction_date BIGINT PATH '$.transaction_date',
        node_id_origin VARCHAR(34) PATH '$.node_id_origin',
        node_id_proxy VARCHAR(34) PATH '$.node_id_proxy',
        parent_date BIGINT PATH '$.parent_date',
        stable_date BIGINT PATH '$.stable_date',
        timeout_date BIGINT PATH '$.timeout_date',
        `status` INT PATH '$.status',
        create_date BIGINT PATH '$.create_date'
        )) AS t;
    -- INSERT IGNORE skips an existing header. Capture this before writing
    -- any of its inputs, outputs or signatures.
    SET v_inserted = ROW_COUNT();

    IF p_copied = 1 THEN
        -- updateTransaction: each value the copy has, the flags from the copy's dates
        UPDATE `transaction` AS kept
            JOIN JSON_TABLE(p_transaction, '$' COLUMNS (
                `version` VARCHAR(4) PATH '$.version',
                payload_hash VARCHAR(50) PATH '$.payload_hash',
                transaction_date BIGINT PATH '$.transaction_date',
                node_id_origin VARCHAR(34) PATH '$.node_id_origin',
                node_id_proxy VARCHAR(34) PATH '$.node_id_proxy',
                parent_date BIGINT PATH '$.parent_date',
                stable_date BIGINT PATH '$.stable_date',
                timeout_date BIGINT PATH '$.timeout_date',
                `status` INT PATH '$.status',
                create_date BIGINT PATH '$.create_date'
                )) AS t
        SET kept.version          = COALESCE(t.version, kept.version),
            kept.shard_id         = COALESCE(v_shard_id, kept.shard_id),
            kept.payload_hash     = COALESCE(t.payload_hash, kept.payload_hash),
            kept.transaction_date = COALESCE(t.transaction_date, kept.transaction_date),
            kept.node_id_origin   = COALESCE(t.node_id_origin, kept.node_id_origin),
            kept.node_id_proxy    = COALESCE(t.node_id_proxy, kept.node_id_proxy),
            kept.parent_date      = COALESCE(t.parent_date, kept.parent_date),
            kept.is_parent        = IF(COALESCE(t.parent_date, 0) <> 0, 1, 0),
            kept.stable_date      = COALESCE(t.stable_date, kept.stable_date),
            kept.is_stable        = IF(COALESCE(t.stable_date, 0) <> 0, 1, 0),
            kept.timeout_date     = COALESCE(t.timeout_date, kept.timeout_date),
            kept.is_timeout       = IF(COALESCE(t.timeout_date, 0) <> 0, 1, 0),
            kept.status           = COALESCE(t.status, 1),
            kept.create_date      = COALESCE(t.create_date, kept.create_date)
        WHERE kept.transaction_id = v_transaction_id;
    END IF;

    INSERT IGNORE INTO transaction_parent (transaction_id_child, transaction_id_parent, shard_id)
    SELECT v_transaction_id, p.transaction_id_parent, v_shard_id
    FROM JSON_TABLE(p_transaction, '$.transaction_parent_list[*]' COLUMNS (
        transaction_id_parent VARCHAR(50) PATH '$'
        )) AS p;

    INSERT IGNORE INTO transaction_input (transaction_id, shard_id, input_position, address, address_key_identifier,
                                          output_transaction_id, output_position, output_transaction_date,
                                          output_shard_id, double_spend_date, is_double_spend, `status`, create_date)
    SELECT v_transaction_id,
           v_shard_id,
           i.input_position,
           i.address,
           i.address_key_identifier,
           i.output_transaction_id,
           i.output_position,
           i.output_transaction_date,
           i.output_shard_id,
           i.double_spend_date,
           IF(COALESCE(i.double_spend_date, 0) <> 0, 1, 0),
           COALESCE(i.status, 1),
           COALESCE(i.create_date, UNIX_TIMESTAMP())
    FROM JSON_TABLE(p_transaction, '$.transaction_input_list[*]' COLUMNS (
        input_position INT PATH '$.input_position',
        address VARCHAR(72) PATH '$.address',
        address_key_identifier VARCHAR(34) PATH '$.address_key_identifier',
        output_transaction_id VARCHAR(50) PATH '$.output_transaction_id',
        output_position INT PATH '$.output_position',
        output_transaction_date BIGINT PATH '$.output_transaction_date',
        output_shard_id VARCHAR(50) PATH '$.output_shard_id',
        double_spend_date BIGINT PATH '$.double_spend_date',
        `status` INT PATH '$.status',
        create_date BIGINT PATH '$.create_date'
        )) AS i;

    IF p_copied = 1 THEN
        -- updateTransactionInput: the copy's double spend date and status
        UPDATE transaction_input AS kept
            JOIN JSON_TABLE(p_transaction, '$.transaction_input_list[*]' COLUMNS (
                input_position INT PATH '$.input_position',
                double_spend_date BIGINT PATH '$.double_spend_date',
                `status` INT PATH '$.status'
                )) AS i ON kept.transaction_id = v_transaction_id AND kept.input_position = i.input_position
        SET kept.double_spend_date = NULLIF(i.double_spend_date, 0),
            kept.is_double_spend   = IF(COALESCE(i.double_spend_date, 0) <> 0, 1, 0),
            kept.status            = COALESCE(i.status, kept.status);
    END IF;

    INSERT IGNORE INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier,
                                           amount, spent_date, is_spent, stable_date, is_stable, double_spend_date,
                                           is_double_spend, `status`, create_date)
    SELECT v_transaction_id,
           v_shard_id,
           o.output_position,
           o.address,
           o.address_key_identifier,
           o.amount,
           IF(p_copied = 1, o.spent_date, COALESCE(o.spent_date, spender.spent_date)),
           IF(COALESCE(o.spent_date, IF(p_copied = 1, NULL, spender.spent_date), 0) <> 0, 1, 0),
           o.stable_date,
           IF(COALESCE(o.stable_date, 0) <> 0, 1, 0),
           o.double_spend_date,
           IF(COALESCE(o.double_spend_date, 0) <> 0, 1, 0),
           COALESCE(o.status, 1),
           COALESCE(o.create_date, UNIX_TIMESTAMP())
    FROM JSON_TABLE(p_transaction, '$.transaction_output_list[*]' COLUMNS (
        output_position INT PATH '$.output_position',
        address VARCHAR(72) PATH '$.address',
        address_key_identifier VARCHAR(34) PATH '$.address_key_identifier',
        amount BIGINT PATH '$.amount',
        spent_date BIGINT PATH '$.spent_date',
        stable_date BIGINT PATH '$.stable_date',
        double_spend_date BIGINT PATH '$.double_spend_date',
        `status` INT PATH '$.status',
        create_date BIGINT PATH '$.create_date'
        )) AS o
        LEFT JOIN (SELECT x.output_position, MIN(x.spent_date) AS spent_date
                   FROM JSON_TABLE(v_spent, '$[*]' COLUMNS (
                       output_position INT PATH '$.output_position',
                       spent_date BIGINT PATH '$.spent_date'
                       )) AS x
                   GROUP BY x.output_position) AS spender ON spender.output_position = o.output_position;

    IF p_copied = 1 THEN
        -- updateTransactionOutput: the copy's spent, stable and double spend dates and status
        UPDATE transaction_output AS kept
            JOIN JSON_TABLE(p_transaction, '$.transaction_output_list[*]' COLUMNS (
                output_position INT PATH '$.output_position',
                spent_date BIGINT PATH '$.spent_date',
                stable_date BIGINT PATH '$.stable_date',
                double_spend_date BIGINT PATH '$.double_spend_date',
                `status` INT PATH '$.status'
                )) AS o ON kept.transaction_id = v_transaction_id AND kept.output_position = o.output_position
        SET kept.spent_date        = NULLIF(o.spent_date, 0),
            kept.is_spent          = IF(COALESCE(o.spent_date, 0) <> 0, 1, 0),
            kept.stable_date       = NULLIF(o.stable_date, 0),
            kept.is_stable         = IF(COALESCE(o.stable_date, 0) <> 0, 1, 0),
            kept.double_spend_date = NULLIF(o.double_spend_date, 0),
            kept.is_double_spend   = IF(COALESCE(o.double_spend_date, 0) <> 0, 1, 0),
            kept.status            = COALESCE(o.status, kept.status);
    END IF;

    INSERT IGNORE INTO transaction_output_attribute (transaction_id, shard_id, attribute_type_id, `value`)
    SELECT v_transaction_id, v_shard_id, a.attribute_type_id, a.value
    FROM JSON_TABLE(p_transaction, '$.transaction_output_attribute_list[*]' COLUMNS (
        attribute_type_id VARCHAR(20) PATH '$.attribute_type_id',
        `value` MEDIUMTEXT PATH '$.value'
        )) AS a;

    IF p_copied = 1 THEN
        -- updateTransactionOutputAttribute
        UPDATE transaction_output_attribute AS kept
            JOIN JSON_TABLE(p_transaction, '$.transaction_output_attribute_list[*]' COLUMNS (
                attribute_type_id VARCHAR(20) COLLATE utf8mb4_0900_bin PATH '$.attribute_type_id',
                `value` MEDIUMTEXT PATH '$.value'
                )) AS a ON kept.transaction_id = v_transaction_id AND kept.attribute_type_id = a.attribute_type_id
        SET kept.shard_id = v_shard_id,
            kept.value    = a.value;
    END IF;

    IF p_copied = 0 THEN
        -- the inputs' and outputs' addresses the node does not hold yet, in shard zero's database (named at run
        -- time, so the one statement here not compiled with the procedure)
        SET @transaction_store_transaction = p_transaction;
        SET @transaction_store_address = CONCAT(
            'INSERT IGNORE INTO `', REPLACE(v_shard_zero, '`', '``'), '`.address ',
            '(address, address_base, address_version, address_key_identifier) ',
            'SELECT a.address, a.address_base, a.address_version, a.address_key_identifier ',
            'FROM JSON_TABLE(?, ''$.transaction_input_list[*]'' COLUMNS (',
            'address VARCHAR(72) PATH ''$.address'', address_base VARCHAR(34) PATH ''$.address_base'', ',
            'address_version VARCHAR(4) PATH ''$.address_version'', address_key_identifier VARCHAR(34) PATH ''$.address_key_identifier'')) AS a ',
            'UNION ',
            'SELECT a.address, a.address_base, a.address_version, a.address_key_identifier ',
            'FROM JSON_TABLE(?, ''$.transaction_output_list[*]'' COLUMNS (',
            'address VARCHAR(72) PATH ''$.address'', address_base VARCHAR(34) PATH ''$.address_base'', ',
            'address_version VARCHAR(4) PATH ''$.address_version'', address_key_identifier VARCHAR(34) PATH ''$.address_key_identifier'')) AS a');
        PREPARE transaction_store_address FROM @transaction_store_address;
        EXECUTE transaction_store_address USING @transaction_store_transaction, @transaction_store_transaction;
        DEALLOCATE PREPARE transaction_store_address;
        SET @transaction_store_transaction = NULL;
    END IF;

    INSERT IGNORE INTO transaction_signature (transaction_id, shard_id, address_base, `signature`, `status`,
                                              create_date, signer_data)
    SELECT v_transaction_id,
           v_shard_id,
           s.address_base,
           s.signature,
           COALESCE(s.status, 1),
           COALESCE(s.create_date, UNIX_TIMESTAMP()),
           s.signer_data
    FROM JSON_TABLE(p_transaction, '$.transaction_signature_list[*]' COLUMNS (
        address_base VARCHAR(34) PATH '$.address_base',
        `signature` VARCHAR(88) PATH '$.signature',
        `status` INT PATH '$.status',
        create_date BIGINT PATH '$.create_date',
        signer_data MEDIUMTEXT PATH '$.signer_data'
        )) AS s;

    -- a signature stored before: the unbound mark (3, UNBOUND_SIGNER_STATUS) and missing signer data come in
    -- (each assignment reads only its own column, so their order does not matter)
    UPDATE transaction_signature AS kept
        JOIN JSON_TABLE(p_transaction, '$.transaction_signature_list[*]' COLUMNS (
            address_base VARCHAR(34) COLLATE utf8mb4_0900_bin PATH '$.address_base',
            `signature` VARCHAR(88) COLLATE utf8mb4_0900_bin PATH '$.signature',
            `status` INT PATH '$.status',
            signer_data MEDIUMTEXT PATH '$.signer_data'
            )) AS s ON kept.transaction_id = v_transaction_id AND kept.address_base = s.address_base
    SET kept.status      = IF(COALESCE(s.status, 1) = 3, 3, kept.status),
        kept.signer_data = COALESCE(kept.signer_data, s.signer_data)
    WHERE kept.signature = s.signature
      AND ((COALESCE(s.status, 1) = 3 AND kept.status <> 3)
        OR (kept.signer_data IS NULL AND s.signer_data IS NOT NULL));

    COMMIT;
    SELECT v_inserted AS inserted;
END$$


-- transaction_update_transaction_as_double_spend(transaction, output transaction, output shard, output
-- position, now): updateTransactionAsDoubleSpend (ticket node-028), its 3 statements in one transaction: a
-- transaction whose outputs are stored made stable; its inputs double spent where they spend the output named
-- (the others not); its outputs spent, double spent and stable. Answers one row, updated: how many transaction
-- rows the first statement matched (develop: the changes SQLite counts).
CREATE PROCEDURE transaction_update_transaction_as_double_spend(IN p_transaction_id VARCHAR(50),
                                                                IN p_output_transaction_id VARCHAR(50),
                                                                IN p_output_shard_id VARCHAR(50),
                                                                IN p_output_position INT, IN p_now BIGINT)
BEGIN
    DECLARE v_updated INT DEFAULT 0;
    DECLARE v_stabilized INT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    START TRANSACTION;

    -- counted, not ROW_COUNT(): that counts the rows changed, or found, as the connection asks
    SELECT COUNT(*), COUNT(CASE WHEN is_stable = 0 THEN 1 END)
    INTO v_updated, v_stabilized
    FROM `transaction`
    WHERE transaction_id = p_transaction_id
      AND EXISTS (SELECT 1 FROM transaction_output WHERE transaction_id = p_transaction_id) FOR UPDATE;

    UPDATE `transaction`
    SET is_stable   = 1,
        stable_date = p_now
    WHERE transaction_id = p_transaction_id
      AND EXISTS (SELECT 1 FROM transaction_output WHERE transaction_id = p_transaction_id);

    UPDATE transaction_input
    SET is_double_spend   = CASE WHEN output_transaction_id = p_output_transaction_id AND output_shard_id = p_output_shard_id
                                      AND output_position = p_output_position THEN 1 ELSE 0 END,
        double_spend_date = CASE WHEN output_transaction_id = p_output_transaction_id AND output_shard_id = p_output_shard_id
                                      AND output_position = p_output_position THEN p_now END
    WHERE transaction_id = p_transaction_id
      AND EXISTS (SELECT 1 FROM `transaction` WHERE transaction_id = p_transaction_id)
      AND EXISTS (SELECT 1 FROM transaction_output WHERE transaction_id = p_transaction_id);

    UPDATE transaction_output
    SET is_spent          = 1,
        spent_date        = p_now,
        is_double_spend   = 1,
        double_spend_date = p_now,
        is_stable         = 1,
        stable_date       = p_now
    WHERE transaction_id = p_transaction_id
      AND EXISTS (SELECT 1 FROM `transaction` WHERE transaction_id = p_transaction_id);

    COMMIT;

    SELECT v_updated AS updated, v_stabilized AS stabilized;
END$$

-- resetTransaction: the transaction, its inputs and its outputs back to
-- unchecked (status 1, nothing stable, spent or double spent), in one transaction
CREATE PROCEDURE transaction_reset_transaction(IN p_transaction_id VARCHAR(50))
BEGIN
    DECLARE v_reopened INT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
    START TRANSACTION;
    UPDATE `transaction` SET stable_date = NULL, is_stable = 0, status = 1 WHERE transaction_id = p_transaction_id AND is_stable = 1;
    SET v_reopened = ROW_COUNT();
    IF v_reopened = 0 THEN
        UPDATE `transaction` SET stable_date = NULL, status = 1 WHERE transaction_id = p_transaction_id;
    END IF;
    UPDATE transaction_input SET double_spend_date = NULL, is_double_spend = 0, status = 1 WHERE transaction_id = p_transaction_id;
    UPDATE transaction_output SET stable_date = NULL, is_stable = 0, spent_date = NULL, is_spent = 0, double_spend_date = NULL, is_double_spend = 0, status = 1 WHERE transaction_id = p_transaction_id;
    COMMIT;
    SELECT v_reopened AS reopened;
END$$

-- updateTransactionAsStable: the transaction stable and not double spent, its
-- outputs stable with their spent marks read again from their spenders, and the
-- same for the transactions its inputs spend from, in one transaction. Report
-- only headers transitioning from unstable to stable. NULL means absent.
CREATE PROCEDURE transaction_update_transaction_as_stable(IN p_transaction_id VARCHAR(50), IN p_now BIGINT, IN p_positions JSON)
stable_write: BEGIN
    DECLARE v_stabilized INT DEFAULT NULL;
    DECLARE v_parents INT DEFAULT 0;
    DECLARE v_outputs INT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
    START TRANSACTION;
    SELECT 1 - is_stable INTO v_stabilized FROM `transaction` WHERE transaction_id = p_transaction_id FOR UPDATE;
    IF v_stabilized IS NULL THEN
        COMMIT;
        SELECT NULL AS stabilized, 0 AS parents;
        LEAVE stable_write;
    END IF;
    UPDATE `transaction` SET is_stable = 1, stable_date = p_now WHERE transaction_id = p_transaction_id;
    UPDATE transaction_input SET is_double_spend = 0, double_spend_date = NULL WHERE transaction_id = p_transaction_id;
    UPDATE transaction_output o
    LEFT JOIN (
        -- the earliest transaction spending each output, of those spending it
        -- with an output not unbound (3) nor double spent (SQLite takes its
        -- first row)
        SELECT i.output_transaction_id, i.output_position, MIN(t.transaction_date) AS spent_date
        FROM transaction_input i
        LEFT JOIN `transaction` t ON t.transaction_id = i.transaction_id
        WHERE i.output_transaction_id = p_transaction_id
          AND EXISTS (SELECT 1 FROM transaction_output o2 WHERE o2.transaction_id = i.transaction_id AND o2.status <> 3 AND o2.is_double_spend = 0)
        GROUP BY i.output_transaction_id, i.output_position
    ) s ON s.output_transaction_id = o.transaction_id AND s.output_position = o.output_position
    SET o.is_double_spend = 0, o.double_spend_date = NULL, o.is_stable = 1, o.stable_date = p_now,
        o.is_spent = s.output_transaction_id IS NOT NULL, o.spent_date = s.spent_date
    WHERE o.transaction_id = p_transaction_id;
    -- Require every signed output before committing, even if a copy changed
    -- after the caller inspected it. Maintenance calls pass NULL positions.
    SELECT COUNT(*) INTO v_outputs FROM transaction_output WHERE transaction_id = p_transaction_id FOR UPDATE;
    IF v_outputs = 0 OR (p_positions IS NOT NULL AND (
        v_outputs <> JSON_LENGTH(p_positions) OR EXISTS (
            SELECT 1 FROM JSON_TABLE(p_positions, '$[*]' COLUMNS (pos INT PATH '$')) signed_output
            LEFT JOIN transaction_output o ON o.transaction_id = p_transaction_id AND o.output_position = signed_output.pos
            WHERE o.output_position IS NULL
        ))) OR NOT EXISTS (SELECT 1 FROM `transaction` WHERE transaction_id = p_transaction_id AND is_stable = 1)
        OR EXISTS (SELECT 1 FROM transaction_output WHERE transaction_id = p_transaction_id
                   AND (is_stable <> 1 OR is_double_spend <> 0 OR double_spend_date IS NOT NULL))
        OR EXISTS (SELECT 1 FROM transaction_input WHERE transaction_id = p_transaction_id
                   AND (is_double_spend <> 0 OR double_spend_date IS NOT NULL)) THEN
        SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'incomplete transaction during stable write';
    END IF;
    UPDATE transaction_output o
    LEFT JOIN (
        -- the earliest transaction spending each output, of those spending it
        -- with an output not unbound (3) nor double spent (SQLite takes its
        -- first row)
        SELECT i.output_transaction_id, i.output_position, MIN(t.transaction_date) AS spent_date
        FROM (SELECT DISTINCT output_transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id) source
        INNER JOIN transaction_input i ON i.output_transaction_id = source.output_transaction_id
        LEFT JOIN `transaction` t ON t.transaction_id = i.transaction_id
        WHERE TRUE
          AND EXISTS (SELECT 1 FROM transaction_output o2 WHERE o2.transaction_id = i.transaction_id AND o2.status <> 3 AND o2.is_double_spend = 0)
        GROUP BY i.output_transaction_id, i.output_position
    ) s ON s.output_transaction_id = o.transaction_id AND s.output_position = o.output_position
    SET o.is_double_spend = 0, o.double_spend_date = NULL, o.is_stable = 1, o.stable_date = p_now,
        o.is_spent = s.output_transaction_id IS NOT NULL, o.spent_date = s.spent_date
    WHERE o.transaction_id IN (SELECT output_transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id);
    UPDATE `transaction` SET stable_date = p_now
    WHERE transaction_id IN (SELECT output_transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id) AND is_stable = 1;
    UPDATE `transaction` SET is_stable = 1, stable_date = p_now
    WHERE transaction_id IN (SELECT output_transaction_id FROM transaction_input WHERE transaction_id = p_transaction_id) AND is_stable = 0;
    SET v_parents = ROW_COUNT();
    COMMIT;
    SELECT v_stabilized AS stabilized, v_parents AS parents;
END$$

-- setPathAsStableFrom: every transaction reached from the transaction through
-- its inputs, by an input of status 1 (the transaction itself included), made
-- stable and not double spent, with its outputs' spent marks read again from
-- their spenders, in one transaction. The chain is one WITH RECURSIVE read once
-- (SQLite's temporary table, per connection on MySQL, so no lock); a spender in
-- the chain counts as not double spent, as it is once the statement is done
CREATE PROCEDURE transaction_set_path_as_stable_from(IN p_transaction_id VARCHAR(50), IN p_now BIGINT)
BEGIN
    DECLARE v_chain JSON;
    DECLARE v_depth BIGINT DEFAULT @@SESSION.cte_max_recursion_depth;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN SET SESSION cte_max_recursion_depth = v_depth; ROLLBACK; RESIGNAL; END;
    -- the chain runs as deep as the ledger (SQLite has no limit)
    SET SESSION cte_max_recursion_depth = 4294967295;
    START TRANSACTION;
    SELECT COALESCE(JSON_ARRAYAGG(chain.transaction_id), JSON_ARRAY()) INTO v_chain
    FROM (
        WITH RECURSIVE transaction_input_chain (transaction_id, status) AS (
            SELECT CAST(p_transaction_id AS CHAR(50)) COLLATE utf8mb4_0900_bin, 1
            UNION
            SELECT i.output_transaction_id, i.status
            FROM transaction_input i
            INNER JOIN transaction_input_chain c ON i.transaction_id = c.transaction_id
        )
        SELECT DISTINCT transaction_id FROM transaction_input_chain WHERE status = 1
    ) chain;
    SET SESSION cte_max_recursion_depth = v_depth;
    UPDATE `transaction` t
    INNER JOIN JSON_TABLE(v_chain, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS c ON c.transaction_id = t.transaction_id
    SET t.is_stable = 1, t.stable_date = p_now;
    UPDATE transaction_input i
    INNER JOIN JSON_TABLE(v_chain, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS c ON c.transaction_id = i.transaction_id
    SET i.is_double_spend = 0, i.double_spend_date = NULL;
    UPDATE transaction_output o
    INNER JOIN JSON_TABLE(v_chain, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS c ON c.transaction_id = o.transaction_id
    LEFT JOIN (
        -- the earliest transaction spending each output, of those spending it
        -- with an output not unbound (3) nor double spent (SQLite takes its
        -- first row)
        SELECT i.output_transaction_id, i.output_position, MIN(t.transaction_date) AS spent_date
        FROM JSON_TABLE(v_chain, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS source
        INNER JOIN transaction_input i ON i.output_transaction_id = source.transaction_id
        LEFT JOIN `transaction` t ON t.transaction_id = i.transaction_id
        WHERE EXISTS (
            SELECT 1 FROM transaction_output o2
            WHERE o2.transaction_id = i.transaction_id AND o2.status <> 3
              AND (o2.is_double_spend = 0 OR o2.transaction_id IN (SELECT transaction_id FROM JSON_TABLE(v_chain, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS spender))
        )
        GROUP BY i.output_transaction_id, i.output_position
    ) s ON s.output_transaction_id = o.transaction_id AND s.output_position = o.output_position
    SET o.is_double_spend = 0, o.double_spend_date = NULL, o.is_stable = 1, o.stable_date = p_now,
        o.is_spent = s.output_transaction_id IS NOT NULL, o.spent_date = s.spent_date;
    COMMIT;
END$$

-- deleteTransactions: every row of the transactions listed (a JSON array of
-- transaction ids), in one transaction
CREATE PROCEDURE transaction_delete_transactions(IN p_transactions JSON)
BEGIN
    DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
    START TRANSACTION;
    DELETE i FROM transaction_input i
    INNER JOIN JSON_TABLE(p_transactions, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS d ON d.transaction_id = i.transaction_id;
    DELETE o FROM transaction_output o
    INNER JOIN JSON_TABLE(p_transactions, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS d ON d.transaction_id = o.transaction_id;
    DELETE a FROM transaction_output_attribute a
    INNER JOIN JSON_TABLE(p_transactions, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS d ON d.transaction_id = a.transaction_id;
    DELETE g FROM transaction_signature g
    INNER JOIN JSON_TABLE(p_transactions, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS d ON d.transaction_id = g.transaction_id;
    DELETE p FROM transaction_parent p
    INNER JOIN JSON_TABLE(p_transactions, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS d ON d.transaction_id = p.transaction_id_child;
    DELETE t FROM `transaction` t
    INNER JOIN JSON_TABLE(p_transactions, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS d ON d.transaction_id = t.transaction_id;
    COMMIT;
END$$

-- timeoutTransaction: the transaction's inputs, outputs and signatures removed
-- and the transaction marked timed out and stable, in one transaction
-- (develop's method is switched off: "TODO: enable transaction timeout")
CREATE PROCEDURE transaction_timeout_transaction(IN p_transaction_id VARCHAR(50), IN p_now BIGINT)
BEGIN
    DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
    START TRANSACTION;
    DELETE FROM transaction_input WHERE transaction_id = p_transaction_id;
    DELETE FROM transaction_output WHERE transaction_id = p_transaction_id;
    DELETE FROM transaction_signature WHERE transaction_id = p_transaction_id;
    UPDATE `transaction` SET timeout_date = p_now, is_timeout = 1, stable_date = p_now, is_stable = 1 WHERE transaction_id = p_transaction_id;
    COMMIT;
END$$

-- expireTransactionsOnShard: up to 1,000 transactions of status 1 dated at or
-- before p_expire_time, none with an unstable output of the wallet's keys
-- (p_address_key_identifiers, a JSON array) nor an input of those keys while it
-- has an unstable output, set to status 2 with their inputs and outputs, in
-- one transaction. SQLite's temporary table becomes a JSON list read once.
-- With p_notify (EXTERNAL_API_NOTIFICATION) it first answers the expired
-- transactions with an output of those keys, not of a version with b, one row
-- per output, for the node to notify (transaction_hibernate); else no rows
CREATE PROCEDURE transaction_expire_transactions_on_shard(IN p_expire_time BIGINT, IN p_address_key_identifiers JSON, IN p_notify TINYINT)
BEGIN
    DECLARE v_expired JSON;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION BEGIN ROLLBACK; RESIGNAL; END;
    START TRANSACTION;
    SELECT COALESCE(JSON_ARRAYAGG(expired.transaction_id), JSON_ARRAY()) INTO v_expired
    FROM (
        SELECT t.transaction_id
        FROM `transaction` t
        WHERE t.transaction_date <= p_expire_time
          AND t.status = 1 AND t.is_stable = 1 AND t.create_date <= p_expire_time
          AND NOT EXISTS (
              SELECT 1 FROM transaction_output o
              WHERE o.transaction_id = t.transaction_id AND o.is_stable = 0
                AND o.address_key_identifier IN (SELECT k.address_key_identifier FROM JSON_TABLE(p_address_key_identifiers, '$[*]' COLUMNS (address_key_identifier VARCHAR(34) COLLATE utf8mb4_0900_bin PATH '$')) AS k)
          )
          AND NOT EXISTS (
              SELECT 1 FROM transaction_input i
              INNER JOIN transaction_output o ON o.transaction_id = t.transaction_id
              WHERE i.transaction_id = t.transaction_id AND o.is_stable = 0
                AND i.address_key_identifier IN (SELECT ki.address_key_identifier FROM JSON_TABLE(p_address_key_identifiers, '$[*]' COLUMNS (address_key_identifier VARCHAR(34) COLLATE utf8mb4_0900_bin PATH '$')) AS ki)
          )
        LIMIT 1000
    ) expired;
    SELECT o.transaction_id
    FROM JSON_TABLE(v_expired, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS e
    INNER JOIN `transaction` t ON t.transaction_id = e.transaction_id
    INNER JOIN transaction_output o ON o.transaction_id = t.transaction_id
    WHERE p_notify = 1
      AND o.address_key_identifier IN (SELECT kn.address_key_identifier FROM JSON_TABLE(p_address_key_identifiers, '$[*]' COLUMNS (address_key_identifier VARCHAR(34) COLLATE utf8mb4_0900_bin PATH '$')) AS kn)
      AND t.`version` NOT LIKE '%b%';
    UPDATE transaction_output o
    INNER JOIN JSON_TABLE(v_expired, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS e ON e.transaction_id = o.transaction_id
    SET o.status = 2;
    UPDATE transaction_input i
    INNER JOIN JSON_TABLE(v_expired, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS e ON e.transaction_id = i.transaction_id
    SET i.status = 2;
    UPDATE `transaction` t
    INNER JOIN JSON_TABLE(v_expired, '$[*]' COLUMNS (transaction_id VARCHAR(50) COLLATE utf8mb4_0900_bin PATH '$')) AS e ON e.transaction_id = t.transaction_id
    SET t.status = 2;
    COMMIT;
END$$

DELIMITER ;
