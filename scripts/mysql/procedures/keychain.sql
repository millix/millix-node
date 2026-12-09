-- The keychain repository's methods of several statements, each one procedure
-- written by hand for MySQL (database/repositories/mysql/keychain.js calls them).

-- addAddress: the keychain row, the keychain address and the address's
-- attributes ([type id, value] each, in p_attributes), in one transaction. As
-- on SQLite, a keychain row or keychain address already there is not an
-- error of its own (the caller fails only when both are refused), and an
-- attribute already there is kept, except the public key (p_key_type_id): one
-- unbound (status 3) or not the one given is replaced by it, bound (status 1).
-- The caller passes only a public key it verified as the address's, so a key
-- already there is the address's own exactly when it is the one given.
-- Answers whether the keychain row and the keychain address were refused.
DELIMITER $$
CREATE PROCEDURE keychain_add_address(IN p_wallet_id VARCHAR(44), IN p_is_change TINYINT, IN p_address_position BIGINT,
                                      IN p_address_base VARCHAR(34), IN p_address_version VARCHAR(4), IN p_address_key_identifier VARCHAR(34),
                                      IN p_status INT, IN p_key_type_id VARCHAR(20), IN p_attributes JSON)
BEGIN
    DECLARE v_keychain_failed TINYINT DEFAULT 0;
    DECLARE v_keychain_address_failed TINYINT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    BEGIN
        DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET v_keychain_failed = 1;
        INSERT INTO keychain (wallet_id, is_change, address_position, address_base, status)
        VALUES (p_wallet_id, p_is_change, p_address_position, p_address_base, p_status);
    END;
    BEGIN
        DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET v_keychain_address_failed = 1;
        INSERT INTO keychain_address (address, address_base, address_version, address_key_identifier, status)
        VALUES (CONCAT(p_address_base, p_address_version, p_address_key_identifier), p_address_base, p_address_version, p_address_key_identifier, p_status);
    END;
    BEGIN
        DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN END;
        INSERT INTO address_attribute (address_base, address_attribute_type_id, value)
        SELECT p_address_base, attribute.type_id, attribute.value
        FROM JSON_TABLE(p_attributes, '$[*]' COLUMNS (type_id VARCHAR(20) PATH '$[0]', value MEDIUMTEXT PATH '$[1]')) AS attribute
        ON DUPLICATE KEY UPDATE
            status = IF(address_attribute.address_attribute_type_id = p_key_type_id
                            AND (address_attribute.status = 3 OR address_attribute.value <> attribute.value), 1, address_attribute.status),
            value  = IF(address_attribute.address_attribute_type_id = p_key_type_id, attribute.value, address_attribute.value);
    END;
    COMMIT;
    SELECT v_keychain_failed AS keychain_failed, v_keychain_address_failed AS keychain_address_failed;
END$$
DELIMITER ;

-- activateAndGetNextAddress: the wallet's first inactive address (by position;
-- LIMIT 1 on its rows with attributes, so one attribute at most, as on
-- SQLite) is made active in keychain_address and keychain, in one
-- transaction. Answers its row as it was read; no row when the wallet has none.
DELIMITER $$
CREATE PROCEDURE keychain_activate_and_get_next_address(IN p_wallet_id VARCHAR(44))
BEGIN
    DECLARE v_address VARCHAR(72);
    DECLARE v_address_base VARCHAR(34);
    DECLARE v_address_version VARCHAR(4);
    DECLARE v_address_key_identifier VARCHAR(34);
    DECLARE v_wallet_id VARCHAR(44);
    DECLARE v_address_position BIGINT;
    DECLARE v_is_change TINYINT;
    DECLARE v_status INT;
    DECLARE v_create_date BIGINT;
    DECLARE v_attribute_type VARCHAR(255);
    DECLARE v_attribute_value MEDIUMTEXT;
    DECLARE v_attribute_status INT;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    SELECT ka.address, ka.address_base, ka.address_version, ka.address_key_identifier, k.wallet_id, k.address_position, k.is_change, ka.status, ka.create_date,
           atp.attribute_type, at.value, at.status
    INTO v_address, v_address_base, v_address_version, v_address_key_identifier, v_wallet_id, v_address_position, v_is_change, v_status, v_create_date,
         v_attribute_type, v_attribute_value, v_attribute_status
    FROM keychain AS k INNER JOIN keychain_address AS ka ON k.address_base = ka.address_base
    LEFT JOIN address_attribute AS at ON at.address_base = k.address_base
    LEFT JOIN address_attribute_type AS atp ON atp.address_attribute_type_id = at.address_attribute_type_id
    WHERE ka.status = 0 AND k.wallet_id = p_wallet_id
    ORDER BY k.address_position
    LIMIT 1
    FOR UPDATE OF k, ka;
    IF v_address_base IS NOT NULL THEN
        UPDATE keychain_address SET status = 1 WHERE address_base = v_address_base;
        UPDATE keychain SET status = 1 WHERE address_base = v_address_base;
    END IF;
    COMMIT;
    IF v_address_base IS NOT NULL THEN
        SELECT v_address AS address, v_address_base AS address_base, v_address_version AS address_version, v_address_key_identifier AS address_key_identifier,
               v_wallet_id AS wallet_id, v_address_position AS address_position, v_is_change AS is_change, v_status AS status, v_create_date AS create_date,
               v_attribute_type AS attribute_type, v_attribute_value AS attribute_value, v_attribute_status AS attribute_status;
    END IF;
END$$
DELIMITER ;
