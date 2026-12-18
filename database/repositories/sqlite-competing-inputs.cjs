// Fixed SQL shared with the SQLite worker. Only these parameterized SELECTs
// can reuse a prepared statement. Even a paired probe binds each value once.
// A null exclusion includes every spender when rechecking multiple payments.
function probes(single, first = 1) {
    function query(schema) {
        const from = `${schema}transaction_input i
            CROSS JOIN ${schema}\`transaction\` t ON t.transaction_id = i.transaction_id`;
        if (single) {
            return `SELECT i.transaction_id, i.output_transaction_id, i.output_position
                    FROM ${from}
                    WHERE i.output_transaction_id = ?${first} AND i.output_position = ?${first + 1} AND i.transaction_id IS NOT ?${first + 2}`;
        }
        // Drive the join from the bounded input list. The array index
        // identifies the exact output pair without repeating its ID.
        return `SELECT JSON_GROUP_ARRAY(JSON_ARRAY(i.transaction_id, s.key)) AS spends
                FROM JSON_EACH(?1) s CROSS JOIN ${from}
                WHERE i.output_transaction_id = JSON_EXTRACT(s.value, '$[0]')
                  AND i.output_position = JSON_EXTRACT(s.value, '$[1]') AND i.transaction_id IS NOT ?2`;
    }

    const root = query('shard_zero.');
    const main = query('main.');
    return {root, main, paired: `${root} UNION ALL ${main}`};
}

module.exports = {single: probes(true), batch: probes(false), funding: probes(true, 2).paired};
