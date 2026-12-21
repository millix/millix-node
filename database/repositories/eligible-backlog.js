import config from '../../core/config/config';
import ntp from '../../core/ntp';
import {marks} from '../../core/wallet/ledger-read';
import {UNBOUND_SIGNER_STATUS} from '../../core/wallet/wallet-utils';
import {settleDelay} from '../../core/wallet/spend-rules';

// Scheduling hint for an additional slot only. The first slot and the
// fallback still consider every eligible transaction, including payments
// funded on another shard. The signed inputs are verified as usual.
export const settledInputsSQL = `
    AND EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = t.transaction_id)
    AND NOT EXISTS (
        SELECT 1 FROM transaction_input i
        LEFT JOIN transaction_output src ON src.transaction_id = i.output_transaction_id
                                       AND src.output_position = i.output_position
        WHERE i.transaction_id = t.transaction_id
          AND (src.transaction_id IS NULL OR src.is_stable = 0 OR src.is_double_spend = 1 OR src.status = 3)
    )`;

// Count the union of getWalletUnstableTransactions and findUnstableTransaction
// on this shard, regardless of which key gets first pick. Use two indexed
// counts so only the extra wallet rows need deduplication, even on a large
// ledger. Read the total unstable headers in the same database snapshot.
export async function countBacklog(repository, walletKeys = [], excluded = [], fullValidation = config.MODE_NODE_VALIDATION_FULL) {
    const keys = [...new Set(walletKeys)].filter(key => key != null);
    const mysql = config.DATABASE_ENGINE === 'mysql';
    let parameters = [Math.floor(Date.now() / 1000) - settleDelay()];
    let eligible = 't.is_stable = 0 AND t.status <> 3 AND t.create_date < ?';
    if (!fullValidation) {
        eligible += ` AND (t.transaction_date > ? OR EXISTS (
            SELECT 1 FROM transaction_signature s WHERE s.transaction_id = t.transaction_id AND s.status = ?))`;
        parameters.push(Math.floor((ntp.now().getTime() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60000) / 1000), UNBOUND_SIGNER_STATUS);
    }

    let exclusion = '';
    if (excluded.length) {
        // SQLite's retry list can be longer than the parameter limit.
        exclusion = ` AND t.transaction_id NOT IN (${mysql ? marks(excluded) : 'SELECT value FROM json_each(?)'})`;
        parameters = parameters.concat(mysql ? excluded : JSON.stringify(excluded));
    }
    let sql = `SELECT (SELECT COUNT(*) FROM \`transaction\` t
                       WHERE ${eligible}${exclusion}
                         AND EXISTS (SELECT 1 FROM transaction_output o WHERE o.transaction_id = t.transaction_id))`;
    if (keys.length) {
        // An unstable wallet output can be selected immediately, even when
        // its header is too new, hibernated or otherwise skipped above.
        // Constrain the index by both key and stability. SQLite otherwise
        // prefers a covering index that walks the wallet's entire history.
        const walletJoin = mysql ? 'FORCE INDEX (transaction_output_wallet_balance) STRAIGHT_JOIN' :
                           'INDEXED BY idx_transaction_output_address_key_identifier_is_stable_is_spent_status JOIN';
        sql += ` + (SELECT COUNT(DISTINCT t.transaction_id)
                    FROM transaction_output o ${walletJoin} \`transaction\` t ON t.transaction_id = o.transaction_id
                    WHERE o.address_key_identifier IN (${marks(keys)}) AND o.is_stable = 0
                      AND NOT (${eligible})${exclusion})`;
        parameters = parameters.concat(keys, parameters);
    }
    const [row] = await repository._allRows(sql + ' AS eligible, (SELECT COUNT(*) FROM `transaction` WHERE is_stable = 0) AS unstable', parameters);
    return {eligible: Number(row.eligible), unstable: Number(row.unstable)};
}
