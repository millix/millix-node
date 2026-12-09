// core/wallet/ledger-read.js's statements written by hand for MySQL. On MySQL
// each one exported here, by the same name, takes the place of the SQLite
// one in core/wallet/ledger-read.js; one not written yet stays SQLite's, and the
// pool refuses it.

// normalization 'transaction_output_metadata' (core/wallet/ledger-read.js)
const METADATA_ATTRIBUTE_TYPE_ID = 'Adl87cz8kC190Nqc';

// the first input of a transaction (who sent it), joined to each row: one
// read along transaction_input's primary key (transaction_id,
// input_position). A LATERAL join, not two subqueries in the SELECT list, so
// the page's outer SELECT is merged into the read and only the page's rows
// are made.
const FIRST_INPUT = transactionID => `LEFT JOIN LATERAL (SELECT i.address, i.address_key_identifier FROM transaction_input i WHERE i.transaction_id = ${transactionID} ORDER BY i.input_position LIMIT 1) s ON TRUE`;

/**
 * list_transaction_output_paid: the outputs paid to a key identifier
 * (optionally one address of it), each with its transaction's dates, its
 * first input's address and key identifier and the data the transaction
 * carries as stored (null when none). invalid transactions are left out.
 * The outputs are read from index transaction_output_paid alone
 * (address_key_identifier, address, output_position and the columns read);
 * each one's transaction (a LATERAL join kept apart by its LIMIT 1: the
 * outputs are read first, also for a wallet in nearly every transaction,
 * where the optimizer would read every transaction instead), data and
 * first input by their primary keys. {columns}, ORDER BY and LIMIT are the page code's.
 */
export function outputPaidQuery({key, address, dateBegin, createDateBegin, contains, includeFee = true, attributeTypeID = METADATA_ATTRIBUTE_TYPE_ID}) {
    // in the order the ? stand in the statement: the data's type (in the
    // join), then the WHERE
    const parameters = [attributeTypeID, key];
    const where      = ['o.address_key_identifier = ?', 't.status <> 3'];
    if (address) {
        parameters.push(address);
        where.push('o.address = ?');
    }
    if (dateBegin !== undefined && dateBegin !== null) {
        parameters.push(dateBegin);
        where.push('t.transaction_date >= ?');
    }
    if (createDateBegin !== undefined && createDateBegin !== null) {
        parameters.push(createDateBegin);
        where.push('t.create_date >= ?');
    }
    if (contains) {
        parameters.push(contains);
        where.push('INSTR(a.`value`, ?) > 0');
    }
    if (!includeFee) {
        where.push('o.output_position >= 0');
    }
    return {
        sql: `SELECT {columns} FROM (SELECT o.transaction_id, o.shard_id, o.output_position, o.address, o.address_key_identifier, o.amount, o.is_stable, o.is_spent,
                t.transaction_date, t.create_date AS transaction_create_date,
                s.address AS address_sender, s.address_key_identifier AS address_key_identifier_sender,
                a.\`value\` AS attribute_value
            FROM transaction_output o
            JOIN LATERAL (SELECT tx.transaction_date, tx.create_date, tx.status FROM \`transaction\` tx WHERE tx.transaction_id = o.transaction_id LIMIT 1) t ON TRUE
            LEFT JOIN transaction_output_attribute a ON a.transaction_id = o.transaction_id AND a.attribute_type_id = ?
            ${FIRST_INPUT('o.transaction_id')}
            WHERE ${where.join(' AND ')}) AS paid`,
        parameters
    };
}

/**
 * list_transaction_output_attribute_window: the data rows of one shard
 * between two cursors (row_cursor, which stands for SQLite's rowid),
 * optionally only those whose value contains a text, each with its
 * transaction's date and its first input's address and key identifier. The
 * rows are read along row_cursor's unique index; each one's transaction and
 * first input by their primary keys.
 */
export function attributeWindowQuery({cursorBegin, cursorEnd, contains, attributeTypeID = METADATA_ATTRIBUTE_TYPE_ID, desc, limit}) {
    const parameters = [cursorBegin, cursorEnd, attributeTypeID];
    const where      = ['a.row_cursor > ?', 'a.row_cursor <= ?', 'a.attribute_type_id = ?'];
    if (contains) {
        parameters.push(contains);
        where.push('INSTR(a.`value`, ?) > 0');
    }
    parameters.push(Number(limit));
    return {
        sql: `SELECT a.row_cursor AS \`cursor\`, a.transaction_id, a.\`value\` AS attribute_value, t.transaction_date,
                s.address AS address_sender, s.address_key_identifier AS address_key_identifier_sender
            FROM transaction_output_attribute a JOIN \`transaction\` t ON t.transaction_id = a.transaction_id
            ${FIRST_INPUT('a.transaction_id')}
            WHERE ${where.join(' AND ')} ORDER BY a.row_cursor ${desc ? 'DESC' : 'ASC'} LIMIT ?`,
        parameters
    };
}

/**
 * list_node_transaction_count, per shard: for the transactions dated from
 * dateBegin (to dateEnd), how many each node made (node_id_origin) and
 * proxied (node_id_proxy), its last transaction's date and the address its
 * proxy fee (output -1) was paid to. The range is read once (the CTE), along
 * index transaction_node_range (transaction_date, node_id_origin,
 * node_id_proxy) alone, and counted twice; each proxied transaction's fee
 * output by its primary key. total: the count of the range, from the same
 * index. Each date's ? stands once in each statement, so both take the same
 * parameters.
 */
