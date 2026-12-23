// The transaction repository's reading methods on MySQL (the
// transaction-read lane). mysql/transaction.js applies this to the SQLite
// repository, so each method written here takes the place of the one it
// inherits.
import config from '../../../core/config/config';
import console from '../../../core/console';
import ntp from '../../../core/ntp';
import cache from '../../../core/cache';
import {UNBOUND_SIGNER_STATUS} from '../../../core/wallet/wallet-utils';
import {settleDelay} from '../../../core/wallet/spend-rules';
import {settledInputsSQL} from '../eligible-backlog';
import {noLiveSpendSQL} from '../live-spend';
import {singleValidationQuery} from '../validation-metadata';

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

// the columns SQLite's * gives for these tables (row_cursor, SQLite's row
// order, is not one)
const INPUT_COLUMNS  = ['transaction_id', 'shard_id', 'input_position', 'output_transaction_id', 'output_position', 'output_shard_id',
    'output_transaction_date', 'double_spend_date', 'is_double_spend', 'address', 'address_key_identifier', 'status', 'create_date'];
const OUTPUT_COLUMNS = ['transaction_id', 'shard_id', 'output_position', 'address', 'address_key_identifier', 'amount', 'stable_date',
    'is_stable', 'spent_date', 'is_spent', 'double_spend_date', 'is_double_spend', 'status', 'create_date'];
const TRANSACTION_COLUMNS = ['transaction_id', 'shard_id', 'transaction_date', 'node_id_origin', 'node_id_proxy', 'version', 'payload_hash',
    'stable_date', 'is_stable', 'parent_date', 'is_parent', 'timeout_date', 'is_timeout', 'status', 'create_date'];
const columnsOf      = (table, columns) => columns.map(column => `${table}.${column}`).join(', ');
// transaction's columns unqualified, as SQLite's * gives them
const TRANSACTION_LIST = TRANSACTION_COLUMNS.map(column => `\`${column}\``).join(', ');

/**
 * a where object as Database.buildQuery reads it, written for MySQL: a key
 * names a column (a table may name it); <column>_begin/_min and _end/_max a
 * range, _in a list, _like and _not-like (one or a list) a pattern, a
 * trailing ! not equal; undefined values, and empty ranges and patterns, are
 * left out. A leading + (SQLite's way to keep an index from a condition) is
 * dropped. LIKE ignores the case of ASCII letters as SQLite's does.
 */
