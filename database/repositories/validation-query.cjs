const competingInputs = require('./sqlite-competing-inputs.cjs');

// Positional JSON rows let both engines check the signed fields and current
// flags in one query without multiplying input, output and signature rows.
// Exclude mutable flags from the comparison with the previous verified read.
const parts = [
    ['transaction', 'shard_id, transaction_date, node_id_origin, node_id_proxy, version, payload_hash', 'status = 3', 'is_stable'],
    ['transaction_input', 'input_position, output_transaction_id, output_position, output_shard_id, output_transaction_date, address, address_key_identifier',
        'status = 3 OR is_double_spend <> 0 OR double_spend_date <> 0'],
    ['transaction_output', 'output_position, address, address_key_identifier, amount',
        'status = 3 OR is_double_spend <> 0 OR double_spend_date <> 0', 'is_stable'],
    ['transaction_signature', 'address_base, signature, signer_data', 'status = 3 OR signer_data IS NULL'],
    ['transaction_parent', 'transaction_id_parent'],
    ['transaction_output_attribute', 'attribute_type_id, `value`']
];

const fields = parts.map(([, columns]) => columns.split(', '));

// For a single ancestor, each child relation can use its transaction index
// directly. Keep each projection separate so a multi-input payment produces
// one copy of each row. Missing headers don't require reading any children.
const inputFields = fields[1].concat('transaction_id', 'shard_id', 'double_spend_date', 'is_double_spend', 'status', 'create_date');
const outputFields = fields[2].concat('transaction_id', 'shard_id', 'stable_date', 'is_stable', 'spent_date', 'is_spent',
    'double_spend_date', 'is_double_spend', 'status', 'create_date');
const signerFields = fields[3].concat('transaction_id', 'shard_id', 'status', 'create_date');

function objectFields(columns) {
    return columns.map(column => `'${column}', \`${column}\``).join(', ');
}

// A single path, never a fan-out. The unique (transaction_id, input_position)
// key and hop limit bound this even with corrupt links or a cycle. Unstable
// funding rows are just hints. The caller follows the signed input IDs.
const fundingPath = id => `IN (
    WITH RECURSIVE funding(id, stable, hop) AS (
        SELECT transaction_id, is_stable, 0 FROM \`transaction\` WHERE transaction_id = ${id}
        UNION ALL
        SELECT a.transaction_id, a.is_stable, f.hop + 1
        FROM funding f
        JOIN transaction_input i ON i.transaction_id = f.id AND i.input_position = 0
        JOIN \`transaction\` a ON a.transaction_id = i.output_transaction_id
        WHERE f.hop < 15 AND f.stable = 0 AND a.is_stable = 0 AND a.status <> 3
          AND NOT EXISTS (SELECT 1 FROM transaction_input other
                          WHERE other.transaction_id = i.transaction_id AND other.input_position <> 0)
          AND NOT EXISTS (SELECT 1 FROM transaction_signature s
                          WHERE s.transaction_id = a.transaction_id AND (s.signer_data IS NULL OR s.status = 3))
    )
    SELECT id FROM funding
)`;

function validationProjection(header, aggregate, addressTable, withSpends) {
    const key = addressTable ? `, 'key_public', (SELECT a.\`value\` FROM ${addressTable} a
                 WHERE a.address_base = transaction_signature.address_base AND a.address_attribute_type_id = ? AND a.status <> 3)` : '';
    // Probe the exact signed output being checked now, never any speculative
    // ancestor. Both index searches reuse the requested funding ID (?2).
    const spends = withSpends ? `,
        CASE WHEN t.transaction_id = ?2 THEN
            (SELECT JSON_GROUP_ARRAY(transaction_id) FROM (${competingInputs.funding}))
        END AS competing_ids` : '';
    return `SELECT ${header},
        (SELECT ${aggregate}(JSON_OBJECT(${objectFields(inputFields)}))
         FROM transaction_input WHERE transaction_id = t.transaction_id) AS transaction_input_list,
        (SELECT ${aggregate}(JSON_OBJECT(${objectFields(outputFields)}))
         FROM transaction_output WHERE transaction_id = t.transaction_id) AS transaction_output_list,
        (SELECT ${aggregate}(JSON_OBJECT(${objectFields(signerFields)}${key}))
         FROM transaction_signature WHERE transaction_id = t.transaction_id) AS transaction_signature_list,
        (SELECT ${aggregate}(transaction_id_parent)
         FROM transaction_parent WHERE transaction_id_child = t.transaction_id) AS transaction_parent_list,
        (SELECT ${aggregate}(JSON_ARRAY(${parts[5][1]}))
         FROM transaction_output_attribute WHERE transaction_id = t.transaction_id) AS attributes${spends}
        FROM \`transaction\` t WHERE t.transaction_id`;
}

function singleValidationQuery(header, aggregate, addressTable, prefetch, withSpends = false) {
    return `${validationProjection(header, aggregate, addressTable, withSpends)} ${prefetch ? fundingPath(withSpends ? '?2' : '?') : '= ?'}`;
}

// SQLite only. ?2 is the requested ID, after the public key type. The
// existence test covers the requested ID even when the query looks ahead.
const rootGuard = ' AND NOT EXISTS (SELECT 1 FROM shard_zero.`transaction` WHERE transaction_id = ?2)';

// Generate only fixed statements that can be retained inside a SQLite worker.
// Neither results nor parameters survive as a validation decision.
const sqliteQueries = new Map([null, 'address_attribute', 'shard_zero.address_attribute'].map(address => [
    address, [false, true].map(prefetch => singleValidationQuery('t.*', 'JSON_GROUP_ARRAY', address, prefetch))
]));
// One worker job per bounded set of siblings. Only the ID list is scanned.
const sqliteBatches = new Map(['address_attribute', 'shard_zero.address_attribute'].map(address => [
    address, `${validationProjection('t.*', 'JSON_GROUP_ARRAY', address)} IN (SELECT value FROM JSON_EACH(?))`
]));
const attachedFunding = sqliteQueries.get('shard_zero.address_attribute')[1] + rootGuard;
const attachedFundingWithSpends = singleValidationQuery('t.*', 'JSON_GROUP_ARRAY', 'shard_zero.address_attribute', true, true) + rootGuard;
const sqliteProbes = [...sqliteQueries].flatMap(([address, queries]) => queries.map(sql => [sql, address ? 2 : 1]));
for (const sql of sqliteBatches.values()) {
    sqliteProbes.push([sql, 2]);
}
sqliteProbes.push([attachedFunding, 2], [attachedFundingWithSpends, 4]);

module.exports = {parts, fields, singleValidationQuery, sqliteQueries, sqliteBatches, sqliteProbes, attachedFunding, attachedFundingWithSpends};
