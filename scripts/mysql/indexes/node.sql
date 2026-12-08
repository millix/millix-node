-- The node repository's indexes on MySQL (database/repositories/mysql/node.js),
-- each made for a statement that reads by it. A start runs this file again;
-- an index already there is passed over.

-- getConnectionStatistics: only the nodes heard from in the last day
CREATE INDEX idx_node_update_date ON `node` (update_date);
