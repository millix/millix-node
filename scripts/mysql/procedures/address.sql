-- The address repository's methods of several statements, each one procedure
-- written by hand for MySQL (database/repositories/mysql/address.js calls them).

-- addAddressVersion: when the new version is the default, no other version is;
-- the version is added; its row is answered (the repository keeps it when it
-- is of the node's network). The writes are one transaction.
DELIMITER $$
CREATE PROCEDURE address_add_address_version(IN p_version VARCHAR(4), IN p_is_main_network TINYINT, IN p_regex_pattern MEDIUMTEXT,
                                             IN p_is_default TINYINT, IN p_clear_default TINYINT)
BEGIN
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    IF p_clear_default THEN
        UPDATE address_version SET is_default = 0;
    END IF;
    INSERT INTO address_version (version, is_main_network, regex_pattern, is_default)
    VALUES (p_version, p_is_main_network, p_regex_pattern, p_is_default);
    COMMIT;
    SELECT * FROM address_version
    WHERE version = p_version AND is_main_network = p_is_main_network AND regex_pattern = p_regex_pattern AND is_default = p_is_default;
END$$
DELIMITER ;
