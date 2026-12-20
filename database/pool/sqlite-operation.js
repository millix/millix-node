// Only report known labels. SQL may contain inline identifiers, addresses
// and transaction IDs even when most values are bound separately.
const tables = new Set([
    'transaction', 'transaction_input', 'transaction_output', 'transaction_signature',
    'transaction_output_attribute', 'transaction_parent', 'transaction_input_chain',
    'transaction_expired', 'transaction_unspent', 'address', 'address_attribute',
    'wallet', 'keychain', 'keychain_address', 'node', 'node_attribute', 'shard',
    'shard_attribute', 'job', 'job_object', 'config', 'escrow'
]);

const maintenance = [
    [/^PRAGMA\s+wal_checkpoint\b/i, 'wal_checkpoint'],
    [/^VACUUM\b/i, 'vacuum'],
    [/^DROP TABLE IF EXISTS transaction_input_chain\b/i, 'setPathAsStableFrom'],
    [/^DROP TABLE IF EXISTS transaction_expired\b/i, 'expireTransactionsOnShard'],
    [/^UPDATE transaction_output SET status\s*=\s*2\b/i, 'expireTransactionsOnShard'],
    [/^CREATE TEMPORARY TABLE transaction_unspent\b/i, 'checkup'],
    [/^(?:SELECT MAX\(checkup\.id\)|UPDATE transaction_output AS checkup\b)/i, 'checkup'],
    [/^SELECT o\.rowid AS cursor, o\.create_date AS cursor_date, o\.transaction_id\b/i, 'spendQueuePage'],
    [/^SELECT MAX\(wallet_sync\.r\) AS cursor, ts,/i, 'walletSyncOutputs'],
    [/^SELECT MAX\(wallet_sync\.r\) AS cursor, COUNT\(/i, 'walletSyncInputs'],
    [/^SELECT (?:address_key_identifier|address), SUM\(balance_(?:stable|pending)\) as balance_/i, 'allBalances'],
    [/^SELECT DISTINCT t\.\* FROM `transaction` t INNER JOIN transaction_output o\b/i, 'walletUnstable'],
    [/^SELECT transaction_output\.\*, `transaction`\.transaction_date, `transaction`\.create_date as transaction_create_date/i, 'listTransactionOutput'],
    [/^SELECT transaction_output\.\*, `transaction`\.transaction_date FROM transaction_output INNER JOIN/i, 'freeOutputs'],
    [/^SELECT o\.transaction_id FROM transaction_output o LEFT JOIN transaction_input i\b/i, 'walletLeaves'],
    [/^SELECT \* FROM transaction_output WHERE transaction_id = \?$/i, 'getTransactionOutputs'],
    [/^SELECT \* FROM transaction_output WHERE transaction_id = \? AND output_position = \?$/i, 'getTransactionOutput'],
    [/^SELECT MIN\(amount\) AS v_min, MAX\(amount\) AS v_max FROM transaction_output\b/i, 'getSuggestedNetworkFee'],
    [/^SELECT COALESCE\(SUM\(AMOUNT\), 0\) AS amount FROM transaction_output\b/i, 'balance'],
    [/^SELECT COUNT\(1\) AS count FROM transaction_output INNER JOIN/i, 'countWalletFreeOutput'],
    [/^SELECT COUNT\(\*\) AS transaction_count FROM transaction_output o WHERE o\.address_key_identifier = \?/i, 'receivedOutputCount'],
    [/^SELECT \* FROM transaction_output WHERE transaction_id IN \(/i, 'batchOutputs'],
    [/^SELECT t\.\*, \(SELECT JSON_GROUP_ARRAY\(JSON_OBJECT\('input_position'/i, 'validationTransaction'],
    [/^SELECT transaction_id AS transaction_id, 0 AS part, JSON_ARRAY\(shard_id,/i, 'validationMetadata'],
    [/^INSERT OR REPLACE INTO node_attribute \(node_id, attribute_type_id, value\)/i, 'addNodeAttribute'],
    [/^SELECT \(SELECT COUNT\(\*\) FROM `transaction` t WHERE t\.is_stable = 0 AND t\.status <> 3 AND t\.create_date < \?/i, 'consensusBacklog'],
    [/^SELECT (?:i\.transaction_id, i\.output_transaction_id, i\.output_position|JSON_GROUP_ARRAY\(JSON_ARRAY\(i\.transaction_id, s\.key\)\) AS spends) FROM /i, 'competingInputs'],
    [/^UPDATE ['"`]?transaction['"`]? AS t SET is_stable\s*=\s*1\b/i, 'updateTransactionAsStable'],
    [/^SELECT output_transaction_id FROM main\.transaction_input WHERE output_transaction_id > \? ORDER BY/i, 'ledgerAudit'],
    [/^SELECT output_transaction_id, output_position, COUNT\(DISTINCT transaction_id\) AS spender_count\b/i, 'ledgerAudit'],
    [/^SELECT i\.transaction_id, i\.output_transaction_id, i\.output_position, i\.output_transaction_date\b/i, 'ledgerAudit']
];

// Called only for slow jobs. A transaction occupies one connection for
// the whole batch, so identify it by its first statement and batch size.
export function describeOperation({type, data}) {
    const batch = type === 'transaction' && Array.isArray(data.parameters) ? data.parameters : null;
    const sql = batch ? batch[0]?.sql : data.sql;
    const head = typeof sql === 'string' ? sql.slice(0, 512).trim().replace(/\s+/g, ' ') : '';
    const statement = /^(SELECT|INSERT|REPLACE|UPDATE|DELETE|WITH|PRAGMA|VACUUM|CREATE|ALTER|DROP|ANALYZE|REINDEX)\b/i.exec(head)?.[1];
    const table = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE(?: IF (?:NOT )?EXISTS)?) (?:(?:main|shard_zero)\.)?['"`\[]?(\w+)/i.exec(head)?.[1].toLowerCase();
    const label = maintenance.find(([pattern]) => pattern.test(head));
    const info = {operation: type, statement: statement?.toUpperCase() || 'other'};
    if (tables.has(table)) {
        info.table = table;
    }
    if (label) {
        info.maintenance = label[1];
    }
    if (batch) {
        info.statements = batch.length;
    }
    return info;
}
