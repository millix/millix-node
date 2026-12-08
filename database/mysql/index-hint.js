import config from '../../core/config/config';

// The index a few hot wallet reads use on MySQL, named in the statement.
//
// MySQL's planner, asked for a busy wallet's balance, spendable outputs or
// transaction list, takes the narrow index (address_key_identifier,
// create_date) or the output's unique key and reads every output row behind
// it; the indexes scripts/initialize-millix-shard-mysql.sql gives these reads
// hold every column they need (covering), so the rows are never read. The
// planner's estimate does not see that, so the statement names the index.
//
// On SQLite nothing is added: the normal version's statements are as they were.
export const forceIndex = name => config.DATABASE_ENGINE === 'mysql' ? ` FORCE INDEX (${name})` : '';

// transaction_output by wallet, then stable, spent, double spend, status,
// with the transaction id, amount and address in the index
export const walletOutputIndex = () => forceIndex('idx_transaction_output_aki_is_stable_is_spent_status');

// transaction_output by transaction, then wallet and position, with the amount in the index
export const transactionOutputIndex = () => forceIndex('idx_transaction_output_transaction_id_address_key_identifier');
