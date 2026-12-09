-- The cloud-notice repository's indexes on MySQL (database/repositories/mysql/cloud-notice.js),
-- one for each way it reads, each proven by EXPLAIN (tickets node-112 on).
-- An index already there is kept on every start.

-- listNoticeWithHost: WHERE subject = ? AND status = 1 AND end_date > ?; listNotice by subject [and status]
CREATE INDEX idx_cloud_notice_subject_status_end_date ON cloud_notice (`subject`, `status`, end_date);
-- listNotice as the node calls it: WHERE status = ? ORDER BY create_date
CREATE INDEX idx_cloud_notice_status_create_date ON cloud_notice (`status`, create_date);
-- removeExpiredNotice: WHERE end_date <= ?
CREATE INDEX idx_cloud_notice_end_date ON cloud_notice (end_date);
