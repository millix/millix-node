-- The cloud-broker repository's methods of several statements, each one
-- procedure written by hand for MySQL (database/repositories/mysql/cloud-broker.js
-- calls them).

-- addPayout: a payout transaction and what it paid each exit node are
-- recorded, and each exit node's paid totals grow by its payment. The payment
-- list comes as one JSON array [{address_key_identifier, amount, amount_trial}],
-- read as rows by JSON_TABLE; each exit node is updated by its primary key.
-- The writes are one transaction.
DELIMITER $$
CREATE PROCEDURE cloud_broker_add_payout(IN p_transaction_id VARCHAR(50), IN p_payment_list JSON, IN p_now BIGINT)
BEGIN
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    INSERT INTO cloud_broker_payout (transaction_id, address_key_identifier, amount, amount_trial, create_date)
    SELECT p_transaction_id, payment.address_key_identifier, payment.amount, payment.amount_trial, p_now
    FROM JSON_TABLE(p_payment_list, '$[*]' COLUMNS (
        address_key_identifier VARCHAR(34) PATH '$.address_key_identifier',
        amount BIGINT PATH '$.amount',
        amount_trial BIGINT PATH '$.amount_trial' DEFAULT '0' ON EMPTY
    )) AS payment;
    UPDATE cloud_broker_host
        INNER JOIN JSON_TABLE(p_payment_list, '$[*]' COLUMNS (
            address_key_identifier VARCHAR(34) PATH '$.address_key_identifier',
            amount BIGINT PATH '$.amount',
            amount_trial BIGINT PATH '$.amount_trial' DEFAULT '0' ON EMPTY
        )) AS payment ON cloud_broker_host.address_key_identifier = payment.address_key_identifier
    SET cloud_broker_host.amount_paid       = cloud_broker_host.amount_paid + payment.amount,
        cloud_broker_host.amount_paid_trial = cloud_broker_host.amount_paid_trial + payment.amount_trial,
        cloud_broker_host.update_date       = p_now;
    COMMIT;
END$$
DELIMITER ;

-- setTrialBlockList: the exit nodes the trial does not extend to become the
-- list given; nodes already on it keep the date they were added. The list
-- comes as one JSON array of key identifiers, read as rows by JSON_TABLE.
-- The writes are one transaction.
DELIMITER $$
CREATE PROCEDURE cloud_broker_set_trial_block_list(IN p_key_identifier_list JSON, IN p_now BIGINT)
BEGIN
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    DELETE FROM cloud_broker_trial_block
    WHERE address_key_identifier NOT IN (
        SELECT listed.address_key_identifier
        FROM JSON_TABLE(p_key_identifier_list, '$[*]' COLUMNS (address_key_identifier VARCHAR(34) PATH '$')) AS listed
    );
    INSERT INTO cloud_broker_trial_block (address_key_identifier, create_date)
    SELECT listed.address_key_identifier, p_now
    FROM JSON_TABLE(p_key_identifier_list, '$[*]' COLUMNS (address_key_identifier VARCHAR(34) PATH '$')) AS listed
    ON DUPLICATE KEY UPDATE create_date = cloud_broker_trial_block.create_date;
    COMMIT;
END$$
DELIMITER ;
