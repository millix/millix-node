-- The cloud-pass repository's indexes on MySQL (database/repositories/mysql/cloud-pass.js),
-- one for each way it reads, each proven by EXPLAIN (tickets node-115 on). The
-- unique key on certificate_id (schema/main.sql) serves getPassByCertificate.
-- An index already there is kept on every start.

-- listPass as the node calls it: WHERE status = ? ORDER BY create_date desc
CREATE INDEX idx_cloud_pass_status_create_date ON cloud_pass (`status`, create_date);
-- listUnreportedVPNCertificate: WHERE (receipt_sequence > reported_sequence) = 1,
-- an index on the comparison itself (on 5,000 rows EXPLAIN reads 10, not all)
CREATE INDEX idx_cloud_vpn_certificate_unreported ON cloud_vpn_certificate ((receipt_sequence > reported_sequence));
