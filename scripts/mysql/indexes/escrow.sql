-- The escrow repository's indexes on MySQL (database/repositories/mysql/escrow.js),
-- one for each way it reads, each proven by EXPLAIN (tickets node-108 on).
-- An index already there is kept on every start.

-- getEscrow: WHERE address_base = ?
CREATE INDEX idx_escrow_address_base ON escrow (address_base);
-- listEscrow as the node calls it: WHERE status = ?
CREATE INDEX idx_escrow_status ON escrow (status);
