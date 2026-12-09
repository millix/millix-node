-- The node repository's indexes on MySQL (database/repositories/mysql/node.js),
-- each made for a statement that reads by it. A start runs this file again;
-- an index already there is passed over.

-- getConnectionStatistics: only the nodes heard from in the last day
CREATE INDEX idx_node_update_date ON `node` (update_date);

-- listNodeAttribute by attribute_type: the type's rows only (the primary
-- key leads with node_id)
CREATE INDEX idx_node_attribute_type ON node_attribute (attribute_type_id);
