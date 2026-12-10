// core/wallet/wallet-page.js's statements written by hand for MySQL. On MySQL
// each one exported here, by the same name, takes the place of the SQLite
// one in core/wallet/wallet-page.js; one not written yet stays SQLite's, and the
// pool refuses it.

/**
 * list_wallet_transaction_page: the wallet's transactions, each with what it
 * moved for the wallet: what was paid to it if it spent nothing, otherwise
 * what it paid others and the fee (both negative); is_own: it spent the
 * wallet's outputs and paid no one else. The WITH that
 * walletTransactionQuery ends with "SELECT {columns} FROM wallet_row ...".
 *
 * The key is given once (walletTransactionQuery's first parameter) and
 * joined in as a one-row table. The wallet's transactions are found from its
 * inputs and outputs by their key indexes. Each transaction's outputs are
 * summed in one pass and its inputs read once, each a LATERAL join by
 * primary key, where SQLite reads the outputs four times and the inputs
 * twice. Amounts are summed from the outputs when read.
 */
export const WALLET_TRANSACTION = `WITH k AS (SELECT CAST(? AS CHAR(34)) AS id),
wallet AS (
    SELECT i.transaction_id FROM k JOIN transaction_input i ON i.address_key_identifier = k.id WHERE i.status <> 3
    UNION SELECT o.transaction_id FROM k JOIN transaction_output o ON o.address_key_identifier = k.id WHERE o.status <> 3
), wallet_transaction AS (
    SELECT t.transaction_id, t.transaction_date, t.stable_date, t.parent_date,
        ti.withdrawal, tout.amount, tout.amount_received, tout.amount_paid, tout.amount_fee, ti.is_double_spend
    FROM k JOIN wallet w JOIN \`transaction\` t ON t.transaction_id = w.transaction_id
    JOIN LATERAL (SELECT COALESCE(SUM(o.amount), 0) AS amount,
            COALESCE(SUM(CASE WHEN o.address_key_identifier = k.id THEN o.amount ELSE 0 END), 0) AS amount_received,
            COALESCE(SUM(CASE WHEN o.address_key_identifier <> k.id AND o.output_position >= 0 THEN o.amount ELSE 0 END), 0) AS amount_paid,
            COALESCE(SUM(CASE WHEN o.address_key_identifier <> k.id AND o.output_position < 0 THEN o.amount ELSE 0 END), 0) AS amount_fee
        FROM transaction_output o WHERE o.transaction_id = t.transaction_id) tout ON TRUE
    JOIN LATERAL (SELECT COALESCE(MAX(CASE WHEN i.address_key_identifier = k.id THEN 1 ELSE 0 END), 0) AS withdrawal,
            COALESCE(MAX(CASE WHEN i.is_double_spend = 1 THEN 1 ELSE 0 END), 0) AS is_double_spend
        FROM transaction_input i WHERE i.transaction_id = t.transaction_id) ti ON TRUE
), wallet_row AS (
    SELECT transaction_id, transaction_date, stable_date, parent_date, withdrawal, amount, is_double_spend,
        CASE WHEN withdrawal THEN -(amount_paid + amount_fee) ELSE amount_received END AS amount_net,
        CASE WHEN withdrawal AND amount_paid = 0 THEN 1 ELSE 0 END AS is_own
    FROM wallet_transaction
)`;

/**
 * list_wallet_transaction_page's rows: WALLET_TRANSACTION and its where clause,
 * optionally only the wallet's transactions with others, and those whose id
 * starts with a text, whose amount for the wallet is one asked for, or that
 * the key searched for took part in (an output or an input of its own). Plain
 * ? in the order they stand: the key once (in k), then the search's.
 * {columns}, ORDER BY and LIMIT are the page code's.
 * @param key    the wallet's address key identifier
 * @param own    false leaves out the wallet's own moves
 * @param search from parseSearch
 */
export function walletTransactionQuery(key, {own = true, search = {}} = {}) {
    const parameters = [key];
    const where      = [];
    if (!own) {
        where.push('is_own = 0');
    }
    const any = [];
    if (search.transaction_id) {
        parameters.push(search.transaction_id, `${search.transaction_id}~`);
        any.push('(transaction_id >= ? AND transaction_id < ?)');
    }
    if (search.amount) {
        parameters.push(search.amount);
        any.push('ABS(amount_net) = ?');
    }
    if (search.key && search.key !== key) {
        parameters.push(search.key, search.key);
        any.push(`(EXISTS (SELECT 1 FROM transaction_output o WHERE o.transaction_id = wallet_row.transaction_id AND o.address_key_identifier = ?)
            OR EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = wallet_row.transaction_id AND i.address_key_identifier = ?))`);
    }
    if (search.transaction_id || search.amount || search.key) {
        where.push(any.length ? `(${any.join(' OR ')})` : 'FALSE');
    }
    return {
        sql: `${WALLET_TRANSACTION} SELECT {columns} FROM wallet_row${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`,
        parameters
    };
}

/**
 * list_unspent_output_page: a wallet's unspent outputs, stable, pending or
 * both, optionally only those whose transaction id starts with a text or
 * whose amount is one asked for. The outputs are read by the wallet's index;
 * each one's transaction by its primary key, in a LATERAL join kept apart by
 * its LIMIT 1, so the outputs are read first (also for a wallet in nearly
 * every transaction). {columns}, ORDER BY and LIMIT are the page code's.
 * @param key      the wallet's address key identifier
 * @param isStable 1 stable only, 0 pending only, null both
 * @param search   from parseSearch (the transaction id or the amount)
 */
export function unspentOutputQuery(key, {isStable = null, search = {}} = {}) {
    const parameters = [key];
    const where      = ['o.address_key_identifier = ?', 'o.is_spent = 0', 'o.status <> 3', 't.status <> 3'];
    if (isStable === 0 || isStable === 1) {
        parameters.push(isStable);
        where.push('o.is_stable = ?');
    }
    const any = [];
    if (search.transaction_id) {
        parameters.push(search.transaction_id, `${search.transaction_id}~`);
        any.push('(o.transaction_id >= ? AND o.transaction_id < ?)');
    }
    if (search.amount) {
        parameters.push(search.amount);
        any.push('o.amount = ?');
    }
    if (search.transaction_id || search.amount || search.key) {
        where.push(any.length ? `(${any.join(' OR ')})` : 'FALSE');
    }
    return {
        sql: `SELECT {columns} FROM (SELECT o.transaction_id, o.output_position, o.shard_id, o.address, o.address_key_identifier, o.amount, o.is_stable, o.stable_date, o.is_double_spend, t.transaction_date,
                COALESCE(o.stable_date, 9007199254740991) AS stable_at
            FROM transaction_output o
            JOIN LATERAL (SELECT tx.transaction_date, tx.status FROM \`transaction\` tx WHERE tx.transaction_id = o.transaction_id LIMIT 1) t ON TRUE
            WHERE ${where.join(' AND ')}) AS unspent`,
        parameters
    };
}
