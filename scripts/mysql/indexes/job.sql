-- scripts/mysql/indexes/job.sql: the job engine's indexes, each made for the statements of
-- database/repositories/mysql/job.js that read by it (from EXPLAIN on millix_explain_job_engine).

-- getObject: object by its name
CREATE INDEX idx_object_object_name ON `object` (object_name);
