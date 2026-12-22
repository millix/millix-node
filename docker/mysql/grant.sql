-- The node's user may make and use every database whose name begins with
-- "millix": the main database (millix, on the test network millix_testnet),
-- one for each shard (millix_shard_...) and one for the job engine
-- (millix_job_engine). It needs nothing else on the server.
GRANT ALL PRIVILEGES ON `millix%`.* TO 'millix'@'%';
-- And, once, on a server that keeps a binary log (MySQL's default): the node may
-- make triggers in its own databases, which it needs to go back to SQLite while
-- it runs (README, Switching a node between SQLite and MySQL).
SET PERSIST log_bin_trust_function_creators = 1;
