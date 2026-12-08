-- scripts/mysql/procedures/transaction.sql: the transaction repository's writing methods that take several
-- statements, each one stored procedure, written by hand for MySQL (the transaction-write lane, Dec 8).
-- Loaded into every shard's database (and the main one, which holds shard zero's tables) on each start: a
-- procedure is dropped and made again.

DELIMITER $$

-- transaction_store(transaction): stores a transaction's own rows in one transaction, as
-- addTransactionFromObject stores them on SQLite (ticket node-020): its transaction row (addTransaction),
-- its parents (addTransactionParent) and its signatures (addTransactionSignature).
--
-- transaction is the transaction as the node holds it, with the values its caller decides:
--   transaction_id, shard_id, payload_hash, version, node_id_origin, node_id_proxy,
--   transaction_date (seconds), parent_date, stable_date, timeout_date (seconds or null),
--   status (null: 1), create_date (seconds; null: now),
--   transaction_parent_list: [transaction id, ...],
--   transaction_signature_list: [{address_base, signature, status (null: 1), create_date (null: now),
--                                 signer_data (text or null)}, ...]
--
-- A transaction or a parent already stored is kept as it is (SQLite's insert fails and the node goes on). A
-- signature already stored is kept, unless the same signature comes again marked unbound (status 3) or with
-- signer data it lacks: then it takes that mark and that data (SQLite's ON CONFLICT ... DO UPDATE ... WHERE).
CREATE PROCEDURE transaction_store(IN p_transaction JSON)
BEGIN
    DECLARE v_transaction_id VARCHAR(50) DEFAULT JSON_VALUE(p_transaction, '$.transaction_id');
    DECLARE v_shard_id VARCHAR(50) DEFAULT JSON_VALUE(p_transaction, '$.shard_id');
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;

    START TRANSACTION;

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
           t.parent_date,
           IF(COALESCE(t.parent_date, 0) <> 0, 1, 0),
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

    INSERT IGNORE INTO transaction_parent (transaction_id_child, transaction_id_parent, shard_id)
    SELECT v_transaction_id, p.transaction_id_parent, v_shard_id
    FROM JSON_TABLE(p_transaction, '$.transaction_parent_list[*]' COLUMNS (
        transaction_id_parent VARCHAR(50) PATH '$'
        )) AS p;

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
END$$

DELIMITER ;
