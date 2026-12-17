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
const fundingPath = `IN (
    WITH RECURSIVE funding(id, stable, hop) AS (
        SELECT transaction_id, is_stable, 0 FROM \`transaction\` WHERE transaction_id = ?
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

export function singleValidationQuery(header, aggregate, addressTable, prefetch) {
    const key = addressTable ? `, 'key_public', (SELECT a.\`value\` FROM ${addressTable} a
                 WHERE a.address_base = transaction_signature.address_base AND a.address_attribute_type_id = ? AND a.status <> 3)` : '';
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
         FROM transaction_output_attribute WHERE transaction_id = t.transaction_id) AS attributes
        FROM \`transaction\` t WHERE t.transaction_id ${prefetch ? fundingPath : '= ?'}`;
}

function key(index, values) {
    return index + JSON.stringify(values);
}

// Capture only immutable fields from the actual hash-checked copy. A stored
// transaction ID or payload_hash alone cannot detect damaged child rows.
export function validationEvidence(stored) {
    const evidence = new Set();
    function add(index, row) {
        evidence.add(key(index, fields[index].map(name => row[name])));
    }
    add(0, {...stored, transaction_date: stored.transaction_date.getTime() / 1000});
    for (const row of stored.transaction_input_list) {
        add(1, row);
    }
    for (const row of stored.transaction_output_list) {
        add(2, row);
    }
    for (const row of stored.transaction_signature_list) {
        add(3, row);
    }
    for (const parent of stored.transaction_parent_list) {
        evidence.add(key(4, [parent]));
    }
    for (const [type, value] of Object.entries(stored.transaction_output_attribute || {})) {
        evidence.add(key(5, [type, value]));
    }
    return evidence;
}

// Incomplete, changed, disputed and legacy signer rows go through the full
// verified read, including alternate shards and integrity recovery.
export async function getValidationMetadata(repository, bodies) {
    const ids = [...bodies.keys()];
    if (!ids.length) {
        return new Map();
    }
    const marks = ids.map(() => '?').join(', ');
    const sql = parts.map(([table, columns, disputed = '0', stable = '1'], index) => {
        const id = table === 'transaction_parent' ? 'transaction_id_child' : 'transaction_id';
        return `SELECT ${id} AS transaction_id, ${index} AS part, JSON_ARRAY(${columns}) AS evidence,
                       (${disputed}) AS disputed, ${stable} AS is_stable
                FROM \`${table}\` WHERE ${id} IN (${marks})`;
    }).join(' UNION ALL ');
    const rows = await repository._allRows(sql, parts.flatMap(() => ids));
    const remaining = new Map();
    const results = new Map();
    for (const [id, {transaction, evidence}] of bodies) {
        remaining.set(id, new Set(evidence));
        results.set(id, {transaction, stable: true, reusedBody: true});
    }
    for (const row of rows) {
        const id = row.transaction_id;
        const pair = results.get(id);
        if (!pair) {
            continue;
        }
        let values = Array.isArray(row.evidence) ? row.evidence : JSON.parse(row.evidence);
        if (row.part === 5) {
            try {
                values = [repository.normalizationRepository.getType(values[0]), JSON.parse(values[1])];
            }
            catch (error) {
                results.delete(id);
                continue;
            }
        }
        if (row.disputed || !remaining.get(id).delete(key(row.part, values))) {
            results.delete(id);
        }
        else if (row.is_stable !== 1) {
            pair.stable = false;
        }
    }
    for (const [id, missing] of remaining) {
        if (missing.size) {
            results.delete(id);
        }
    }
    return results;
}
