-- scripts/mysql/indexes/job.sql: the job engine's indexes, each made for the statements of
-- database/repositories/mysql/job.js that read by it (from EXPLAIN on millix_explain_job_engine).

-- getObject: object by its name
CREATE INDEX idx_object_object_name ON `object` (object_name);

-- lockJobObject, unlockJobObject: a job's objects by the job (the unique key leads with object_id)
CREATE INDEX idx_job_object_job_id ON job_object (job_id);

-- getJobTypeID: a job type by its name
CREATE INDEX idx_job_type_job_type ON job_type (job_type);

-- getJobReadyToRun: a processor's jobs ready to run (status 1, not in progress), by priority
CREATE INDEX idx_job_ready ON job (processor_id, status, in_progress, priority);
