-- The node repository's methods of several statements, each one procedure
-- written by hand for MySQL (database/repositories/mysql/node.js calls them).

-- addNode: the node is added; when that fails and the node has an id (it is
-- there already), the node's row takes the values given (a NULL leaves its
-- column as it is) and the update_date. node_port_api is not updated, as on
-- SQLite. Without an id the failure is passed on. The writes are one
-- transaction.
DELIMITER $$
CREATE PROCEDURE node_add_node(IN p_node_id VARCHAR(34), IN p_node_prefix VARCHAR(10), IN p_node_address VARCHAR(45),
                               IN p_node_port BIGINT, IN p_node_port_api BIGINT, IN p_status INT, IN p_update_date BIGINT)
BEGIN
    DECLARE v_failed TINYINT DEFAULT 0;
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    BEGIN
        DECLARE CONTINUE HANDLER FOR SQLEXCEPTION SET v_failed = 1;
        INSERT INTO node (node_prefix, node_address, node_port, node_port_api, node_id, status)
        VALUES (p_node_prefix, p_node_address, p_node_port, p_node_port_api, p_node_id, COALESCE(p_status, 1));
    END;
    IF v_failed THEN
        IF p_node_id IS NULL THEN
            SIGNAL SQLSTATE '23000' SET MESSAGE_TEXT = 'node_add_node: the node was not added and has no id';
        END IF;
        UPDATE node
        SET status       = COALESCE(p_status, status),
            node_prefix  = COALESCE(p_node_prefix, node_prefix),
            node_address = COALESCE(p_node_address, node_address),
            node_port    = COALESCE(p_node_port, node_port),
            update_date  = p_update_date
        WHERE node_id = p_node_id;
    END IF;
    COMMIT;
END$$
DELIMITER ;
