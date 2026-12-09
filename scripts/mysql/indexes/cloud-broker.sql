-- The cloud-broker repository's indexes on MySQL (database/repositories/mysql/cloud-broker.js),
-- one for each way it reads, each proven by EXPLAIN (tickets node-119 on).
-- An index already there is kept on every start.

-- listPayoutSummaryByHost: GROUP BY address_key_identifier summing amount,
-- amount_trial, counting transaction_id, MAX(create_date): every column it
-- reads is in the index, so the payouts are summed in its order, no row read
CREATE INDEX idx_cloud_broker_payout_summary ON cloud_broker_payout (address_key_identifier, amount, amount_trial, create_date);
-- listTrialBlock: every row ORDER BY create_date, address_key_identifier: read in
-- this index's order, no sort
CREATE INDEX idx_cloud_broker_trial_block_create_date ON cloud_broker_trial_block (create_date, address_key_identifier);
