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
    [/^SELECT \(SELECT COUNT\(\*\) FROM `transaction` t WHERE t\.is_stable = 0 AND t\.status <> 3 AND t\.create_date < \?/i, 'consensusBacklog'],
    [/^SELECT (?:i\.transaction_id, i\.output_transaction_id, i\.output_position|JSON_GROUP_ARRAY\(JSON_ARRAY\(i\.transaction_id, s\.key\)\) AS spends) FROM /i, 'competingInputs'],
    [/^UPDATE ['"`]?transaction['"`]? AS t SET is_stable\s*=\s*1\b/i, 'updateTransactionAsStable']
];

// Called only for slow jobs. A transaction occupies one connection for
// the whole batch, so identify it by its first statement and batch size.
export function describeOperation({type, data}) {
    const batch = type === 'transaction' && Array.isArray(data.parameters) ? data.parameters : null;
    const sql = batch ? batch[0]?.sql : data.sql;
    const head = typeof sql === 'string' ? sql.slice(0, 512).trim().replace(/\s+/g, ' ') : '';
    const statement = /^(SELECT|INSERT|REPLACE|UPDATE|DELETE|WITH|PRAGMA|VACUUM|CREATE|ALTER|DROP|ANALYZE|REINDEX)\b/i.exec(head)?.[1];
    const table = /\b(?:FROM|JOIN|INTO|UPDATE|TABLE(?: IF (?:NOT )?EXISTS)?) (?:shard_zero\.)?['"`\[]?(\w+)/i.exec(head)?.[1].toLowerCase();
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
