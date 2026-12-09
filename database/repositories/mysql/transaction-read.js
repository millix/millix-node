// The transaction repository's reading methods on MySQL (the
// transaction-read lane). mysql/transaction.js applies this to the SQLite
// repository, so each method written here takes the place of the one it
// inherits.
import config from '../../../core/config/config';

// SQLite's LIKE ignores the case of ASCII letters; the tables' own collation
// (utf8mb4_0900_bin) would not, so the address filters name one that does
const ADDRESS_NOT_LIKE = 'NOT LIKE ? COLLATE utf8mb4_0900_ai_ci';

// what a balance leaves out: NFT and bridge addresses
function addressExclusions() {
    return [`%${config.ADDRESS_VERSION_NFT}%`, `%${config.ADDRESS_VERSION_BRIDGE}%`];
}

// a SUM, MIN or MAX as mysql2 gives it (DECIMAL as text) made a number, as
// SQLite gives it
function amountOf(value) {
    return value === null || value === undefined ? value : Number(value);
}

export default Base => class TransactionReadMysql extends Base {

    // index transaction_output_fee_range (output_position, amount): MIN and
    // MAX are read from the ends of the fee outputs' range
    getSuggestedNetworkFee(percent) {
        if (percent <= 0) {
            return Promise.resolve(0);
        }
        return this.database.query(
            'SELECT MIN(amount) AS v_min, MAX(amount) AS v_max FROM transaction_output WHERE output_position = -1'
        ).then(([row]) => {
            const min = amountOf(row.v_min);
            const max = amountOf(row.v_max);
            return (max - min) * percent + min;
        });
    }

    // summed from the wallet's unspent outputs when read; index
    // transaction_output_wallet_balance (address_key_identifier, is_stable,
    // is_spent, is_double_spend). STRAIGHT_JOIN: the outputs are read first,
    // by the index, and each one's transaction by its key, also for a wallet
    // holding most of the outputs (where the optimizer would read every
    // transaction)
    getWalletBalance(keyIdentifier, stable) {
        return this.database.query(
            'SELECT COALESCE(SUM(o.amount), 0) AS amount FROM transaction_output o ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = o.transaction_id ' +
            'WHERE o.address_key_identifier = ? AND o.is_stable = ? AND o.is_spent = 0 AND o.is_double_spend = 0 ' +
            `AND t.status <> 3 AND o.status <> 3 AND o.address ${ADDRESS_NOT_LIKE} AND o.address ${ADDRESS_NOT_LIKE}`,
            [keyIdentifier, stable ? 1 : 0, ...addressExclusions()]
        ).then(([row]) => row ? amountOf(row.amount) || 0 : 0);
    }

    // summed from the address's unspent outputs when read; index
    // transaction_output_address_balance (address, is_stable, is_spent,
    // is_double_spend); STRAIGHT_JOIN as in getWalletBalance
    getAddressBalance(address, stable) {
        return this.database.query(
            'SELECT COALESCE(SUM(o.amount), 0) AS amount FROM transaction_output o ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = o.transaction_id ' +
            'WHERE o.address = ? AND o.is_stable = ? AND o.is_spent = 0 AND o.is_double_spend = 0 ' +
            `AND t.status <> 3 AND o.address ${ADDRESS_NOT_LIKE} AND o.address ${ADDRESS_NOT_LIKE}`,
            [address, stable ? 1 : 0, ...addressExclusions()]
        ).then(([row]) => row ? amountOf(row.amount) || 0 : 0);
    }

    // the balance of every owner (key column: address_key_identifier or
    // address) in this shard and shard zero, summed from the unspent outputs
    // when read. Each side is a range read of an index leading (is_stable,
    // is_spent, is_double_spend, <key>, status, amount), grouped in its order
    // from the index alone
    _allBalance(key, stable) {
        const column = stable ? 'balance_stable' : 'balance_pending';
        const side   = table => `SELECT ${key}, SUM(amount) AS amount ` +
                                `FROM ${table} WHERE is_stable = ? AND is_spent = 0 AND is_double_spend = 0 AND status <> 3 ` +
                                `GROUP BY ${key}`;
        return this.database.query(
            `SELECT ${key}, SUM(amount) AS ${column} FROM (` +
            `${side('transaction_output')} UNION ALL ${side(`${this.shardZero}.transaction_output`)}` +
            `) AS owner GROUP BY ${key} ORDER BY ${key}`,
            [stable ? 1 : 0, stable ? 1 : 0]
        ).then(rows => rows.map(row => ({
            [key]   : row[key],
            [column]: amountOf(row[column])
        })));
    }

    // index transaction_output_unspent_by_wallet
    getAllWalletBalance(stable) {
        return this._allBalance('address_key_identifier', stable);
    }

    // index transaction_output_unspent_by_address
    getAllAddressBalance(stable) {
        return this._allBalance('address', stable);
    }
};
