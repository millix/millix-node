// Read-only SQL for the ledger audit (core/wallet/ledger-audit.js), the same
// text on SQLite and MySQL apart from the schema prefixes.
//
// A page is a range of source transaction IDs. It holds every input that
// spends an output of those transactions, so all spenders of one output are
// always read together. own and zero are schema prefixes ('main.',
// 'shard_zero.', '' or 'millix.'); zero is null when shard zero is not
// reachable from this connection. Transactions dated 1597838399 or earlier,
// before outputs started to expire (wallet-utils), are left out of the
// input-date check, as the validator leaves them out.
const OUTPUT_EXPIRY_START = 1597838399;

function range(bounded) {
    return bounded ? 'i.output_transaction_id > ? AND i.output_transaction_id <= ?' : 'i.output_transaction_id > ?';
}

// every spend of the page's outputs, final when still final on this node:
// stable, not invalid, not a double spend
function spends(schema, bounded) {
    return `SELECT i.output_transaction_id, i.output_position, i.transaction_id, t.transaction_date,
                   CASE WHEN t.is_stable = 1 AND t.status <> 3
                             AND NOT EXISTS (SELECT 1 FROM ${schema}transaction_output o
                                             WHERE o.transaction_id = t.transaction_id AND o.is_double_spend = 1)
                        THEN 1 ELSE 0 END AS is_final
            FROM ${schema}transaction_input i
            JOIN ${schema}\`transaction\` t ON t.transaction_id = i.transaction_id
            WHERE ${range(bounded)}`;
}

module.exports = function ledgerAuditSQL({own, zero}, pageSize) {
    const schemas = zero ? [own, zero] : [own];
    return {
        // the last source ID of the page, or none on the last page
        boundary: `SELECT output_transaction_id FROM ${own}transaction_input
                   WHERE output_transaction_id > ? ORDER BY output_transaction_id
                   LIMIT 1 OFFSET ${Math.max(0, Number(pageSize) - 1)}`,
        // outputs that more than one final transaction spends, and outputs
        // with one final spend and a spend not final dated before it: the
        // spend rules, finality set aside, may rank that one first.
        // spender_list: the final spends; contender_list: the others
        conflicts: bounded => ({
            sql: `SELECT output_transaction_id, output_position, COUNT(DISTINCT transaction_id) AS spender_count,
                         GROUP_CONCAT(DISTINCT CASE WHEN is_final = 1 THEN transaction_id END) AS spender_list,
                         GROUP_CONCAT(DISTINCT CASE WHEN is_final = 0 THEN transaction_id END) AS contender_list
                  FROM (${schemas.map(schema => spends(schema, bounded)).join(' UNION ALL ')}) audit_spend
                  GROUP BY output_transaction_id, output_position
                  HAVING COUNT(DISTINCT CASE WHEN is_final = 1 THEN transaction_id END) > 1
                      OR (COUNT(DISTINCT CASE WHEN is_final = 1 THEN transaction_id END) = 1
                          AND MIN(CASE WHEN is_final = 0 THEN transaction_date END) < MAX(CASE WHEN is_final = 1 THEN transaction_date END))
                  ORDER BY output_transaction_id, output_position`,
            repeat: schemas.length
        }),
        // inputs whose claimed output date is not the source's date. Spenders
        // in shard zero are checked once pruning has moved them here.
        misdated: bounded => {
            const source = zero ? 'COALESCE(s.transaction_date, z.transaction_date)' : 's.transaction_date';
            return {
                sql: `SELECT i.transaction_id, i.output_transaction_id, i.output_position, i.output_transaction_date,
                             ${source} AS source_transaction_date
                      FROM ${own}transaction_input i
                      JOIN ${own}\`transaction\` t ON t.transaction_id = i.transaction_id
                      LEFT JOIN ${own}\`transaction\` s ON s.transaction_id = i.output_transaction_id
                      ${zero ? `LEFT JOIN ${zero}\`transaction\` z ON z.transaction_id = i.output_transaction_id` : ''}
                      WHERE ${range(bounded)} AND t.status <> 3 AND t.transaction_date > ${OUTPUT_EXPIRY_START}
                        AND ${source} IS NOT NULL AND i.output_transaction_date <> ${source}
                      ORDER BY i.output_transaction_id, i.output_position, i.transaction_id`,
                repeat: 1
            };
        }
    };
};