export function nodeTransactionCountQuery({dateBegin, dateEnd}) {
    const parameters = [dateBegin];
    let range        = 't.transaction_date >= ?';
    if (dateEnd !== undefined && dateEnd !== null) {
        parameters.push(dateEnd);
        range += ' AND t.transaction_date <= ?';
    }
    return {
        sql  : `WITH in_range AS (
                SELECT t.transaction_id, t.transaction_date, t.node_id_origin, t.node_id_proxy FROM \`transaction\` t WHERE ${range}
            )
            SELECT node_id, SUM(made) AS transaction_made_count, SUM(proxied) AS transaction_proxied_count, MAX(\`last\`) AS transaction_date_last, MAX(fee_address) AS proxy_fee_address
            FROM (SELECT r.node_id_origin AS node_id, COUNT(*) AS made, 0 AS proxied, MAX(r.transaction_date) AS \`last\`, NULL AS fee_address
                    FROM in_range r GROUP BY r.node_id_origin
                  UNION ALL
                  SELECT r.node_id_proxy, 0, COUNT(*), MAX(r.transaction_date),
                    MAX((SELECT o.address FROM transaction_output o WHERE o.transaction_id = r.transaction_id AND o.output_position = -1))
                    FROM in_range r WHERE r.node_id_proxy IS NOT NULL GROUP BY r.node_id_proxy) AS node_count
            WHERE node_id IS NOT NULL GROUP BY node_id`,
        total: `SELECT COUNT(*) AS transaction_count FROM \`transaction\` t WHERE ${range}`,
        parameters
    };
}

/**
 * get_wallet_summary, per shard: a wallet's valid transactions taken whole.
 * One that spends none of the wallet's outputs is money received from others
 * (every output to it, a proxy fee included); one that spends them paid
 * others what went to other keys (its change left out) and the fee; one that
 * paid no one else is the wallet's own move. The output and input counts are
 * the outputs paid to the wallet (fee outputs left out) and the transactions
 * spending from it. Every amount is summed from the outputs when read.
 *
 * The key is given once (the repository sends [keyIdentifier]) and joined
 * in as a one-row table. The wallet's transactions are found from its
 * outputs and inputs by their key indexes; each transaction's outputs are
 * then read once, by its primary key, and summed in one pass (where SQLite
 * reads them five times, once per sum).
 */
export const WALLET_SUMMARY = `WITH k AS (SELECT CAST(? AS CHAR(34)) AS id),
wallet AS (
    SELECT o.transaction_id FROM k JOIN transaction_output o ON o.address_key_identifier = k.id WHERE o.status <> 3
    UNION SELECT i.transaction_id FROM k JOIN transaction_input i ON i.address_key_identifier = k.id WHERE i.status <> 3
), wallet_row AS (
    SELECT t.transaction_id, t.transaction_date,
        SUM(CASE WHEN o.address_key_identifier = k.id THEN o.amount ELSE 0 END) AS to_wallet,
        SUM(CASE WHEN o.address_key_identifier = k.id AND o.output_position >= 0 THEN o.amount ELSE 0 END) AS to_wallet_paid,
        MAX(CASE WHEN o.address_key_identifier = k.id AND o.output_position >= 0 THEN 1 ELSE 0 END) AS has_output,
        SUM(CASE WHEN o.address_key_identifier <> k.id AND o.output_position >= 0 THEN o.amount ELSE 0 END) AS to_others,
        SUM(CASE WHEN o.address_key_identifier <> k.id AND o.output_position < 0 THEN o.amount ELSE 0 END) AS fee,
        EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = t.transaction_id AND i.address_key_identifier = k.id) AS spends
    FROM k JOIN wallet w JOIN \`transaction\` t ON t.transaction_id = w.transaction_id
    LEFT JOIN transaction_output o ON o.transaction_id = t.transaction_id
    WHERE t.status <> 3
    GROUP BY k.id, t.transaction_id, t.transaction_date
)
SELECT COUNT(*) AS transaction_count,
    COALESCE(SUM(CASE WHEN spends AND to_others = 0 THEN 1 ELSE 0 END), 0) AS transaction_own_count,
    MAX(transaction_date) AS transaction_date_last,
    COALESCE(SUM(CASE WHEN NOT spends THEN to_wallet ELSE 0 END), 0) AS amount_received,
    COALESCE(SUM(CASE WHEN NOT spends AND to_wallet > 0 THEN 1 ELSE 0 END), 0) AS transaction_received_count,
    COALESCE(SUM(CASE WHEN spends AND to_others > 0 THEN to_others ELSE 0 END), 0) AS amount_paid,
    COALESCE(SUM(CASE WHEN spends AND to_others > 0 THEN 1 ELSE 0 END), 0) AS transaction_paid_count,
    COALESCE(SUM(CASE WHEN spends THEN fee ELSE 0 END), 0) AS amount_fee,
    COALESCE(SUM(has_output), 0) AS transaction_output_count,
    COALESCE(SUM(to_wallet_paid), 0) AS amount_output,
    COALESCE(SUM(spends), 0) AS transaction_input_count
FROM wallet_row`;
