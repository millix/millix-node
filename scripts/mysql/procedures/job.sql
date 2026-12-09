-- scripts/mysql/procedures/job.sql: the job engine's stored procedures, each a method of
-- database/repositories/mysql/job.js that sends several statements, written by hand for MySQL.

-- cleanAll: empties the job engine's tables, in one transaction
DELIMITER //
CREATE PROCEDURE job_clean_all()
BEGIN
    DECLARE EXIT HANDLER FOR SQLEXCEPTION
    BEGIN
        ROLLBACK;
        RESIGNAL;
    END;
    START TRANSACTION;
    DELETE FROM job_group;
    DELETE FROM job;
    DELETE FROM `object`;
    DELETE FROM job_type;
    DELETE FROM job_group;
    DELETE FROM job_processor;
    COMMIT;
END //
DELIMITER ;