function whereOf(where, shardID) {
    const conditions = [];
    const parameters = [];
    for (const key of Object.keys(where || {})) {
        const value  = where[key];
        const suffix = /_(begin|min|end|max|in|like|not-like)$/.exec(key);
        const kind   = suffix && suffix[1];
        if (value === undefined || (kind && !['in'].includes(kind) && !value) || (kind === 'in' && !Array.isArray(value))) {
            continue;
        }
        const column = (kind ? key.substring(0, key.lastIndexOf('_')) : key).replace(/^\+/, '');
        if (kind === 'begin' || kind === 'min') {
            conditions.push(`${column} >= ?`);
            parameters.push(value);
        }
        else if (kind === 'end' || kind === 'max') {
            conditions.push(`${column} <= ?`);
            parameters.push(value);
        }
        else if (kind === 'in') {
            conditions.push(`${column} IN (${value.map(() => '?').join(', ')})`);
            parameters.push(...value);
        }
        else if (kind === 'like') {
            conditions.push(`${column} LIKE ? COLLATE utf8mb4_0900_ai_ci`);
            parameters.push(value);
        }
        else if (kind === 'not-like') {
            for (const pattern of Array.isArray(value) ? value : [value]) {
                conditions.push(`${column} NOT LIKE ? COLLATE utf8mb4_0900_ai_ci`);
                parameters.push(pattern);
            }
        }
        else if (column.endsWith('!')) {
            conditions.push(`${column.slice(0, -1)} <> ?`);
            parameters.push(value);
        }
        else {
            conditions.push(`${column} = ?`);
            parameters.push(value);
        }
    }
    if (shardID) {
        conditions.push('shard_id = ?');
        parameters.push(shardID);
    }
    return {
        sql: conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '',
        parameters
    };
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
    // is_spent, is_double_spend, status, shard_id, amount, address): amount and
    // address come from the index, not the output row. STRAIGHT_JOIN: the outputs are read first,
    // by the index, and each one's transaction by its key, also for a wallet
    // holding most of the outputs (where the optimizer would read every
    // transaction, or every output: FORCE INDEX keeps the read to the
    // wallet's own outputs). an output a stored spend still holds counts for
    // nothing (live-spend.js): one probe of transaction_input_spent_output
    // for each output
    getWalletBalance(keyIdentifier, stable) {
        return this.database.query(
            'SELECT COALESCE(SUM(o.amount), 0) AS amount FROM transaction_output o FORCE INDEX (transaction_output_wallet_balance) ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = o.transaction_id ' +
            'WHERE o.address_key_identifier = ? AND o.is_stable = ? AND o.is_spent = 0 AND o.is_double_spend = 0 ' +
            `AND t.status <> 3 AND o.status <> 3 AND o.address ${ADDRESS_NOT_LIKE} AND o.address ${ADDRESS_NOT_LIKE} AND ${this._noLiveSpend('o')}`,
            [keyIdentifier, stable ? 1 : 0, ...addressExclusions()]
        ).then(([row]) => row ? amountOf(row.amount) || 0 : 0);
    }

    // summed from the address's unspent outputs when read; index
    // transaction_output_address_balance (address, is_stable, is_spent,
    // is_double_spend, create_date); STRAIGHT_JOIN and FORCE INDEX as in
    // getWalletBalance
    getAddressBalance(address, stable) {
        return this.database.query(
            'SELECT COALESCE(SUM(o.amount), 0) AS amount FROM transaction_output o FORCE INDEX (transaction_output_address_balance) ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = o.transaction_id ' +
            'WHERE o.address = ? AND o.is_stable = ? AND o.is_spent = 0 AND o.is_double_spend = 0 ' +
            `AND t.status <> 3 AND o.address ${ADDRESS_NOT_LIKE} AND o.address ${ADDRESS_NOT_LIKE} AND ${this._noLiveSpend('o')}`,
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

    // the earliest transaction (by date, then id) with an unstable output of
    // the wallet, leaving out excludeTransactionIDList: the wallet's unstable
    // outputs are read first, by index transaction_output_wallet_balance
    // (address_key_identifier, is_stable, ...), and each transaction by its key
    getWalletUnstableTransactions(addressKeyIdentifier, excludeTransactionIDList, settledInputsOnly = false) {
        const excluded = excludeTransactionIDList || [];
        return this.database.query(
            `SELECT ${columnsOf('t', TRANSACTION_COLUMNS)} FROM (SELECT DISTINCT transaction_id` + ' FROM transaction_output WHERE address_key_identifier = ? AND is_stable = 0) AS o ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = o.transaction_id' +
            (excluded.length ? ` WHERE t.transaction_id NOT IN (${excluded.map(() => '?').join(', ')})` : ' WHERE 1 = 1') +
            (settledInputsOnly ? settledInputsSQL : '') +
            ' ORDER BY t.create_date ASC, t.transaction_date ASC, t.transaction_id ASC LIMIT 1',
            [addressKeyIdentifier, ...excluded]
        );
    }

    // index transaction_output_wallet_balance (address_key_identifier, is_stable, ...)
    countWalletUnstableTransactions(addressKeyIdentifier) {
        return this.database.query(
            'SELECT COUNT(*) AS transaction_count FROM transaction_output WHERE address_key_identifier = ? AND is_stable = 0',
            [addressKeyIdentifier]
        ).then(([row]) => amountOf(row.transaction_count) || 0);
    }

    // the first 100 transactions (by their output's create_date) paying the
    // address, dated after fromTimestamp: the address's outputs are read by
    // index transaction_output_address_balance (address, ...), one row per
    // transaction (SQLite's DISTINCT over the transaction's columns), and each
    // transaction by its key
    getTransactionByOutputAddress(address, fromTimestamp) {
        return Promise.resolve().then(() => {
            const dateTime = Math.floor(fromTimestamp.getTime() / 1000);
            return this.database.query(
                `SELECT ${columnsOf('t', TRANSACTION_COLUMNS)} FROM (SELECT transaction_id, MIN(create_date)` + ' AS output_date FROM transaction_output WHERE address = ? GROUP BY transaction_id) AS o ' +
                'STRAIGHT_JOIN `transaction` t ON t.transaction_id = o.transaction_id ' +
                'WHERE t.transaction_date > ? ORDER BY o.output_date, t.transaction_id LIMIT 100',
                [address, dateTime]
            );
        });
    }

    // the transactions the wallet spends from (inputs, by index
    // transaction_input_wallet) or pays (outputs, by index
    // transaction_output_wallet_balance), each once
    getTransactionByAddressKeyIdentifier(addressKeyIdentifier, returnValidTransactions = false) {
        return this.database.query(
            'SELECT transaction_id, shard_id FROM transaction_input WHERE address_key_identifier = ? AND status <> 3 ' +
            'UNION ' +
            'SELECT transaction_id, shard_id FROM transaction_output WHERE address_key_identifier = ? AND status <> 3' +
            (returnValidTransactions ? ' AND is_stable = 1 AND is_double_spend = 0' : ''),
            [addressKeyIdentifier, addressKeyIdentifier]
        );
    }

    // the n earliest (node, wallet, proxy key) of wallets holding a proxy key
    // attribute (9MgxVxyXsM2EozHVUZgw) that spent in a transaction of a node
    // other than excludeNodeID, each once, by its earliest transaction (MySQL
    // refuses SQLite's DISTINCT ordered by a column it does not select). The
    // candidates are found from indexes alone: the wallets holding the key by
    // address_attribute_type (address_attribute_type_id, address_base,
    // status; main database), their inputs by transaction_input_wallet, each transaction
    // by its key; a wallet holds one attribute of a type (the key of
    // address_attribute), so grouping by node and wallet is grouping by its
    // value too, which is read by key for the n candidates only
    getProxyCandidates(n, excludeNodeID) {
        const PROXY_KEY = '9MgxVxyXsM2EozHVUZgw';
        return this.database.query(
            'SELECT c.node_id_origin, c.address_key_identifier, a.value FROM (' +
            'SELECT t.node_id_origin, ti.address_key_identifier, MIN(t.transaction_date) AS first_date FROM address_attribute k ' +
            'STRAIGHT_JOIN transaction_input ti ON ti.address_key_identifier = k.address_base ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = ti.transaction_id ' +
            'WHERE k.address_attribute_type_id = ? AND k.status <> 3 AND t.node_id_origin <> ? ' +
            'GROUP BY t.node_id_origin, ti.address_key_identifier ' +
            'ORDER BY first_date, t.node_id_origin, ti.address_key_identifier LIMIT ?' +
            ') AS c STRAIGHT_JOIN address_attribute a ON a.address_base = c.address_key_identifier AND a.address_attribute_type_id = ? ' +
            'ORDER BY c.first_date, c.node_id_origin, c.address_key_identifier',
            [PROXY_KEY, excludeNodeID, Number(n), PROXY_KEY]
        );
    }

    // each listed node's default address and proxy fee, in a random order,
    // read by node_attribute's key (node_id, attribute_type_id)
    getPeersAsProxyCandidate(nodeIDList) {
        if (nodeIDList.length === 0) {
            return Promise.resolve([]);
        }
        const nodes = nodeIDList.map(() => '?').join(', ');
        return this.database.query(
            'SELECT ad.node_id, ad.value AS node_address_default, f.value AS transaction_fee FROM node_attribute ad ' +
            'INNER JOIN node_attribute f ON f.node_id = ad.node_id AND f.attribute_type_id = ? ' +
            `WHERE ad.node_id IN (${nodes}) AND ad.attribute_type_id = ? ORDER BY RAND()`,
            [this.normalizationRepository.get('transaction_fee'), ...nodeIDList, this.normalizationRepository.get('address_default')]
        ).then(rows => {
            rows.forEach(row => {
                try {
                    row.transaction_fee = JSON.parse(row.transaction_fee).transaction_fee_proxy;
                }
                catch (e) {
                }
            });
            return rows;
        });
    }

    // the wallet's latest `limit` transactions it spent in (inputs) or was paid
    // in (outputs), each with every output's amount summed, how many of the
    // wallet's rows in it are inputs and how many are double spent, newest
    // first. The latest rows are the last inserted (row_cursor, SQLite's row
    // order). The two lists joined are cut to `limit` in the order SQLite's
    // UNION gives them (sorted by its columns). The wallet's latest inputs and
    // outputs are read newest first from indexes transaction_input_wallet_cursor
    // and transaction_output_wallet_cursor (address_key_identifier,
    // row_cursor), stopping at `limit` (FORCE INDEX: also for a wallet holding
    // most of the rows); each transaction and its outputs by their keys
    getTransactionsByAddressKeyIdentifier(keyIdentifier, limit = 1000) {
        return this.database.query(
            'WITH wallet_row AS (' +
            '(SELECT * FROM (SELECT ti.transaction_id, ti.is_double_spend, 1 AS withdrawal, t.transaction_date FROM transaction_input ti FORCE INDEX (transaction_input_wallet_cursor) ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = ti.transaction_id ' +
            'WHERE ti.address_key_identifier = ? AND ti.status <> 3 ' +
            'ORDER BY ti.row_cursor DESC LIMIT ?) AS spent) ' +
            'UNION ' +
            '(SELECT * FROM (SELECT o.transaction_id, o.is_double_spend, 0 AS withdrawal, t.transaction_date FROM transaction_output o FORCE INDEX (transaction_output_wallet_cursor) ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = o.transaction_id ' +
            'WHERE o.address_key_identifier = ? AND o.status <> 3 ' +
            'ORDER BY o.row_cursor DESC LIMIT ?) AS paid) ' +
            'ORDER BY transaction_id, is_double_spend, withdrawal, transaction_date LIMIT ?' +
            '), ' +
            'wallet_side AS (SELECT transaction_id, SUM(withdrawal) AS withdrawal, COALESCE(SUM(is_double_spend), 0) AS is_double_spend FROM wallet_row GROUP BY transaction_id), ' +
            'wallet_amount AS (SELECT o.transaction_id, SUM(o.amount) AS amount FROM wallet_side s STRAIGHT_JOIN transaction_output o ON o.transaction_id = s.transaction_id GROUP BY o.transaction_id) ' +
            'SELECT t.transaction_id, t.transaction_date, a.amount, s.withdrawal, t.stable_date, t.parent_date, s.is_double_spend FROM wallet_side s ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = s.transaction_id ' +
            'STRAIGHT_JOIN wallet_amount a ON a.transaction_id = s.transaction_id ' +
            'ORDER BY t.transaction_date DESC',
            [keyIdentifier, Number(limit), keyIdentifier, Number(limit), Number(limit)]
        ).then(rows => rows.map(row => ({
            ...row,
            amount         : amountOf(row.amount),
            withdrawal     : amountOf(row.withdrawal),
            is_double_spend: amountOf(row.is_double_spend)
        })));
    }

    // index transaction_output_wallet_balance (address_key_identifier, ...)
    getReceivedTransactionOutputCountByAddressKeyIdentifier(keyIdentifier) {
        return this.database.query(
            'SELECT COUNT(*) AS transaction_count FROM transaction_output WHERE address_key_identifier = ?',
            [keyIdentifier]
        ).then(([row]) => amountOf(row.transaction_count));
    }

    // how many transactions the wallet spent in or was paid in, each once:
    // its inputs by index transaction_input_wallet, its outputs by
    // transaction_output_wallet_balance, both from the index alone
    getTransactionCountByAddressKeyIdentifier(keyIdentifier) {
        return this.database.query(
            'SELECT COUNT(*) AS transaction_count FROM (' +
            'SELECT transaction_id FROM transaction_input WHERE address_key_identifier = ? ' +
            'UNION SELECT transaction_id FROM transaction_output WHERE address_key_identifier = ?' +
            ') AS wallet_transaction',
            [keyIdentifier, keyIdentifier]
        ).then(([row]) => amountOf(row.transaction_count));
    }

    // the outputs of these transactions (optionally only those to a key), by
    // transaction_output's key (transaction_id, output_position)
    listTransactionOutputOf(transactionIDList, keyIdentifier) {
        return this.database.query(
            `SELECT transaction_id, output_position, address, address_key_identifier, amount FROM transaction_output WHERE transaction_id IN (${transactionIDList.map(() => '?').join(', ')})` +
            (keyIdentifier ? ' AND address_key_identifier = ?' : ''),
            keyIdentifier ? [...transactionIDList, keyIdentifier] : [...transactionIDList]
        );
    }

    // the inputs of these transactions (optionally only those from a key), by
    // transaction_input's key (transaction_id, input_position)
    listTransactionInputOf(transactionIDList, keyIdentifier) {
        return this.database.query(
            `SELECT transaction_id, input_position, output_transaction_id, output_position, address_key_identifier FROM transaction_input WHERE transaction_id IN (${transactionIDList.map(() => '?').join(', ')})` +
            (keyIdentifier ? ' AND address_key_identifier = ?' : ''),
            keyIdentifier ? [...transactionIDList, keyIdentifier] : [...transactionIDList]
        );
    }

    // by transaction's key
    listTransactionHeaderOf(transactionIDList) {
        return this.database.query(
            `SELECT transaction_id, transaction_date, is_stable, status FROM \`transaction\` WHERE transaction_id IN (${transactionIDList.map(() => '?').join(', ')})`,
            [...transactionIDList]
        );
    }

    // the parent links of these transactions (direction 'parent': by index
    // transaction_parent_child) or the links to them from their children
    // (direction 'child': by the key, transaction_id_parent first)
    listTransactionParentOf(transactionIDList, direction) {
        const column = direction === 'parent' ? 'transaction_id_child' : 'transaction_id_parent';
        return this.database.query(
            `SELECT transaction_id_child, transaction_id_parent FROM transaction_parent WHERE ${column} IN (${transactionIDList.map(() => '?').join(', ')})`,
            [...transactionIDList]
        );
    }

    // the inputs spending a transaction's outputs, with their transaction's
    // status: by index transaction_input_spent_output (output_transaction_id,
    // output_position), each transaction by its key
    listTransactionSpender(transactionID) {
        return this.database.query(
            'SELECT i.transaction_id, i.output_position, i.status, i.is_double_spend, t.status AS transaction_status FROM transaction_input i ' +
            'LEFT JOIN `transaction` t ON t.transaction_id = i.transaction_id WHERE i.output_transaction_id = ?',
            [transactionID]
        );
    }

    // the last row of transaction_output_attribute (row_cursor, SQLite's row
    // order, the API's cursor), from row_cursor's unique index
    getAttributeCursorMax() {
        return this.database.query('SELECT MAX(row_cursor) AS cursor_max FROM transaction_output_attribute')
                   .then(([row]) => amountOf(row.cursor_max) || 0);
    }

    // the cursor (row_cursor) and transaction of a key's inputs or outputs
    // after a cursor, in row order: by index transaction_input_wallet_cursor
    // or transaction_output_wallet_cursor (address_key_identifier, row_cursor),
    // named (FORCE INDEX) also for a wallet holding most of the rows
    listWalletRowSince(table, keyIdentifier, cursor) {
        if (!['transaction_input', 'transaction_output'].includes(table)) {
            return Promise.reject(new Error(`no table ${table}`));
        }
        return this.database.query(
            `SELECT row_cursor AS \`cursor\`, transaction_id FROM ${table} FORCE INDEX (${table}_wallet_cursor) WHERE address_key_identifier = ? AND row_cursor > ? AND status <> 3 ORDER BY row_cursor`,
            [keyIdentifier, cursor]
        ).then(rows => rows.map(row => ({...row, cursor: amountOf(row.cursor)})));
    }

    // whom these transactions paid, other than the key (the fee left out): the
    // outputs by their key (transaction_id first), each transaction by its key
    listCounterpartyPaid(transactionIDList, keyIdentifier) {
        return this.database.query(
            'SELECT o.transaction_id, o.address_key_identifier, t.transaction_date FROM transaction_output o ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = o.transaction_id ' +
            `WHERE o.transaction_id IN (${transactionIDList.map(() => '?').join(', ')}) AND o.address_key_identifier <> ? AND o.output_position >= 0 AND t.status <> 3 ` +
            'GROUP BY o.transaction_id, o.address_key_identifier',
            [...transactionIDList, keyIdentifier]
        );
    }

    // whom these transactions paid (the fee left out), by transaction_output's
    // key (transaction_id first)
    listCounterpartyRecipient(transactionIDList) {
        return this.database.query(
            `SELECT transaction_id, address_key_identifier FROM transaction_output WHERE transaction_id IN (${transactionIDList.map(() => '?').join(', ')}) AND output_position >= 0`,
            [...transactionIDList]
        );
    }

    // who paid into these transactions, other than the key: the inputs by
    // their key (transaction_id first), each transaction by its key
    listCounterpartyPaidBy(transactionIDList, keyIdentifier) {
        return this.database.query(
            'SELECT i.transaction_id, i.address_key_identifier, t.transaction_date FROM transaction_input i ' +
            'STRAIGHT_JOIN `transaction` t ON t.transaction_id = i.transaction_id ' +
            `WHERE i.transaction_id IN (${transactionIDList.map(() => '?').join(', ')}) AND i.address_key_identifier IS NOT NULL AND i.address_key_identifier <> ? AND t.status <> 3 ` +
            'GROUP BY i.transaction_id, i.address_key_identifier',
            [...transactionIDList, keyIdentifier]
        );
    }

    /**
     * list_transaction with the filters it had (where: a column, or
     * <column>_begin / _end for a range, as Database.buildQuery reads them)
     * and its optional ones: nodeID (made or proxied by that node), countOnly
     * (the count of the rows), detail (each row's parent ids, output count
     * and output amount, the fee left out). The rows are read by the
     * transaction indexes of the filter or order asked for
     * (transaction_create_date, transaction_date, transaction_node_origin,
     * transaction_node_proxy); a node's rows as the union of its two
     */
    listTransactionFiltered(where, {nodeID, countOnly, detail}, orderBy, limit, shardID) {
        const conditions = [];
        const parameters = [];
        for (const key of Object.keys(where || {})) {
            const value = where[key];
            const range = /_(begin|min|end|max)$/.exec(key);
            if (value === undefined || (range && !value)) {
                continue;
            }
            if (range) {
                conditions.push(`\`${key.substring(0, key.lastIndexOf('_'))}\` ${['begin', 'min'].includes(range[1]) ? '>=' : '<='} ?`);
            }
            else {
                conditions.push(`\`${key}\` = ?`);
            }
            parameters.push(value);
        }
        if (shardID) {
            conditions.push('shard_id = ?');
            parameters.push(shardID);
        }
        const whereSQL = conditions.length ? ` WHERE ${conditions.join(' AND ')}` : '';
        if (nodeID) {
            const node = ` ${conditions.length ? 'AND' : 'WHERE'} node_id_origin = ? UNION SELECT {columns} FROM \`transaction\`${whereSQL} ${conditions.length ? 'AND' : 'WHERE'} node_id_proxy = ?`;
            const both = [...parameters, nodeID, ...parameters, nodeID];
            if (countOnly) {
                return this.database.query(`SELECT COUNT(*) AS transaction_count FROM (SELECT transaction_id FROM \`transaction\`${whereSQL}${node.replace('{columns}', 'transaction_id')}) AS node_transaction`, both)
                           .then(rows => rows.map(row => ({transaction_count: amountOf(row.transaction_count)})));
            }
            return this.database.query(`SELECT * FROM (SELECT ${TRANSACTION_LIST} FROM \`transaction\`${whereSQL}${node.replace('{columns}', TRANSACTION_LIST)}) AS node_transaction ORDER BY ${orderBy} LIMIT ?`, [...both, Number(limit)])
                       .then(rows => this._withDetail(rows, detail));
        }
        if (countOnly) {
            return this.database.query(`SELECT COUNT(*) AS transaction_count FROM \`transaction\`${whereSQL}`, parameters)
                       .then(rows => rows.map(row => ({transaction_count: amountOf(row.transaction_count)})));
        }
        return this.database.query(`SELECT ${TRANSACTION_LIST} FROM \`transaction\`${whereSQL} ORDER BY ${orderBy} LIMIT ?`, [...parameters, Number(limit)])
                   .then(rows => this._withDetail(rows, detail));
    }

    // each row's parent ids (by index transaction_parent_child), output count
    // and output amount (by transaction_output's key, the fee left out)
    _withDetail(rows, detail) {
        if (!detail || !rows.length) {
            return rows;
        }
        const ids  = rows.map(row => row.transaction_id);
        const list = ids.map(() => '?').join(', ');
        return Promise.all([
            this.database.query(`SELECT transaction_id_child, transaction_id_parent FROM transaction_parent WHERE transaction_id_child IN (${list}) ORDER BY transaction_id_parent`, ids),
            this.database.query(`SELECT transaction_id, COUNT(*) AS output_count, SUM(amount) AS output_amount FROM transaction_output WHERE transaction_id IN (${list}) AND output_position >= 0 GROUP BY transaction_id`, ids)
        ]).then(([parents, outputs]) => {
            const parentOf = new Map(ids.map(id => [id, []]));
            parents.forEach(p => parentOf.get(p.transaction_id_child).push(p.transaction_id_parent));
            const outputOf = new Map(outputs.map(o => [o.transaction_id, o]));
            rows.forEach(row => {
                const output                   = outputOf.get(row.transaction_id);
                row.transaction_parent_id_list = parentOf.get(row.transaction_id);
                row.output_count               = output ? amountOf(output.output_count) : 0;
                row.output_amount              = output ? amountOf(output.output_amount) : 0;
            });
            return rows;
        });
    }

    // a transaction's output attributes with their type, by
    // transaction_output_attribute's key (transaction_id first); the columns
    // SQLite's * gives (row_cursor, SQLite's row order, is not one)
    getTransactionOutputAttributes(transactionID) {
        return this.database.query(
            'SELECT transaction_id, attribute_type_id, shard_id, value, status, create_date FROM transaction_output_attribute WHERE transaction_id = ?',
            [transactionID]
        ).then(rows => {
            rows.forEach(row => row['attribute_type'] = this.normalizationRepository.getType(row.attribute_type_id));
            return rows;
        }, err => Promise.reject(err.message));
    }

    // deletes the transaction when it has no signature (deleteTransaction);
    // the transaction by its key, its signatures by transaction_signature's
    // key (transaction_id first)
    async _deleteTransactionWithoutSignatures(transactionID) {
        const unlock = await this._lockTransactionForRecovery(transactionID);
        try {
            const [row] = await this.database.query(
                'SELECT t.transaction_id FROM `transaction` t WHERE t.transaction_id = ? ' +
                'AND NOT EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = t.transaction_id)',
                [transactionID]
            );
            if (!row) {
                this.clearTransactionObjectCache(transactionID);
                return false;
            }
            await this.deleteTransaction(transactionID, {strict: true});
            console.log('[transaction-object] deleted transaction with missing signatures', transactionID, this.database.shardID);
            return true;
        }
        finally {
            unlock();
        }
    }

    // by index transaction_parent_child
    getTransactionParents(transactionID) {
        return this.database.query(
            'SELECT transaction_id_parent FROM transaction_parent WHERE transaction_id_child = ?',
            [transactionID]
        ).then(rows => rows.map(r => r.transaction_id_parent));
    }

    // by transaction_parent's key (transaction_id_parent first)
    getTransactionChildren(transactionID) {
        return this.database.query(
            'SELECT transaction_id_child FROM transaction_parent WHERE transaction_id_parent = ?',
            [transactionID]
        ).then(rows => rows.map(r => r.transaction_id_child));
    }

    // the first input (in the order given) whose source transaction, or
    // source output (or any output of that transaction, with
    // includeSiblingOutputs), is invalid (status 3): the inputs as a VALUES
    // table, each source by its key
    findInvalidInputSource(inputs, includeSiblingOutputs = false) {
        if (inputs.length === 0) {
            return Promise.resolve();
        }
        const rows       = inputs.map(() => 'ROW(?, ?, ?)').join(', ');
        const parameters = inputs.flatMap((input, position) => [input.output_transaction_id, input.output_position, position]);
        return this.database.query(
            `WITH source (output_transaction_id, output_position, input_order) AS (VALUES ${rows}) ` +
            'SELECT source.output_transaction_id, source.output_position FROM source ' +
            'WHERE EXISTS (SELECT 1 FROM `transaction` t WHERE t.transaction_id = source.output_transaction_id AND t.status = 3) ' +
            'OR EXISTS (SELECT 1 FROM transaction_output o WHERE o.transaction_id = source.output_transaction_id AND o.status = 3' +
            (includeSiblingOutputs ? '' : ' AND o.output_position = source.output_position') + ') ' +
            'ORDER BY source.input_order LIMIT 1',
            parameters
        ).then(([row]) => row);
    }

    // the columns SQLite's * gives (row_cursor, SQLite's row order, is not
    // one), by transaction_output's key (transaction_id first)
    getTransactionOutputs(transactionID) {
        return this.database.query(
            'SELECT transaction_id, shard_id, output_position, address, address_key_identifier, amount, stable_date, is_stable, ' +
            'spent_date, is_spent, double_spend_date, is_double_spend, status, create_date FROM transaction_output WHERE transaction_id = ?',
            [transactionID]
        );
    }

    // a transaction's inputs, the columns SQLite's * gives, by the key
    getTransactionInputs(transactionID) {
        return this.database.query(
            `SELECT ${INPUT_COLUMNS.join(', ')} FROM transaction_input WHERE transaction_id = ?`,
            [transactionID]
        );
    }

    // Omit MySQL's row_cursor just as the individual reads do.
    _validationColumns() {
        return {transaction: TRANSACTION_LIST, input: INPUT_COLUMNS.join(', '), output: OUTPUT_COLUMNS.join(', ')};
    }

    _singleValidationQuery(addressTable, prefetch) {
        return singleValidationQuery(TRANSACTION_LIST, 'JSON_ARRAYAGG', addressTable, prefetch);
    }

    // Probe transaction_input_spent_output with each exact output pair.
    // A null exclusion includes every spender when rechecking multiple payments.
    _readCompetingInputBatch(transactionID, inputs, includeShardZero) {
        const single = inputs.length === 1;
        const sources = single ? '' :
                        `WITH source(output_transaction_id, output_position) AS (VALUES ${inputs.map(() => 'ROW(?, ?)').join(', ')}) `;
        const probe = schema => single ? `
            SELECT i.transaction_id, i.output_transaction_id, i.output_position
            FROM ${schema}transaction_input i JOIN ${schema}\`transaction\` t ON t.transaction_id = i.transaction_id
            WHERE i.output_transaction_id = ? AND i.output_position = ? AND NOT (i.transaction_id <=> ?)` : `
            SELECT i.transaction_id, i.output_transaction_id, i.output_position
            FROM source s
            JOIN ${schema}transaction_input i ON i.output_transaction_id = s.output_transaction_id AND i.output_position = s.output_position
            JOIN ${schema}\`transaction\` t ON t.transaction_id = i.transaction_id
            WHERE NOT (i.transaction_id <=> ?)`;
        const parameters = inputs.flatMap(input => [input.output_transaction_id, input.output_position]);
        parameters.push(transactionID);
        if (includeShardZero) {
            // Both sides use the same source CTE for a multi-input payment.
            return this.database.query(`${sources}${probe(this.database.shardZero + '.')} UNION ALL ${probe('')}`,
                single ? parameters.concat(parameters) : parameters.concat(transactionID));
        }
        return this.database.query(sources + probe(''), parameters);
    }

    // inputs with their transaction's date and create_date, by a where
    // (whereOf); read by the index of the filter given (the key,
    // transaction_input_spent_output, transaction_input_wallet), each
    // transaction by its key
    listTransactionInput(where, orderBy, limit, shardID) {
        const filter = whereOf(where, shardID);
        return this.database.query(
            `SELECT ${columnsOf('transaction_input', INPUT_COLUMNS)}, \`transaction\`.transaction_date, \`transaction\`.create_date AS transaction_create_date ` +
            'FROM transaction_input INNER JOIN `transaction` ON transaction_input.transaction_id = `transaction`.transaction_id' +
            filter.sql + (orderBy ? ` ORDER BY ${orderBy}` : '') + (limit ? ' LIMIT ?' : ''),
            limit ? [...filter.parameters, Number(limit)] : filter.parameters
        );
    }

    // outputs with their transaction's date, create_date and status, by a
    // where (whereOf); read by the index of the filter given (the key,
    // transaction_output_wallet_balance, transaction_output_address_balance),
    // each transaction by its key. notHeld leaves out the outputs a stored
    // spend still holds (live-spend.js)
    listTransactionOutput(where, orderBy, limit, notHeld = false) {
        const filter = whereOf(where);
        return this.database.query(
            `SELECT ${columnsOf('transaction_output', OUTPUT_COLUMNS)}, \`transaction\`.transaction_date, \`transaction\`.create_date AS transaction_create_date, \`transaction\`.status AS transaction_status ` +
            'FROM transaction_output INNER JOIN `transaction` ON transaction_output.transaction_id = `transaction`.transaction_id' +
            (notHeld ? ` AND ${this._noLiveSpend('transaction_output')}` : '') +
            filter.sql + (orderBy ? ` ORDER BY ${orderBy}` : '') + (limit ? ' LIMIT ?' : ''),
            limit ? [...filter.parameters, Number(limit)] : filter.parameters
        );
    }

    // how many outputs match a where (whereOf); the wallet's form (key,
    // is_spent, is_double_spend, status) from index
    // transaction_output_wallet_balance alone
    countTransactionOutputs(where) {
        const filter = whereOf(where);
        return this.database.query(`SELECT COUNT(*) AS total FROM transaction_output${filter.sql}`, filter.parameters)
                   .then(([row]) => amountOf(row.total));
    }

    // the stats counts (get_stat_summary): this shard's transactions and shard
    // zero's, as on SQLite
    _countLedger(where) {
        const side = table => `(SELECT COUNT(*) FROM ${table}${where})`;
        return this.database.query(`SELECT ${side('`transaction`')} + ${side(`${this.shardZero}.\`transaction\``)} AS total`).then(([row]) => amountOf(row.total) || 0);
    }

    countAllTransactions() {
        return this._countLedger('');
    }

    countAllUnstableTransactions() {
        return this._countLedger(' WHERE is_stable = 0');
    }

    // the transactions of the wallet's outputs no input spends: its outputs
    // by index transaction_output_wallet_balance, each looked for among the
    // inputs by transaction_input_spent_output (output_transaction_id,
    // output_position); as a LEFT JOIN (MySQL reads a NOT EXISTS here as an
    // anti-join over every input)
    listWalletLeafTransactions(addressKeyIdentifier) {
        return this.database.query(
            'SELECT o.transaction_id FROM transaction_output o ' +
            'LEFT JOIN transaction_input i ON i.output_transaction_id = o.transaction_id AND i.output_position = o.output_position ' +
            'WHERE o.address_key_identifier = ? AND i.output_transaction_id IS NULL',
            [addressKeyIdentifier]
        );
    }

    // The SQLite wallet sync walks rowid pages. Here each database has
    // wallet indexes for both directions. Check spenders and change in the
    // same database as the wallet row, then deduplicate across databases.
    getTransactionToSyncWallet(addressKeyIdentifier) {
        const side = schema => `SELECT o.transaction_id
            FROM ${schema}transaction_output o FORCE INDEX (transaction_output_wallet_cursor)
            LEFT JOIN ${schema}transaction_input i ON i.output_transaction_id = o.transaction_id
                AND i.output_position = o.output_position
            WHERE o.address_key_identifier = ? AND i.transaction_id IS NULL
            UNION SELECT i.transaction_id
            FROM ${schema}transaction_input i FORCE INDEX (transaction_input_wallet_cursor)
            LEFT JOIN ${schema}transaction_output o ON o.transaction_id = i.transaction_id AND o.address_key_identifier = ?
            WHERE i.address_key_identifier = ? AND o.transaction_id IS NULL`;
        const schemas = this.database.shardZero ? [this.database.shardZero + '.', ''] : [''];
        return this.database.query(schemas.map(side).join(' UNION ') + ' ORDER BY transaction_id',
            Array(3 * schemas.length).fill(addressKeyIdentifier));
    }

    // the wallet's outputs in this shard (the columns SQLite's * gives) of
    // transactions none of whose wallet outputs, here or in shard zero, is
    // spent by an input (here or in shard zero) of a transaction with a valid
    // output (not double spent, status not 3) in the input's database. The
    // wallet's outputs by transaction_output_wallet_cursor, the inputs
    // spending them by transaction_input_spent_output, the spender's outputs
    // by transaction_output's key
    listWalletTransactionOutputNotSpent(addressKeyIdentifier) {
        // '' is this database, this.shardZero + '.' the main one
        const spent = (outputs, inputs) => `SELECT o.transaction_id FROM ${outputs}transaction_output o ` +
                                           `INNER JOIN ${inputs}transaction_input i ON o.transaction_id = i.output_transaction_id AND o.output_position = i.output_position ` +
                                           `INNER JOIN ${inputs}transaction_output o2 ON o2.transaction_id = i.transaction_id AND o2.is_double_spend = 0 AND o2.status <> 3 ` +
                                           'WHERE o.address_key_identifier = ?';
        const main  = `${this.shardZero}.`;
        const pairs = [['', ''], ['', main], [main, ''], [main, main]];
        const sql   = pairs.map(([outputs, inputs]) => spent(outputs, inputs)).join(' UNION ');
        return this.database.query(
            `SELECT ${OUTPUT_COLUMNS.join(', ')} FROM transaction_output WHERE address_key_identifier = ? AND transaction_id NOT IN (${sql})`,
            [addressKeyIdentifier, ...pairs.map(() => addressKeyIdentifier)]
        );
    }

    // the first input matching a where (whereOf), in the order SQLite keeps
    // them (row_cursor); read by the key (transaction_id, input_position)
    getTransactionInput(where) {
        const filter = whereOf(where);
        return this.database.query(
            `SELECT ${INPUT_COLUMNS.join(', ')} FROM transaction_input${filter.sql} ORDER BY row_cursor LIMIT 1`,
            filter.parameters
        ).then(([row]) => row);
    }

    // the first output matching a where (whereOf), with its transaction's
    // date, in the order SQLite keeps them (row_cursor); read by the keys
    getTransactionOutput(where) {
        const filter = whereOf(where);
        return this.database.query(
            `SELECT ${columnsOf('transaction_output', OUTPUT_COLUMNS)}, \`transaction\`.transaction_date ` +
            'FROM transaction_output INNER JOIN `transaction` ON transaction_output.transaction_id = `transaction`.transaction_id' +
            filter.sql + ' ORDER BY transaction_output.row_cursor LIMIT 1',
            filter.parameters
        ).then(([row]) => row);
    }

    // read by the key
    isTransactionStable(transactionID) {
        return this.database.query('SELECT transaction_id FROM `transaction` WHERE transaction_id = ? AND is_stable = 1', [transactionID])
                   .then(rows => rows.length > 0);
    }

    // the oldest unstable, not invalid transaction with outputs, made over 30
    // seconds ago, not in the list given; unless hibernated ones are asked
    // for, only those not yet expired or with an unbound signer
    findUnstableTransaction(excludeTransactionIDList, returnHibernatedTransactions = false, settledInputsOnly = false) {
        const excluded   = excludeTransactionIDList || [];
        const parameters = [Math.floor(Date.now() / 1000) - settleDelay(), ...excluded];
        let expiration   = '';
        if (!returnHibernatedTransactions) {
            expiration = ' AND (t.transaction_date > ? OR EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = t.transaction_id AND s.status = ?))';
            parameters.push(Math.floor((ntp.now().getTime() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60 * 1000) / 1000), UNBOUND_SIGNER_STATUS);
        }
        return this.database.query(
            `SELECT ${columnsOf('t', TRANSACTION_COLUMNS)} FROM \`transaction\` t WHERE t.create_date < ?` + ' AND t.is_stable = 0 AND t.status <> 3 ' +
            'AND EXISTS (SELECT 1 FROM transaction_output o WHERE o.transaction_id = t.transaction_id)' +
            (excluded.length ? ` AND t.transaction_id NOT IN (${excluded.map(() => '?').join(', ')})` : '') +
            expiration + (settledInputsOnly ? settledInputsSQL : '') +
            ' ORDER BY t.create_date, t.transaction_date, t.transaction_id LIMIT 1',
            parameters
        );
    }

    // a transaction's signers, each with its address's public key (none for
    // an unbound signer); read by transaction_signature's key
    getTransactionSignatures(transactionID) {
        return this.database.query('SELECT * FROM transaction_signature WHERE transaction_id = ?', [transactionID])
                   .then(rows => Promise.all(rows.map(async signer => {
                       const keyPublic = signer.status === UNBOUND_SIGNER_STATUS ? null :
                                         await this.addressRepository.getAddressBaseAttribute(signer.address_base, 'key_public');
                       return {...signer, address_attribute: {key_public: keyPublic}};
                   })));
    }

    // develop's answer, kept: always false. Develop reads the flag off the
    // rows list (row.is_double_spend of an array), never off a row; whether
    // to answer the real value is Eriksson's call. The read still runs, by
    // transaction_output's key, so an error rejects as on SQLite
    isDoubleSpendTransaction(transactionID) {
        return this.database.query('SELECT 1 FROM transaction_output WHERE transaction_id = ? AND is_double_spend = 1 LIMIT 1', [transactionID])
                   .then(() => false);
    }

    // the other valid transactions spending the input's output, one row for
    // each of their valid outputs, with the transaction's date; the spenders
    // by transaction_input_spent_output, the rest by the keys
    getInputDoubleSpend(input, transactionID) {
        return this.database.query(
            `SELECT ${columnsOf('transaction_input', INPUT_COLUMNS)}, \`transaction\`.transaction_date FROM transaction_input ` +
            'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_input.transaction_id ' +
            'INNER JOIN transaction_output ON transaction_output.transaction_id = `transaction`.transaction_id ' +
            'WHERE transaction_input.output_transaction_id = ? AND transaction_input.output_position = ? AND transaction_input.transaction_id <> ? ' +
            'AND transaction_output.is_double_spend = 0 AND `transaction`.status <> 3 ' +
            'AND NOT EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = `transaction`.transaction_id AND s.status = ?)',
            [input.output_transaction_id, input.output_position, transactionID, UNBOUND_SIGNER_STATUS]
        );
    }

    // the transactions spending an output, without an unbound signer, one row
    // for each of their outputs with its is_double_spend and is_spent, the
    // date as a Date; the spenders by transaction_input_spent_output, the
    // rest by the keys
    listTransactionSpendingOutput(transactionID, outputPosition) {
        return this.database.query(
            `SELECT ${columnsOf('t', TRANSACTION_COLUMNS)}, o.is_double_spend, o.is_spent FROM \`transaction\` t ` +
            'INNER JOIN transaction_input i ON t.transaction_id = i.transaction_id ' +
            'INNER JOIN transaction_output o ON o.transaction_id = t.transaction_id ' +
            'WHERE i.output_transaction_id = ? AND i.output_position = ? ' +
            'AND NOT EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = t.transaction_id AND s.status = ?)',
            [transactionID, outputPosition, UNBOUND_SIGNER_STATUS]
        ).then(rows => {
            rows.forEach(row => row.transaction_date = new Date(row.transaction_date * 1000));
            return rows;
        });
    }

    // the transactions spending any output of a transaction, without an
    // unbound signer; by transaction_input_spent_output and the keys
    getSpendTransactions(transactionID) {
        return this.database.query(
            'SELECT i.transaction_id FROM transaction_input i INNER JOIN `transaction` t ON i.transaction_id = t.transaction_id ' +
            'WHERE i.output_transaction_id = ? AND NOT EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = t.transaction_id AND s.status = ?)',
            [transactionID, UNBOUND_SIGNER_STATUS]
        );
    }

    // the earliest date a valid transaction without an unbound signer spent
    // an output; by transaction_input_spent_output and the keys
    getOutputSpendDate(transactionID, outputPosition) {
        return this.database.query(
            'SELECT MIN(t.transaction_date) AS transaction_date FROM `transaction` t ' +
            'INNER JOIN transaction_input i ON i.transaction_id = t.transaction_id ' +
            'INNER JOIN transaction_output o ON i.transaction_id = o.transaction_id ' +
            'WHERE i.output_transaction_id = ? AND i.output_position = ? AND o.status <> 3 AND o.is_double_spend = 0 ' +
            'AND NOT EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = t.transaction_id AND s.status = ?)',
            [transactionID, outputPosition, UNBOUND_SIGNER_STATUS]
        ).then(([row]) => amountOf(row.transaction_date));
    }

    // a wallet's stable, unspent, valid outputs of transactions dated before
    // now, but NFT and bridge addresses', with the transaction's date; an
    // error answers nothing, as on SQLite; by transaction_output_wallet_balance
    // (a range over the wallet's stable, unspent, not double spent outputs)
    // and the transaction's key. FORCE INDEX: with amount and address in that
    // index the optimizer takes transaction_output_wallet_cursor for a wallet
    // holding many outputs and reads every one of its outputs' rows (Jarvis,
    // Dec 10: 841,740 rows for one wallet, p95 16 s to 74 s)
    getFreeOutput(addressKeyIdentifier) {
        return this.database.query(
            `SELECT ${columnsOf('transaction_output', OUTPUT_COLUMNS)}, \`transaction\`.transaction_date FROM transaction_output FORCE INDEX (transaction_output_wallet_balance) ` +
            'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
            'WHERE transaction_output.address_key_identifier = ? AND transaction_output.is_spent = 0 AND transaction_output.is_stable = 1 ' +
            'AND transaction_output.is_double_spend = 0 AND transaction_output.status <> 3 AND `transaction`.transaction_date < ? ' +
            `AND transaction_output.address ${ADDRESS_NOT_LIKE} AND transaction_output.address ${ADDRESS_NOT_LIKE} AND ${this._noLiveSpend('transaction_output')}`,
            [addressKeyIdentifier, Math.floor(ntp.now().getTime() / 1000), ...addressExclusions()]
        ).catch(() => undefined);
    }

    // a page of getFreeOutput's outputs in order of amount, transaction id
    // and output position (core/wallet/free-output.js), after the last output
    // of the page before when given; by transaction_output_free_amount, read
    // from where the page before ended, and the transaction's key. the first
    // page starts after a place before every output, so it is read the same
    // way (without it the optimizer reads every transaction of the dates)
    listFreeOutputPage(addressKeyIdentifier, {descending = false, after = null, limit}) {
        const direction  = descending ? 'DESC' : 'ASC';
        const beyond     = descending ? '<' : '>';
        const start      = after || (descending ? {
            amount         : Number.MAX_SAFE_INTEGER,
            transaction_id : '~',
            output_position: 0
        } : {
            amount         : -1,
            transaction_id : '',
            output_position: -1
        });
        const parameters = [addressKeyIdentifier, Math.floor(ntp.now().getTime() / 1000), ...addressExclusions(),
            start.amount, start.amount, start.transaction_id, start.transaction_id, start.output_position, Number(limit)];
        const cursor     = `AND (transaction_output.amount ${beyond} ? OR (transaction_output.amount = ? AND (transaction_output.transaction_id ${beyond} ? ` +
                           `OR (transaction_output.transaction_id = ? AND transaction_output.output_position ${beyond} ?)))) `;
        return this.database.query(
            `SELECT ${columnsOf('transaction_output', OUTPUT_COLUMNS)}, \`transaction\`.transaction_date FROM transaction_output ` +
            'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
            'WHERE transaction_output.address_key_identifier = ? AND transaction_output.is_spent = 0 AND transaction_output.is_stable = 1 ' +
            'AND transaction_output.is_double_spend = 0 AND transaction_output.status <> 3 AND `transaction`.transaction_date < ? ' +
            `AND transaction_output.address ${ADDRESS_NOT_LIKE} AND transaction_output.address ${ADDRESS_NOT_LIKE} ` +
            `AND ${this._noLiveSpend('transaction_output')} ` +
            cursor +
            `ORDER BY transaction_output.amount ${direction}, transaction_output.transaction_id ${direction}, transaction_output.output_position ${direction} LIMIT ?`,
            parameters
        );
    }

    // how many outputs getFreeOutput answers, counted; by
    // transaction_output_wallet_balance and the transaction's key
    countWalletFreeOutput(addressKeyIdentifier) {
        return this.database.query(
            'SELECT COUNT(1) AS count FROM transaction_output ' +
            'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
            'WHERE transaction_output.address_key_identifier = ? AND transaction_output.is_spent = 0 AND transaction_output.is_stable = 1 ' +
            'AND transaction_output.is_double_spend = 0 AND transaction_output.status <> 3 AND `transaction`.transaction_date < ? ' +
            `AND transaction_output.address ${ADDRESS_NOT_LIKE} AND transaction_output.address ${ADDRESS_NOT_LIKE} AND ${this._noLiveSpend('transaction_output')}`,
            [addressKeyIdentifier, Math.floor(ntp.now().getTime() / 1000), ...addressExclusions()]
        ).then(([row]) => amountOf(row.count));
    }

    // the transactions holding a wallet's stable, unspent, valid outputs, and
    // when asked those holding its double spent outputs no input spends; an
    // error answers none, as on SQLite; by transaction_output_wallet_balance,
    // the spent outputs' inputs by transaction_input_spent_output
    listTransactionWithFreeOutput(addressKeyIdentifier, includeDoubleSpend = false) {
        return this.database.query(
            'SELECT DISTINCT transaction_id FROM transaction_output ' +
            'WHERE address_key_identifier = ? AND is_spent = 0 AND is_stable = 1 AND is_double_spend = 0 AND status <> 3' +
            (!includeDoubleSpend ? '' :
             ' UNION SELECT DISTINCT o.transaction_id FROM transaction_output o ' +
             'LEFT JOIN transaction_input i ON i.output_transaction_id = o.transaction_id AND i.output_position = o.output_position ' +
             'WHERE o.address_key_identifier = ? AND o.is_spent = 1 AND o.is_stable = 1 AND o.is_double_spend = 1 AND o.status <> 3 ' +
             'AND i.transaction_id IS NULL'),
            includeDoubleSpend ? [addressKeyIdentifier, addressKeyIdentifier] : [addressKeyIdentifier]
        ).catch(() => []);
    }

    // the date of the latest transaction paying an address, as a Date; the
    // address's outputs by transaction_output_address_balance, each
    // transaction by its key
    getLastTransactionByAddress(address) {
        return this.database.query(
            'SELECT `transaction`.transaction_date FROM transaction_output ' +
            'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
            'WHERE transaction_output.address = ? ORDER BY `transaction`.transaction_date DESC LIMIT 1',
            [address]
        ).then(([row]) => row ? new Date(row.transaction_date * 1000) : undefined);
    }

    // two transactions picked at random among those no transaction names as
    // parent; by transaction_free
    getFreeTransactions() {
        return this.database.query(`SELECT ${TRANSACTION_LIST} FROM \`transaction\` WHERE is_parent = 0 ORDER BY RAND() LIMIT 2`);
    }

    // the newest transactions to the limit; by transaction_date
    getTopNTransactions(limit) {
        return this.database.query(`SELECT ${TRANSACTION_LIST} FROM \`transaction\` ORDER BY transaction_date DESC LIMIT ?`, [Number(limit)]);
    }

    // how many transactions, counted
    getTransactionCount() {
        return this.database.query('SELECT COUNT(*) AS count FROM `transaction`').then(([row]) => amountOf(row.count));
    }

    // how many transactions no transaction names as parent, counted by
    // transaction_free
    getFreeTransactionsCount() {
        return this.database.query('SELECT COUNT(*) AS count FROM `transaction` WHERE is_parent = 0').then(([row]) => amountOf(row.count));
    }

    // how many transactions some transaction names as parent, counted by
    // transaction_free
    getIncludedTransactionsCount() {
        return this.database.query('SELECT COUNT(*) AS count FROM `transaction` WHERE is_parent = 1').then(([row]) => amountOf(row.count));
    }

    // the transactions dated within the last
    // TRANSACTION_OUTPUT_REFRESH_OLDER_THAN minutes, each its id and date, in
    // SQLite's row order (row_cursor); by transaction_node_range
    // (transaction_date first)
    getTransactionsNotHibernated() {
        return this.database.query('SELECT transaction_id, transaction_date FROM `transaction` WHERE transaction_date > UNIX_TIMESTAMP() - ? * 60 ORDER BY row_cursor',
            [Number(config.TRANSACTION_OUTPUT_REFRESH_OLDER_THAN)]);
    }

    // the transaction at an offset, in SQLite's row order (row_cursor); by
    // row_cursor's own index
    getTransactionByOffset(offset) {
        return this.database.query(`SELECT ${TRANSACTION_LIST} FROM \`transaction\` ORDER BY row_cursor LIMIT 1 OFFSET ?`, [Number(offset)]).then(([row]) => row);
    }

    // how many transactions are stable, counted by
    // transaction_unstable_by_date
    getStableTransactionsCount() {
        return this.database.query('SELECT COUNT(*) AS count FROM `transaction` WHERE is_stable = 1').then(([row]) => amountOf(row.count));
    }

    // how many transactions are not yet stable, counted by
    // transaction_unstable_by_date
    getPendingTransactionsCount() {
        return this.database.query('SELECT COUNT(*) AS count FROM `transaction` WHERE is_stable = 0').then(([row]) => amountOf(row.count));
    }

    // how many inputs, counted
    getInputsCount() {
        return this.database.query('SELECT COUNT(*) AS count FROM transaction_input').then(([row]) => amountOf(row.count));
    }

    // how many outputs, counted
    getOutputsCount() {
        return this.database.query('SELECT COUNT(*) AS count FROM transaction_output').then(([row]) => amountOf(row.count));
    }

    // an output, by its key
    getOutput(outputTransactionID, outputPosition) {
        return this.database.query(
            `SELECT ${OUTPUT_COLUMNS.join(', ')} FROM transaction_output WHERE transaction_id = ? AND output_position = ?`,
            [outputTransactionID, outputPosition]
        ).then(([row]) => row);
    }

    // the date of the first child (in key order, as SQLite reads them) of a
    // transaction without an unbound signer; the children by
    // transaction_parent's key, each by its key
    getTransactionParentDate(transactionID) {
        return this.database.query(
            'SELECT `transaction`.transaction_date FROM transaction_parent ' +
            'INNER JOIN `transaction` ON transaction_parent.transaction_id_child = `transaction`.transaction_id ' +
            'WHERE transaction_parent.transaction_id_parent = ? ' +
            'AND NOT EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = `transaction`.transaction_id AND s.status = ?) ' +
            'ORDER BY transaction_parent.transaction_id_child LIMIT 1',
            [transactionID, UNBOUND_SIGNER_STATUS]
        ).then(([row]) => row ? row.transaction_date : null);
    }

    // a transaction, in a shard when one is given, its date as a Date; by
    // its key
    getTransaction(transactionID, shardID) {
        const filter = whereOf({transaction_id: transactionID, shard_id: shardID});
        return this.database.query(`SELECT ${TRANSACTION_LIST} FROM \`transaction\`${filter.sql}`, filter.parameters)
                   .then(([row]) => {
                       if (row) {
                           row.transaction_date = new Date(row.transaction_date * 1000);
                       }
                       return row;
                   });
    }

    // a transaction by a where (whereOf), one row for each of its
    // signatures, inputs, outputs, output attributes and parent links, the
    // date as a Date; every table by the transaction's key
    getTransactionExtended(where) {
        const filter = whereOf(where);
        return this.database.query(
            `SELECT ${columnsOf('`transaction`', TRANSACTION_COLUMNS)}, ` +
            'TS.address_base, TS.signature, TS.status AS signature_status, TS.create_date AS signature_create_date, ' +
            'TIN.input_position, TIN.output_transaction_id AS input_output_transaction_id, TIN.output_shard_id AS input_output_shard_id, TIN.output_position AS input_output_position, TIN.output_transaction_date AS input_output_transaction_date, TIN.double_spend_date AS input_double_spend_date, TIN.is_double_spend AS input_is_double_spend, TIN.address AS input_address, TIN.address_key_identifier AS input_address_key_identifier, TIN.status AS input_status, TIN.create_date AS input_create_date, ' +
            'TOUT.output_position, TOUT.address AS output_address, TOUT.address_key_identifier AS output_address_key_identifier, TOUT.amount, TOUT.stable_date AS output_stable_date, TOUT.is_stable AS output_is_stable, TOUT.spent_date, TOUT.is_spent, TOUT.double_spend_date AS output_double_spend_date, TOUT.is_double_spend AS output_is_double_spend, TOUT.status AS output_status, TOUT.create_date AS output_create_date, ' +
            'TOUTA.attribute_type_id AS output_attribute_type_id, TOUTA.value AS output_attribute_value, TOUTA.status AS output_attribute_status, TOUTA.create_date AS output_attribute_create_date, ' +
            'TPP.transaction_id_parent, TPP.transaction_id_child, TPP.shard_id AS shard_id_child, TPP.status AS transaction_parent_status, TPP.create_date AS transaction_parent_create_date ' +
            'FROM `transaction` INNER JOIN transaction_signature AS TS ON `transaction`.transaction_id = TS.transaction_id ' +
            'INNER JOIN transaction_input AS TIN ON `transaction`.transaction_id = TIN.transaction_id ' +
            'INNER JOIN transaction_output AS TOUT ON `transaction`.transaction_id = TOUT.transaction_id ' +
            'LEFT JOIN transaction_output_attribute AS TOUTA ON `transaction`.transaction_id = TOUTA.transaction_id ' +
            'LEFT JOIN transaction_parent AS TPP ON `transaction`.transaction_id = TPP.transaction_id_child' + filter.sql,
            filter.parameters
        ).then(rows => {
            rows.forEach(row => row.transaction_date = new Date(row.transaction_date * 1000));
            return rows;
        });
    }

    // transactions by a where (whereOf) in a shard when one is given, in an
    // order, to a limit from an offset, the date as a Date; read by the index
    // of the filter or order given (the key, transaction_date,
    // transaction_create_date)
    listTransactions(where, orderBy, limit, shardID, offset) {
        const filter     = whereOf(where, shardID);
        const parameters = [...filter.parameters];
        let sql          = `SELECT ${TRANSACTION_LIST} FROM \`transaction\`` + filter.sql + (orderBy ? ` ORDER BY ${orderBy}` : '');
        if (limit) {
            sql += ' LIMIT ?';
            parameters.push(Number(limit));
        }
        if (offset) {
            sql += ' OFFSET ?';
            parameters.push(Number(offset));
        }
        return this.database.query(sql, parameters).then(rows => {
            rows.forEach(row => row.transaction_date = new Date(row.transaction_date * 1000));
            return rows;
        });
    }

    // the transactions a wallet spent in or was paid by, matching a where
    // (whereOf; the wallet is added to it, as on SQLite), each side in an
    // order to a limit, then the two together in the order to the limit from
    // an offset, the date as a Date; each side by the wallet's index
    // (transaction_input_wallet, transaction_output_wallet_balance), each
    // transaction by its key
    listTransactionsWithKeyIdentifier(keyIdentifier, where, orderBy, limit, shardID, offset) {
        if (!keyIdentifier) {
            return Promise.resolve([]);
        }
        where['address_key_identifier'] = keyIdentifier;
        const filter = whereOf(where);
        const order  = orderBy ? ` ORDER BY ${orderBy}` : '';
        const side   = table => `SELECT /*+ JOIN_PREFIX(${table}) */ DISTINCT ${columnsOf('`transaction`', TRANSACTION_COLUMNS)} FROM ${table} LEFT JOIN \`transaction\` USING (transaction_id)` +
                                filter.sql + order + (limit ? ' LIMIT ?' : '');
        const page   = limit ? [...filter.parameters, Number(limit)] : filter.parameters;
        const parameters = [...page, ...page];
        let sql      = `SELECT * FROM (${side('transaction_input')}) AS spent UNION SELECT * FROM (${side('transaction_output')}) AS paid` + order;
        if (limit) {
            sql += ' LIMIT ?';
            parameters.push(Number(limit));
        }
        if (offset) {
            sql += ' OFFSET ?';
            parameters.push(Number(offset));
        }
        return this.database.query(sql, parameters).then(rows => {
            rows.forEach(row => row.transaction_date = new Date(row.transaction_date * 1000));
            return rows;
        });
    }

    // output attributes by a where (whereOf), the columns SQLite's * gives;
    // by transaction_output_attribute's key
    listTransactionOutputAttributes(where) {
        const filter = whereOf(where);
        return this.database.query(
            `SELECT transaction_id, attribute_type_id, shard_id, value, status, create_date FROM transaction_output_attribute${filter.sql}`,
            filter.parameters
        );
    }

    // whether a transaction is held, kept in the cache as on SQLite; by its key
    hasTransaction(transactionID) {
        return cache.getCachedIfPresent(this._getCacheStoreName(), 'transaction_exists_' + transactionID,
            () => this.database.query('SELECT 1 FROM `transaction` WHERE transaction_id = ? LIMIT 1', [transactionID]).then(rows => rows.length > 0));
    }

    // where the spend queue ends: a wallet's latest output (by create_date,
    // then row_cursor) with the newest output's cursor, by
    // transaction_output_wallet_date and row_cursor's own index; or the
    // newest input's or output's cursor, by row_cursor's own index. The
    // cursor is row_cursor, the row order SQLite keeps
    async getSpendQueueEnd(source, walletKey) {
        if (source === 'wallet') {
            if (!walletKey) {
                return undefined;
            }
            const [last] = await this.database.query(
                'SELECT row_cursor AS `cursor`, create_date AS cursor_date, (SELECT MAX(row_cursor) FROM transaction_output) AS max_cursor ' +
                'FROM transaction_output FORCE INDEX (transaction_output_wallet_date) WHERE address_key_identifier = ? ' +
                'ORDER BY create_date DESC, row_cursor DESC LIMIT 1',
                [walletKey]
            );
            return last;
        }
        const table  = source === 'inputs' ? 'transaction_input' : 'transaction_output';
        const [last] = await this.database.query(`SELECT row_cursor AS \`cursor\` FROM ${table} ORDER BY row_cursor DESC LIMIT 1`);
        return last;
    }

    // a page of outputs (index: a FORCE INDEX or nothing; where and orderBy
    // written for MySQL over o, row_cursor for the row order), each with
    // its cursor, create_date and whether it may be spent (unspent, not
    // double spent, its transaction valid, and stable when walletOnly), in
    // cursor order (create_date first when walletOnly); each transaction by
    // its key
    _readOutputSpendQueuePage(index, where, orderBy, parameters, limit, walletOnly = false) {
        return this.database.query(
            'WITH page AS (' +
            'SELECT o.row_cursor AS `cursor`, o.create_date AS cursor_date, o.transaction_id, o.shard_id, o.output_position, o.address_key_identifier, ' +
            'o.is_spent, o.is_double_spend, o.is_stable ' +
            `FROM transaction_output AS o ${index || ''} WHERE ${where} ORDER BY ${orderBy} LIMIT ?) ` +
            'SELECT page.`cursor`, page.cursor_date, page.transaction_id, page.shard_id, page.output_position, page.address_key_identifier, ' +
            `(page.is_spent = 0 AND page.is_double_spend = 0 AND t.status <> 3${walletOnly ? ' AND page.is_stable = 1' : ''}) AS eligible ` +
            'FROM page LEFT JOIN `transaction` AS t ON t.transaction_id = page.transaction_id ' +
            `ORDER BY ${walletOnly ? 'page.cursor_date, ' : ''}page.\`cursor\``,
            [...parameters, Number(limit)]
        );
    }

    // a page of a wallet's outputs after a cursor up to the queue's end
    // (getSpendQueueEnd), by create_date then row_cursor: first the rest of
    // the cursor's own second, then the later seconds; by
    // transaction_output_wallet_date
    async getWalletSpendQueuePage(walletKey, after, end, limit) {
        if (!walletKey) {
            return [];
        }
        const index     = 'FORCE INDEX (transaction_output_wallet_date)';
        const keyFilter = 'o.address_key_identifier = ?';
        let rows        = [];
        if (after) {
            // within the cursor's second first, so its earlier rows are not
            // read again when many outputs were made in the same second
            rows = await this._readOutputSpendQueuePage(index,
                `${keyFilter} AND o.create_date = ? AND o.row_cursor > ? AND o.row_cursor <= ?`,
                'o.row_cursor', [walletKey, after.cursor_date, after.cursor,
                    after.cursor_date === end.cursor_date ? end.cursor : end.max_cursor], limit, true);
            if (rows.length === limit || after.cursor_date === end.cursor_date) {
                return rows;
            }
        }
        const lowerBound = after ? ' AND o.create_date > ?' : '';
        const later      = await this._readOutputSpendQueuePage(index,
            `${keyFilter}${lowerBound} AND o.create_date <= ? AND o.row_cursor <= ? AND (o.create_date < ? OR o.row_cursor <= ?)`,
            'o.create_date, o.row_cursor', [walletKey, ...(after ? [after.cursor_date] : []),
                end.cursor_date, end.max_cursor, end.cursor_date, end.cursor], limit - rows.length, true);
        return rows.concat(later);
    }

    // a page of the spend queue after a cursor up to its end: outputs by
    // _readOutputSpendQueuePage; inputs with the source transaction they
    // name when it is not held; in row_cursor order, by row_cursor's own
    // index, each transaction by its key
    getSpendQueuePage(source, after, end, limit) {
        const range      = after ? 'o.row_cursor > ? AND o.row_cursor <= ?' : 'o.row_cursor <= ?';
        const parameters = after ? [after.cursor, end.cursor] : [end.cursor];
        if (source !== 'inputs') {
            return this._readOutputSpendQueuePage('', range, 'o.row_cursor', parameters, limit);
        }
        return this.database.query(
            'SELECT o.row_cursor AS `cursor`, ' +
            'CASE WHEN NOT EXISTS (SELECT 1 FROM `transaction` AS t WHERE t.transaction_id = o.output_transaction_id) THEN o.output_transaction_id END AS missing_transaction_id ' +
            `FROM transaction_input AS o WHERE ${range} ORDER BY o.row_cursor LIMIT ?`,
            [...parameters, Number(limit)]
        );
    }

    // the transactions spending a transaction's outputs, each as its
    // transaction object (getTransactionObject) with the output it spends,
    // read one after another as on SQLite; the inputs by
    // transaction_input_spent_output, in its order
    async getTransactionObjectBySpentOutputTransaction(transactionID) {
        const inputs = await this.database.query(
            'SELECT transaction_id, output_position, output_shard_id FROM transaction_input WHERE output_transaction_id = ? ORDER BY output_position, row_cursor',
            [transactionID]
        );
        const transactions = [];
        for (const input of inputs) {
            transactions.push({
                transaction      : await this.getTransactionObject(input.transaction_id),
                transaction_input: {
                    output_transaction_id: transactionID,
                    output_shard_id      : input.output_shard_id,
                    output_position      : input.output_position
                }
            });
        }
        return transactions;
    }

    _readPruneBatch(before, limit, after) {
        return this.database.query(`SELECT transaction_id, shard_id, transaction_date, row_cursor
                                    FROM \`transaction\` FORCE INDEX (transaction_date_cursor) WHERE transaction_date < ?
                                    ${after ? 'AND (transaction_date > ? OR (transaction_date = ? AND row_cursor > ?))' : ''}
                                    ORDER BY transaction_date, row_cursor LIMIT ?`,
            after ? [before, after.transaction_date, after.transaction_date, after.row_cursor, limit] : [before, limit]);
    }

    // the wallet reads' statements (listWalletTransactionPage,
    // listUnspentOutputPage, listOutputPaid, listAttributeWindow,
    // listNodeTransactionCount, getWalletSummary and their counts), which
    // core/wallet/wallet-page.js and ledger-read.js build for MySQL on
    // MySQL, sent by query
    _allRows(sql, parameters) {
        return this.database.query(sql, parameters);
    }

    // index transaction_output_unspent_by_wallet
    getAllWalletBalance(stable) {
        return this._allBalance('address_key_identifier', stable);
    }

    // index transaction_output_unspent_by_address
    getAllAddressBalance(stable) {
        return this._allBalance('address', stable);
    }

    // the ledger audit's schemas: this database, and shard zero by its name
    _ledgerAuditSchemas(withShardZero) {
        return {own: '', zero: withShardZero && this.database.shardZero ? `${this.database.shardZero}.` : null};
    }

    // cloud sync: the hibernated transactions' ids after the cursor, in id
    // order: index transaction_status (status, then the primary key), named
    // because the optimizer otherwise takes transaction_status_date and sorts
    // every hibernated transaction for each page
    async listHibernatedTransactionID(cursor, limit) {
        const rows = await this.database.query(
            'SELECT transaction_id FROM `transaction` FORCE INDEX (transaction_status) WHERE `status` = 2 AND transaction_id > ? ORDER BY transaction_id LIMIT ?',
            [cursor || '', Number(limit)]
        );
        return rows.map(row => row.transaction_id);
    }
};
