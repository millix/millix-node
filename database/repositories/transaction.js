import mutex from '../../core/mutex';
import _ from 'lodash';
import ntp from '../../core/ntp';
import eventBus from '../../core/event-bus';
import backlogMetrics from '../../core/backlog-metrics';
import config from '../../core/config/config';
import genesisConfig from '../../core/genesis/genesis-config';
import async from 'async';
import database, {Database} from '../database';
import moment from 'moment';
import console from '../../core/console';
import cache from '../../core/cache';
import wallet from '../../core/wallet/wallet';
import walletUtils, {UNBOUND_SIGNER_STATUS} from '../../core/wallet/wallet-utils';
import {settleDelay} from '../../core/wallet/spend-rules';
import runTransaction from '../pool/run-transaction.cjs';
import competingInputs from './sqlite-competing-inputs.cjs';
import ledgerAuditSQL from './ledger-audit-sql.cjs';
import validationQuery from './validation-query.cjs';
import {orderSQL, unspentOutputQuery, walletTransactionQuery} from '../../core/wallet/wallet-page';
import {
    attributeWindowQuery,
    marks,
    nodeTransactionCountQuery,
    orderSQL as ledgerOrderSQL,
    outputPaidQuery,
    paymentReceivedQuery,
    sentRawQuery,
    WALLET_SUMMARY
} from '../../core/wallet/ledger-read';

function hasUnboundSignerSQL(transactionIDColumn) {
    return `EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = ${transactionIDColumn} AND s.status = ${UNBOUND_SIGNER_STATUS})`;
}

function hasOutputAttributes(version) {
    return !['0a0', '0b0', '0a10', '0b10', 'la0l', 'lb0l', 'la1l', 'lb1l'].includes(version);
}

// SQLite returns JSON text, mysql2 decodes JSON arrays and MySQL's aggregate
// returns NULL for an empty relation.
function unpackRows(rows) {
    if (rows === null) {
        return [];
    }
    return Array.isArray(rows) ? rows : JSON.parse(rows);
}

export default class Transaction {
    constructor(database) {
        this.database                = database;
        this.normalizationRepository = null;
        this._missingSignatureRecoveries = new Map();
    }

    setNormalizationRepository(repository) {
        this.normalizationRepository = repository;
    }

    setAddressRepository(repository) {
        this.addressRepository = repository;
    }

    isExpired(transactionDate) {
        // verify if expire time is greater than
        // transaction data
        let expireDate = ntp.now().getTime() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60 * 1000;
        return Math.round(expireDate / 1000) >= transactionDate;
    }

    getTransactionsNotHibernated() {
        return new Promise((resolve) => {
            this.database.all(`select transaction_id, transaction_date
                               from 'transaction'
                               where transaction_date
                                         >
                                     strftime('%s'
                                         , 'now'
                                         ,
                                              '${-config.TRANSACTION_OUTPUT_REFRESH_OLDER_THAN}
                                               minutes')`,
                (err, data) => {
                    return resolve(data || []);
                });
        });
    }

    getTransactionInputChain(transaction) {
        return new Promise(resolve => {
            const dfs = (inputList, inputChain, processedInputTransactionSet = new Set()) => {
                inputList.forEach(i => processedInputTransactionSet.add(i.transaction_id));
                const pendingInputsSet = {};
                async.eachSeries(inputList, (input, callback) => {
                    const {
                              transaction_id: inputTransactionID,
                              shard_id      : inputShardID
                          } = input;
                    database.firstShardZeroORShardRepository('transaction', inputShardID, transactionRepository => {
                        return transactionRepository.getTransaction(inputTransactionID)
                                                    .then(transaction => transaction ? [
                                                        transaction,
                                                        transactionRepository
                                                    ] : Promise.reject());
                    }).then(result => result || []).then(([transactionInput, transactionRepository]) => {
                        if (transactionInput) {
                            if (transactionInput.is_stable) {
                                return transactionInput;
                            }
                            else {
                                return transactionRepository.getTransactionInputs(transactionInput.transaction_id)
                                                            .then(inputs => {
                                                                transactionInput.transaction_input_list = inputs;
                                                                return transactionInput;
                                                            });
                            }
                        }
                        else {
                            return null;
                        }
                    }).then(transactionInput => {

                        if (!transactionInput) {
                            return callback(true);
                        }

                        inputChain.push({
                            transaction_id  : transactionInput.transaction_id,
                            transaction_date: transactionInput.transaction_date
                        });

                        if (transactionInput.transaction_input_list) {
                            for (const input of transactionInput.transaction_input_list) {
                                if (!processedInputTransactionSet.has(input.output_transaction_id)) {
                                    pendingInputsSet[input.output_transaction_id] = {
                                        transaction_id: input.output_transaction_id,
                                        shard_id      : input.output_shard_id
                                    };
                                }
                            }
                        }
                        callback();
                    });
                }, (cannotValidateTransaction) => {
                    if (cannotValidateTransaction) {
                        return resolve([]);
                    }
                    const pendingTransactionIDList = _.keys(pendingInputsSet);
                    if (pendingTransactionIDList.length > 0) {
                        dfs(_.map(pendingTransactionIDList, p => pendingInputsSet[p]), inputChain, processedInputTransactionSet);
                    }
                    else {
                        inputChain = _.map(_.sortBy(inputChain, i => i.transaction_date), i => i.transaction_id);
                        resolve(inputChain);
                    }
                });
            };


            dfs(_.uniq(_.map(transaction.transaction_input_list, i => ({
                transaction_id: i.output_transaction_id,
                shard_id      : i.output_shard_id
            }))), [
                {
                    transaction_id  : transaction.transaction_id,
                    transaction_date: transaction.transaction_date
                }
            ]);
        });
    }

    getSuggestedNetworkFee(percent) {
        if (percent <= 0) {
            return Promise.resolve(0);
        }

        return new Promise((resolve) => {
            this.database.get('SELECT min(amount) as v_min, max(amount) as v_max FROM transaction_output WHERE output_position=-1',
                (err, row) => {
                    resolve((row.v_max - row.v_min) * percent + row.v_min);
                });
        });
    }

    getWalletBalance(keyIdentifier, stable) {
        return new Promise((resolve) => {
            this.database.get('SELECT COALESCE(SUM(AMOUNT), 0) as amount FROM transaction_output ' +
                              'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
                              'WHERE transaction_output.address_key_identifier=? AND transaction_output.is_stable = ' + (stable ? 1 : 0) +
                              ' AND is_spent = 0 AND is_double_spend = 0 AND `transaction`.status != 3 AND transaction_output.status != 3 AND transaction_output.address not like "%' + config.ADDRESS_VERSION_NFT + '%" AND transaction_output.address not like "%' + config.ADDRESS_VERSION_BRIDGE + '%"', [keyIdentifier],
                (err, row) => {
                    resolve(row ? row.amount || 0 : 0);
                });
        });
    }

    getAddressBalance(address, stable) {
        return new Promise((resolve) => {
            this.database.get('SELECT COALESCE(SUM(AMOUNT), 0) as amount FROM transaction_output INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
                              'WHERE address=? AND transaction_output.is_stable = ' + (stable ? 1 : 0) + ' AND is_spent = 0 AND is_double_spend = 0 AND `transaction`.status != 3 AND transaction_output.address not like "%' + config.ADDRESS_VERSION_NFT + '%" AND transaction_output.address not like "%' + config.ADDRESS_VERSION_BRIDGE + '%"', [address],
                (err, row) => {
                    resolve(row ? row.amount || 0 : 0);
                });
        });
    }

    getAllWalletBalance(stable) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT address_key_identifier,
                       SUM(${stable ? 'balance_stable' : 'balance_pending'}) as ${stable ? 'balance_stable' : 'balance_pending'}
                FROM (SELECT address_key_identifier,
                             COALESCE(SUM(AMOUNT), 0) as ${stable ? 'balance_stable' : 'balance_pending'}
                      FROM transaction_output
                      WHERE is_stable = ${stable ? 1 : 0}
                        AND is_double_spend = 0
                        AND is_spent = 0
                        AND status != 3
                      GROUP BY address_key_identifier
                      UNION ALL
                      SELECT address_key_identifier, COALESCE (SUM (AMOUNT), 0) as ${stable ? 'balance_stable' : 'balance_pending'}
                      FROM shard_zero.transaction_output
                      WHERE is_stable = ${stable ? 1 : 0}
                        AND is_double_spend = 0
                        AND is_spent = 0
                        AND status != 3
                      GROUP BY address_key_identifier) AS T
                GROUP BY address_key_identifier
                ORDER BY address_key_identifier
            `;
            this.database.all(sql, (err, data) => {
                if (err) {
                    return reject(err);
                }
                return resolve(data);
            });
        });
    }

    getAllAddressBalance(stable) {
        return new Promise((resolve, reject) => {
            const sql = `
                SELECT address,
                       SUM(${stable ? 'balance_stable' : 'balance_pending'}) as ${stable ? 'balance_stable' : 'balance_pending'}
                FROM (SELECT address,
                             COALESCE(SUM(AMOUNT), 0) as ${stable ? 'balance_stable' : 'balance_pending'}
                      FROM transaction_output
                      WHERE is_stable = ${stable ? 1 : 0}
                        AND is_double_spend = 0
                        AND is_spent = 0
                        AND status != 3
                      GROUP BY address
                      UNION ALL
                      SELECT address, COALESCE (SUM (AMOUNT), 0) as ${stable ? 'balance_stable' : 'balance_pending'}
                      FROM shard_zero.transaction_output
                      WHERE is_stable = ${stable ? 1 : 0}
                        AND is_double_spend = 0
                        AND is_spent = 0
                        AND status != 3
                      GROUP BY address) AS T
                GROUP BY address
                ORDER BY address
            `;
            this.database.all(sql, (err, data) => {
                if (err) {
                    return reject(err);
                }
                return resolve(data);
            });
        });
    }

    getWalletUnstableTransactions(addressKeyIdentifier, excludeTransactionIDList) {
        return new Promise((resolve, reject) => {
            this.database.all(`SELECT DISTINCT t.*
                               FROM \`transaction\` t
                               INNER JOIN transaction_output o ON o.transaction_id = t.transaction_id
                               WHERE o.address_key_identifier = ? AND o.is_stable = 0
                                 AND t.transaction_id NOT IN (SELECT value FROM json_each(?))
                               ORDER BY t.create_date ASC, t.transaction_date ASC, t.transaction_id ASC
                               LIMIT 1`, [addressKeyIdentifier, JSON.stringify(excludeTransactionIDList || [])], (err, rows) => {
                if (err) {
                    return reject(err);
                }
                resolve(rows);
            });
        });
    }

    /**
     * the payments marked invalid that spend from or pay to a key. Read from the key's own inputs and
     * outputs (idx_transaction_input_address_key_identifier,
     * idx_transaction_output_address_key_identifier_is_stable_is_spent_status), then each payment by its id:
     * never a walk over every payment marked invalid in the ledger.
     */
    listInvalidTransactionsOf(addressKeyIdentifier) {
        return new Promise((resolve, reject) => {
            this.database.all(`WITH mine(id) AS (SELECT i.transaction_id FROM transaction_input i
                                                 WHERE i.address_key_identifier = ? AND i.status = 3
                                                 UNION
                                                 SELECT o.transaction_id FROM transaction_output o
                                                 WHERE o.address_key_identifier = ? AND o.is_stable = 1 AND o.status = 3)
                               SELECT t.transaction_id, t.transaction_date
                               FROM mine CROSS JOIN \`transaction\` t ON t.transaction_id = mine.id
                               WHERE t.status = 3`, [addressKeyIdentifier, addressKeyIdentifier], (err, rows) => {
                if (err) {
                    return reject(err);
                }
                rows.forEach(row => row.transaction_date = new Date(row.transaction_date * 1000));
                resolve(rows);
            });
        });
    }

    countAllUnstableTransactions() {
        return new Promise((resolve, reject) => {
            this.database.get(`select ((select count(*)
                                        from 'transaction'
                                        where is_stable = 0) +
                                       (select count(*)
                                        from shard_zero.'transaction'
                                        where is_stable = 0)) as count;`, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data.count || 0);
            });
        });
    }

    countAllTransactions() {
        return new Promise((resolve, reject) => {
            this.database.get(`select ((select count(*)
                                        from 'transaction') +
                                      (select count(*)
                                       from shard_zero.'transaction')) as count;`, (err, data) => {
                if (err) {
                    return reject(err);
                }
                resolve(data.count || 0);
            });
        });
    }

    // how many payments to a key are pending (countWalletUnstableTransactions counts their outputs)
    countWalletUnstablePayments(addressKeyIdentifier) {
        return new Promise((resolve, reject) => {
            this.database.get(`SELECT COUNT(DISTINCT transaction_id) AS transaction_count
                               FROM transaction_output
                               WHERE address_key_identifier = ? AND is_stable = 0`, [addressKeyIdentifier], (err, row) => {
                if (err) {
                    return reject(err);
                }
                resolve(row?.transaction_count || 0);
            });
        });
    }

    countWalletUnstableTransactions(addressKeyIdentifier) {
        return new Promise((resolve, reject) => {
            this.database.get(`SELECT COUNT(*) AS transaction_count
                               FROM transaction_output
                               WHERE address_key_identifier = ?1
                                 AND is_stable = 0`,
                [
                    addressKeyIdentifier
                ],
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    return resolve(row.transaction_count || 0);
                });
        });
    }

    getTransactionByOutputAddress(address, fromTimestamp) {
        return new Promise((resolve, reject) => {
            let dateTime = Math.floor(fromTimestamp.getTime() / 1000);
            this.database.all(
                'SELECT DISTINCT `transaction`.* FROM `transaction` \
                INNER JOIN transaction_output on `transaction`.transaction_id = transaction_output.transaction_id \
                WHERE address=?' + (fromTimestamp ? ' AND `transaction`.transaction_date > ?' : '') + ' ORDER BY transaction_output.create_date LIMIT 100',
                [
                    address,
                    dateTime
                ],
                (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(rows);
                }
            );
        });
    }

    async getTransactionToSyncWallet(addressKeyIdentifier) {
        const ids = new Set();
        // Page the physical wallet rows, including pages that yield no IDs.
        // Query shard zero first so pruning from zero into main cannot hide
        // both copies. Each side still checks its own spends and change.
        for (const schema of ['shard_zero', 'main']) {
            const [end] = await this._allRows(`SELECT
                (SELECT MAX(rowid) FROM ${schema}.transaction_output) AS output_end,
                (SELECT MAX(rowid) FROM ${schema}.transaction_input) AS input_end`, [], {background: true});
            if (end.output_end !== null) {
                await this._readWalletSyncPages(schema, addressKeyIdentifier, end.output_end, true, ids);
            }
            if (end.input_end !== null) {
                await this._readWalletSyncPages(schema, addressKeyIdentifier, end.input_end, false, ids);
            }
        }
        return [...ids].sort().map(transaction_id => ({transaction_id}));
    }

    async _readWalletSyncPages(schema, key, end, outputs, ids) {
        // Each candidate requires another index probe. Small physical pages
        // let validation reads take a turn even on a cold ledger.
        const pageSize = 64;
        const source = outputs ?
            `SELECT rowid AS r, create_date AS ts, transaction_id, output_position
             FROM ${schema}.transaction_output INDEXED BY idx_transaction_output_address_key_identifier_create_date` :
            `SELECT rowid AS r, transaction_id
             FROM ${schema}.transaction_input INDEXED BY idx_transaction_input_address_key_identifier`;
        const select = `${source} WHERE address_key_identifier = ?1 AND rowid <= ?2`;
        const matching = outputs ?
            `SELECT 1 FROM ${schema}.transaction_input i
             WHERE i.output_transaction_id = wallet_sync.transaction_id AND i.output_position = wallet_sync.output_position` :
            `SELECT 1 FROM ${schema}.transaction_output o
             WHERE o.transaction_id = wallet_sync.transaction_id AND o.address_key_identifier = ?1`;

        let after;
        while (true) {
            // Two seeks resume inside a large timestamp tie without scanning
            // earlier rows again. A spender match stops at its first row.
            const page = !after ? select :
                         outputs ? `${select} AND create_date = ?3 AND rowid > ?4
                                    UNION ALL ${select} AND create_date > ?3` :
                         `${select} AND rowid > ?3`;
            const parameters = [key, end];
            if (after) {
                if (outputs) {
                    parameters.push(after.ts);
                }
                parameters.push(after.cursor);
            }
            const rows = await this._allRows(`
                SELECT MAX(wallet_sync.r) AS cursor, ${outputs ? 'ts, ' : ''}COUNT(*) AS size,
                       JSON_GROUP_ARRAY(transaction_id) FILTER (WHERE NOT EXISTS (${matching})) AS ids
                FROM (${page} ORDER BY ${outputs ? 'ts, ' : ''}r LIMIT ?) AS wallet_sync
                ${outputs ? 'GROUP BY ts ORDER BY ts' : ''}`, [...parameters, pageSize], {background: true});
            for (const row of rows) {
                for (const id of JSON.parse(row.ids)) {
                    ids.add(id);
                }
            }
            if (_.sumBy(rows, 'size') < pageSize) {
                return;
            }
            after = rows[rows.length - 1];
            await new Promise(resolve => setImmediate(resolve));
        }
    }

    getTransactionByAddressKeyIdentifier(addressKeyIdentifier, returnValidTransactions = false) {
        return new Promise((resolve, reject) => {
            this.database.all(`WITH transaction_wallet
                                        AS (SELECT transaction_input.transaction_id,
                                                   transaction_input.shard_id
                                            FROM transaction_input
                                            WHERE transaction_input.address_key_identifier = ?
                                              AND transaction_input.status != 3
                               UNION
                SELECT transaction_output.transaction_id,
                       transaction_output.shard_id
                FROM transaction_output
                WHERE transaction_output.address_key_identifier = ?
                  AND transaction_output.status != 3 ${returnValidTransactions ? 'AND transaction_output.is_stable = 1 AND transaction_output.is_double_spend = 0' : ''}
                    )
                SELECT DISTINCT transaction_id, shard_id
                FROM transaction_wallet`,
                [
                    addressKeyIdentifier,
                    addressKeyIdentifier
                ],
                (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(rows);
                }
            );
        });
    }

    getProxyCandidates(n, excludeNodeID) {
        return new Promise((resolve, reject) => {
            this.database.all(
                'SELECT DISTINCT node_id_origin, address_key_identifier, value FROM `transaction` AS t \
                 INNER JOIN transaction_input AS ti ON t.transaction_id = ti.transaction_id \
                 INNER JOIN address_attribute AS a ON a.address_base = ti.address_key_identifier \
                 WHERE a.address_attribute_type_id = "9MgxVxyXsM2EozHVUZgw" AND a.status != 3 AND node_id_origin != ? ORDER BY transaction_date LIMIT ' + n,
                [excludeNodeID],
                (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(rows);
                }
            );
        });
    }

    getPeersAsProxyCandidate(nodeIDList) {
        if (nodeIDList.length === 0) {
            return Promise.resolve([]);
        }
        return new Promise((resolve, reject) => {
            this.database.all(
                'SELECT * FROM (SELECT node_id, value AS node_address_default FROM node_attribute WHERE node_id IN (' + nodeIDList.map(() => '?').join(',') + ') AND attribute_type_id=?) AS ad \
                 INNER JOIN (SELECT node_id, value AS transaction_fee FROM node_attribute WHERE node_id IN (' + nodeIDList.map(() => '?').join(',') + ') AND attribute_type_id=?) AS f \
                 ON f.node_id = ad.node_id ORDER BY RANDOM()',
                nodeIDList
                    .concat(this.normalizationRepository.get('address_default'))
                    .concat(nodeIDList)
                    .concat(this.normalizationRepository.get('transaction_fee')),
                (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    rows.forEach(row => {
                        try {
                            row.transaction_fee = JSON.parse(row.transaction_fee).transaction_fee_proxy;
                        }
                        catch (e) {

                        }
                    });
                    resolve(rows);
                }
            );
        });
    }

    getTransactionsByAddressKeyIdentifier(keyIdentifier, limit = 1000) {
        return new Promise((resolve, reject) => {
            this.database.all(
                'WITH transaction_wallet AS ( \
                SELECT * FROM ( SELECT transaction_input.transaction_id, transaction_input.is_double_spend, 1 as withdrawal, `transaction`.transaction_date FROM transaction_input \
                INNER JOIN `transaction` USING(transaction_id) WHERE transaction_input.address_key_identifier = ?1 AND transaction_input.status != 3 ORDER BY transaction_input.rowid DESC LIMIT ?2 ) \
                UNION SELECT * FROM ( SELECT transaction_output.transaction_id, transaction_output.is_double_spend, 0 as withdrawal, `transaction`.transaction_date FROM transaction_output \
                INNER JOIN `transaction` USING(transaction_id) WHERE transaction_output.address_key_identifier = ?1 AND transaction_output.status != 3 ORDER BY transaction_output.rowid DESC LIMIT ?2 ) \
                LIMIT ?2 \
                ), \
                transaction_amount AS ( \
                SELECT transaction_id, COALESCE(SUM(amount), 0) as amount FROM transaction_output \
                WHERE transaction_id IN (SELECT transaction_id FROM transaction_wallet) \
                GROUP BY transaction_id \
                ) \
                SELECT t.transaction_id, t.transaction_date, a.amount, COALESCE(SUM(w.withdrawal), 0) as withdrawal, t.stable_date, t.parent_date, COALESCE(SUM(w.is_double_spend), 0) as is_double_spend FROM `transaction` t \
                JOIN transaction_wallet w ON w.transaction_id = t.transaction_id \
                JOIN transaction_amount a ON a.transaction_id = t.transaction_id \
                GROUP BY t.transaction_id \
                ORDER BY t.transaction_date DESC',
                [
                    keyIdentifier,
                    limit
                ],
                (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(_.uniqBy(rows, row => row.transaction_id + row.output_position));
                }
            );
        });
    }


    getReceivedTransactionOutputCountByAddressKeyIdentifier(keyIdentifier) {
        return new Promise((resolve, reject) => {
            this.database.get(
                `SELECT count(*) as transaction_count
                 FROM transaction_output o
                 WHERE o.address_key_identifier = ?`,
                [
                    keyIdentifier
                ],
                (err, row) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(row.transaction_count);
                }
            );
        });
    }

    getTransactionCountByAddressKeyIdentifier(keyIdentifier) {
        return new Promise((resolve, reject) => {
            this.database.get(
                'WITH transaction_wallet AS ( \
                SELECT transaction_input.transaction_id FROM transaction_input \
                WHERE transaction_input.address_key_identifier = ? \
                UNION SELECT transaction_output.transaction_id FROM transaction_output \
                WHERE transaction_output.address_key_identifier = ? \
                ) \
                SELECT COUNT(DISTINCT transaction_id) as transaction_count FROM transaction_wallet',
                [
                    keyIdentifier,
                    keyIdentifier
                ],
                (err, row) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(row.transaction_count);
                }
            );
        });
    }

    /**
     * a wallet's transactions in this shard, sorted (core/wallet/wallet-page.js)
     * @param keyIdentifier the wallet's address key identifier
     * @param filter        {own, search}
     * @param order         from parseOrder('transaction', ...)
     * @param limit         the first rows in that order
     */
    listWalletTransactionPage(keyIdentifier, filter, order, limit) {
        const {sql, parameters} = walletTransactionQuery(keyIdentifier, filter);
        return this._allRows(`${sql.replace('{columns}', '*')} ORDER BY ${orderSQL(order)} LIMIT ${Number(limit)}`, parameters);
    }

    countWalletTransactionPage(keyIdentifier, filter) {
        const {sql, parameters} = walletTransactionQuery(keyIdentifier, filter);
        return this._allRows(sql.replace('{columns}', 'COUNT(*) AS total'), parameters).then(rows => rows[0].total);
    }

    /**
     * a wallet's unspent outputs in this shard, sorted (core/wallet/wallet-page.js)
     * @param keyIdentifier the wallet's address key identifier
     * @param filter        {isStable, search}
     * @param order         from parseOrder('unspent', ...)
     * @param limit         the first rows in that order
     */
    listUnspentOutputPage(keyIdentifier, filter, order, limit) {
        const {sql, parameters} = unspentOutputQuery(keyIdentifier, filter);
        return this._allRows(`${sql.replace('{columns}', '*')} ORDER BY ${orderSQL(order)} LIMIT ${Number(limit)}`, parameters);
    }

    countUnspentOutputPage(keyIdentifier, filter) {
        const {sql, parameters} = unspentOutputQuery(keyIdentifier, filter);
        return this._allRows(sql.replace('{columns}', 'COUNT(*) AS total'), parameters).then(rows => rows[0].total);
    }

    _allRows(sql, parameters, {background = false} = {}) {
        return new Promise((resolve, reject) => {
            const read = background && this.database.allBackground || this.database.all;
            read.call(this.database, sql, parameters, (err, rows) => err ? reject(err) : resolve(rows));
        });
    }

    // reads for list_transaction_output_paid, list_transaction_output_attribute_window,
    // get_transaction_link, list_node_transaction_count, get_wallet_summary,
    // list_wallet_counterparty, list_payment_received and the optional
    // modes of the endpoints they extend (core/wallet/ledger-read.js)

    // the outputs of these transactions (optionally only those to a key)
    listTransactionOutputOf(transactionIDList, keyIdentifier) {
        const parameters = [...transactionIDList];
        let sql          = `SELECT transaction_id, output_position, address, address_key_identifier, amount FROM transaction_output WHERE transaction_id IN (${marks(transactionIDList)})`;
        if (keyIdentifier) {
            parameters.push(keyIdentifier);
            sql += ' AND address_key_identifier = ?';
        }
        return this._allRows(sql, parameters);
    }

    // the inputs of these transactions (optionally only those from a key)
    listTransactionInputOf(transactionIDList, keyIdentifier) {
        const parameters = [...transactionIDList];
        let sql          = `SELECT transaction_id, input_position, output_transaction_id, output_position, address_key_identifier FROM transaction_input WHERE transaction_id IN (${marks(transactionIDList)})`;
        if (keyIdentifier) {
            parameters.push(keyIdentifier);
            sql += ' AND address_key_identifier = ?';
        }
        return this._allRows(sql, parameters);
    }

    listTransactionHeaderOf(transactionIDList) {
        return this._allRows(`SELECT transaction_id, transaction_date, is_stable, status FROM \`transaction\` WHERE transaction_id IN (${marks(transactionIDList)})`, transactionIDList);
    }

    // the parent links of these transactions (direction 'parent') or the
    // links to them from their children (direction 'child')
    listTransactionParentOf(transactionIDList, direction) {
        const column = direction === 'parent' ? 'transaction_id_child' : 'transaction_id_parent';
        return this._allRows(`SELECT transaction_id_child, transaction_id_parent FROM transaction_parent WHERE ${column} IN (${marks(transactionIDList)})`, transactionIDList);
    }

    // the inputs spending a transaction's outputs, with their transaction's status
    listTransactionSpender(transactionID) {
        return this._allRows('SELECT i.transaction_id, i.output_position, i.status, i.is_double_spend, t.status AS transaction_status FROM transaction_input i LEFT JOIN `transaction` t ON t.transaction_id = i.transaction_id WHERE i.output_transaction_id = ?', [transactionID]);
    }

    listOutputPaid(filter, order, limit) {
        const {sql, parameters} = outputPaidQuery(filter);
        return this._allRows(`${sql.replace('{columns}', '*')} ORDER BY ${ledgerOrderSQL(order)} LIMIT ${Number(limit)}`, parameters);
    }

    countOutputPaid(filter) {
        const {sql, parameters} = outputPaidQuery(filter);
        return this._allRows(sql.replace('{columns}', 'COUNT(*) AS total'), parameters).then(rows => rows[0].total);
    }

    listAttributeWindow(filter) {
        const {sql, parameters} = attributeWindowQuery(filter);
        return this._allRows(sql, parameters);
    }

    getAttributeCursorMax() {
        return this._allRows('SELECT MAX(rowid) AS cursor_max FROM transaction_output_attribute', []).then(rows => rows[0].cursor_max || 0);
    }

    listNodeTransactionCount(range) {
        const {sql, parameters} = nodeTransactionCountQuery(range);
        return this._allRows(sql, parameters);
    }

    countTransactionInRange(range) {
        const {total, parameters} = nodeTransactionCountQuery(range);
        return this._allRows(total, parameters).then(rows => rows[0].transaction_count);
    }

    getWalletSummary(keyIdentifier) {
        return this._allRows(WALLET_SUMMARY, [keyIdentifier]).then(rows => rows[0]);
    }

    // the rowid and transaction of a key's inputs or outputs after a cursor
    listWalletRowSince(table, keyIdentifier, cursor) {
        if (!['transaction_input', 'transaction_output'].includes(table)) {
            return Promise.reject(new Error(`no table ${table}`));
        }
        return this._allRows(`SELECT rowid AS cursor, transaction_id FROM ${table} WHERE address_key_identifier = ? AND rowid > ? AND status != 3 ORDER BY rowid`, [keyIdentifier, cursor]);
    }

    // whom these transactions paid, other than the key (the fee left out)
    listCounterpartyPaid(transactionIDList, keyIdentifier) {
        return this._allRows(`SELECT o.transaction_id, o.address_key_identifier, t.transaction_date FROM transaction_output o JOIN \`transaction\` t ON t.transaction_id = o.transaction_id
            WHERE o.transaction_id IN (${marks(transactionIDList)}) AND o.address_key_identifier != ? AND o.output_position >= 0 AND t.status != 3
            GROUP BY o.transaction_id, o.address_key_identifier`, [...transactionIDList, keyIdentifier]);
    }

    listCounterpartyRecipient(transactionIDList) {
        return this._allRows(`SELECT transaction_id, address_key_identifier FROM transaction_output WHERE transaction_id IN (${marks(transactionIDList)}) AND output_position >= 0`, transactionIDList);
    }

    // who paid into these transactions, other than the key
    listCounterpartyPaidBy(transactionIDList, keyIdentifier) {
        return this._allRows(`SELECT i.transaction_id, i.address_key_identifier, t.transaction_date FROM transaction_input i JOIN \`transaction\` t ON t.transaction_id = i.transaction_id
            WHERE i.transaction_id IN (${marks(transactionIDList)}) AND i.address_key_identifier IS NOT NULL AND i.address_key_identifier != ? AND t.status != 3
            GROUP BY i.transaction_id, i.address_key_identifier`, [...transactionIDList, keyIdentifier]);
    }

    listPaymentReceived(filter, limit) {
        const {sql, parameters} = paymentReceivedQuery(filter);
        return this._allRows(`${sql.replace('{columns}', '*')} ORDER BY create_date DESC, transaction_id DESC, output_position DESC LIMIT ${Number(limit)}`, parameters);
    }

    getPaymentReceivedTotal(filter) {
        const {sql, parameters} = paymentReceivedQuery(filter);
        return this._allRows(sql.replace('{columns}', 'COUNT(*) AS transaction_output_count, COALESCE(SUM(amount), 0) AS amount_total, MIN(transaction_date) AS transaction_date_first'), parameters).then(rows => rows[0]);
    }

    listSentRaw(query, filter, order, limit) {
        const {sql, parameters} = sentRawQuery(query, filter);
        return this._allRows(`${sql.replace('{columns}', '*')} ORDER BY ${ledgerOrderSQL(order)} LIMIT ${Number(limit)}`, parameters);
    }

    /**
     * list_transaction with the filters it had (where, as listTransactions
     * takes them) and its optional ones: nodeID (made or proxied by that
     * node), countOnly (the count of the rows), detail (each row's parent
     * ids, output count and output amount, the fee left out)
     */
    listTransactionFiltered(where, {nodeID, countOnly, detail}, orderBy, limit, shardID) {
        let {
                sql,
                parameters
            } = Database.buildQuery(countOnly ? 'SELECT COUNT(*) AS transaction_count FROM `transaction`' : 'SELECT * FROM `transaction`', where, undefined, undefined, shardID);
        if (nodeID) {
            sql += `${parameters.length ? ' AND' : ' WHERE'} (node_id_origin = ? OR node_id_proxy = ?)`;
            parameters.push(nodeID, nodeID);
        }
        if (countOnly) {
            return this._allRows(sql, parameters);
        }
        sql += ` ORDER BY ${orderBy} LIMIT ?`;
        parameters.push(limit);
        return this._allRows(sql, parameters).then(rows => {
            if (!detail || !rows.length) {
                return rows;
            }
            const ids = rows.map(row => row.transaction_id);
            return Promise.all([
                this._allRows(`SELECT transaction_id_child, transaction_id_parent FROM transaction_parent WHERE transaction_id_child IN (${marks(ids)}) ORDER BY transaction_id_parent`, ids),
                this._allRows(`SELECT transaction_id, COUNT(*) AS output_count, COALESCE(SUM(amount), 0) AS output_amount FROM transaction_output WHERE transaction_id IN (${marks(ids)}) AND output_position >= 0 GROUP BY transaction_id`, ids)
            ]).then(([parents, outputs]) => {
                const parentOf = new Map(ids.map(id => [id, []]));
                parents.forEach(p => parentOf.get(p.transaction_id_child).push(p.transaction_id_parent));
                const outputOf = new Map(outputs.map(o => [o.transaction_id, o]));
                rows.forEach(row => {
                    row.transaction_parent_id_list = parentOf.get(row.transaction_id);
                    row.output_count               = outputOf.get(row.transaction_id)?.output_count || 0;
                    row.output_amount              = outputOf.get(row.transaction_id)?.output_amount || 0;
                });
                return rows;
            });
        });
    }

    addTransactionOutputAttribute(transactionID, shardID, attributeTypeID, attributeValue) {
        return new Promise((resolve, reject) => {
            this.database.run('INSERT INTO transaction_output_attribute (transaction_id, shard_id, attribute_type_id, value) VALUES (?,?,?,?)',
                [
                    transactionID,
                    shardID,
                    attributeTypeID,
                    attributeValue
                ],
                (err) => {
                    if (err) {
                        return reject(err.message);
                    }
                    resolve();
                });
        });
    }

    updateTransactionOutputAttribute(transactionID, shardID, attributeTypeID, attributeValue) {
        return new Promise((resolve, reject) => {
            this.database.run('UPDATE transaction_output_attribute SET shard_id = ?, value = ? WHERE transaction_id=? AND attribute_type_id=?',
                [
                    shardID,
                    attributeValue,
                    transactionID,
                    attributeTypeID
                ],
                (err) => {
                    if (err) {
                        return reject(err.message);
                    }
                    resolve();
                });
        });
    }

    getTransactionOutputAttributes(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT * FROM transaction_output_attribute WHERE transaction_id=?',
                [
                    transactionID
                ],
                (err, rows) => {
                    if (err) {
                        return reject(err.message);
                    }
                    resolve(rows);
                });
        }).then(rows => {
            rows.forEach(row => row['attribute_type'] = this.normalizationRepository.getType(row.attribute_type_id));
            return rows;
        });
    }

    addTransactionFromObject(transaction, isWalletTransaction) {
        return new Promise((resolve, reject) => {
            mutex.lock(this._getTransactionLockKeys(), (unlock) => {
                const cachedTransaction = _.cloneDeep(transaction);
                const unboundSigners = new Set(transaction.transaction_signature_list.filter(signer => !walletUtils.isValidTransactionSignerKey(signer)));
                const hasInvalidSignerKey = unboundSigners.size > 0;
                let insertedTransaction = false;

                let runPipeline       = null;
                let promise           = new Promise(r => {
                    runPipeline = r;
                });
                const addressList     = {};
                const transactionDate = Math.floor(new Date(transaction.transaction_date).getTime() / 1000);
                // Never hibernated on arrival, whatever date it claims: only
                // once this node has finalized it (expireTransactionsOnShard).
                const status          = 1;

                if (!hasInvalidSignerKey) {
                    transaction.transaction_parent_list.forEach(parentTransaction => {
                        promise = promise.then(() => {
                            return database.firstShards((shardID) => {
                                return new Promise((resolve, reject) => {
                                    const transactionRepository = database.getRepository('transaction', shardID);
                                    transactionRepository.getTransaction(parentTransaction)
                                                         .then(foundParentTransaction => foundParentTransaction ? resolve(transactionRepository) : reject());
                                });
                            }).then(parentRepository => {
                                if (parentRepository) {
                                    return parentRepository.updateTransactionParentDate(parentTransaction, transactionDate);
                                }
                            });
                        });
                    });
                }

                transaction.transaction_input_list.forEach((input, idx) => {
                    input.address                                         = input.address_base + input.address_version + input.address_key_identifier;
                    cachedTransaction.transaction_input_list[idx].address = input.address;

                    addressList[input.address] = _.pick(input, [
                        'address',
                        'address_base',
                        'address_version',
                        'address_key_identifier'
                    ]);
                    if (!hasInvalidSignerKey) {
                        promise = promise.then(() => {
                            return database.applyShards((shardID) => {
                                const transactionRepository = database.getRepository('transaction', shardID);
                                return transactionRepository.updateTransactionOutput(input.output_transaction_id, input.output_position, ntp.now());
                            });
                        });
                    }
                });

                promise = promise.then(() => {
                    return new Promise(resolve => {
                        database.applyShards((shardID) => {
                            const transactionRepository = database.getRepository('transaction', shardID);
                            return transactionRepository.getTransactionParentDate(transaction.transaction_id);
                        }).then(dates => resolve(_.min(dates)));
                    });
                }).then(parentDate => this.addTransaction(transaction.transaction_id, transaction.shard_id, transaction.payload_hash, transactionDate, transaction.node_id_origin, transaction.node_id_proxy, transaction.version, parentDate, undefined, undefined, status)
                                          .then(() => {
                                              insertedTransaction = true;
                                          })
                                          .catch(err => {
                                              console.log('[transaction-warn] add transaction error', err);
                                          }));

                if (transaction.transaction_output_attribute) {
                    _.keys(transaction.transaction_output_attribute).forEach(attributeType => {
                        const attributeValue = transaction.transaction_output_attribute[attributeType];
                        promise              = promise.then(() => this.addTransactionOutputAttribute(transaction.transaction_id, transaction.shard_id, this.normalizationRepository.get(attributeType), JSON.stringify(attributeValue))
                                                                      .catch(err => {
                                                                          console.log('[transaction-warn] add transaction output error', err);
                                                                      }));
                    });
                }

                transaction.transaction_parent_list.forEach(parentTransaction => {
                    promise = promise.then(() => this.addTransactionParent(transaction.transaction_id, parentTransaction, transaction.shard_id)
                                                     .catch(err => {
                                                         console.log('[transaction-warn] add transaction parent error', err);
                                                     }));
                });

                transaction.transaction_input_list.forEach(input => {
                    promise = promise.then(() => {
                        return this.addTransactionInput(transaction.transaction_id, transaction.shard_id, input.input_position, input.address, input.address_key_identifier, input.output_transaction_id, input.output_position, input.output_transaction_date, input.output_shard_id, undefined, status)
                                   .then(() => {
                                       delete input['address'];
                                   })
                                   .catch(err => {
                                       console.log('[transaction-warn] add transaction input error', err);
                                   });
                    });
                });

                transaction.transaction_output_list.forEach((output, idx) => {
                    output.address                                         = output.address_base + output.address_version + output.address_key_identifier;
                    cachedTransaction.transaction_output_list[idx].address = output.address;

                    addressList[output.address] = _.pick(output, [
                        'address',
                        'address_base',
                        'address_version',
                        'address_key_identifier'
                    ]);
                    promise                     = promise.then(() => {
                        return new Promise(resolve => {
                            database.applyShards((shardID) => {
                                const transactionRepository = database.getRepository('transaction', shardID);
                                return transactionRepository.getOutputSpendDate(transaction.transaction_id, output.output_position);
                            }).then(dates => resolve(_.min(dates)));
                        });
                    }).then(spendDate => {
                        return this.addTransactionOutput(transaction.transaction_id, transaction.shard_id, output.output_position, output.address, output.address_key_identifier, output.amount, spendDate, undefined, undefined, status)
                                   .then(() => {
                                       delete output['address'];
                                   })
                                   .catch(err => {
                                       console.log('[transaction-warn] add transaction output error', err);
                                   });
                    });
                });

                transaction.transaction_signature_list.forEach((signature, index) => {
                    const {address_base: signerAddress, signature: signerSignature, ...signerFields} = signature;
                    const signerData = JSON.stringify(signerFields);
                    const unbound = unboundSigners.has(signature);
                    const signerStatus = unbound ? UNBOUND_SIGNER_STATUS : 1;
                    const cachedSigner = cachedTransaction.transaction_signature_list[index];
                    cachedSigner.status = signerStatus;
                    cachedSigner.signer_data = signerData;
                    if (unbound) {
                        cachedSigner.address_attribute = {key_public: null};
                    }
                    else {
                        const attributes = {key_public: signature.address_attribute.key_public};
                        let isInputOrOutputAddress = false;
                        _.each(_.keys(addressList), addressKey => {
                            const address = addressList[addressKey];
                            if (address.address_base === signerAddress) {
                                isInputOrOutputAddress = true;
                                delete addressList[addressKey];
                                promise = promise.then(() => this.addressRepository.addAddress(address.address, address.address_base, address.address_version, address.address_key_identifier, attributes)
                                                                                  .catch(err => console.log('[transaction-warn] save signer key error', err)));
                            }
                        });
                        if (!isInputOrOutputAddress) {
                            promise = promise.then(() => this.addressRepository.upsertAddressAttribute(signerAddress, 'key_public', attributes.key_public)
                                                                                  .catch(err => console.log('[transaction-warn] save signer key error', err)));
                        }
                    }
                    promise = promise.then(() => this.addTransactionSignature(transaction.transaction_id, transaction.shard_id, signerAddress, signerSignature, signerStatus, undefined, signerData)
                                                     .catch(err => {
                                                         console.log('[transaction-warn] add transaction signature error', transaction.transaction_id, err);
                                                         throw err;
                                                     }));
                });

                _.each(_.keys(addressList), key => {
                    let address = addressList[key];
                    promise     = promise.then(() => this.addressRepository.addAddress(address.address, address.address_base, address.address_version, address.address_key_identifier));
                });

                promise.catch(async error => {
                    if (insertedTransaction) {
                        await this.deleteTransaction(transaction.transaction_id).catch(cleanupError => console.error(cleanupError));
                    }
                    throw error;
                }).then(() => {
                    if (insertedTransaction && transaction.transaction_id !== genesisConfig.genesis_transaction) {
                        backlogMetrics.received();
                    }
                    eventBus.emit('transaction_new:' + transaction.transaction_id, transaction);
                    cachedTransaction.is_stable        = 0;
                    cachedTransaction.transaction_date = new Date(cachedTransaction.transaction_date);
                    cachedTransaction.transaction_output_list.forEach(output => {
                        output.is_stable       = 0;
                        output.status          = status;
                        output.is_double_spend = 0;
                    });
                    cachedTransaction.status = status;
                    this.updateTransactionObjectCache(cachedTransaction);
                    resolve(transaction);
                    unlock();
                }).catch((err) => {
                    reject(err);
                    unlock();
                });
                runPipeline();
            });
        });
    }

    addTransactionFromShardObject(transaction, isWalletTransaction) {
        return new Promise((resolve, reject) => {
            mutex.lock(this._getTransactionLockKeys(), (unlock) => {
                const cachedTransaction = transaction;
                transaction             = _.cloneDeep(cachedTransaction);
                const hasInvalidSignerKey = walletUtils.hasUnboundTransactionSigner(transaction);

                let runPipeline       = null;
                let promise           = new Promise(r => {
                    runPipeline = r;
                });
                const transactionDate = Math.floor(transaction.transaction_date.getTime() / 1000);
                /* verify if expire time is greater than transaction date */
                let transactionStatus;
                const transactionStableDate = transaction.stable_date || transaction.transaction_output_list[0].stable_date;
                if (!isWalletTransaction) {
                    const expireDate  = ntp.now().getTime() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60 * 1000;
                    transactionStatus = transaction.status === 3 ? 3 :
                                        Math.round(expireDate / 1000) >= transactionDate ? 2 : 1;
                }
                if (!transactionStableDate) {
                    transactionStatus = 1;
                }
                else {
                    transactionStatus = transaction.status;
                }

                transaction.transaction_parent_list.forEach(parentTransaction => {
                    if (hasInvalidSignerKey) {
                        return;
                    }
                    promise = promise.then(() => {
                        return new Promise((resolve, reject) => {
                            database.firstShards((shardID) => {
                                return new Promise((resolve, reject) => {
                                    const transactionRepository = database.getRepository('transaction', shardID);
                                    transactionRepository.getTransaction(parentTransaction)
                                                         .then(foundParentTransaction => foundParentTransaction ? resolve(transactionRepository) : reject());
                                });
                            }).then(parentRepository => {
                                if (parentRepository) {
                                    parentRepository.updateTransactionParentDate(parentTransaction, transactionDate)
                                                    .then(() => resolve())
                                                    .catch((err) => reject(err));
                                }
                                else {
                                    resolve();
                                }
                            });
                        });
                    });
                });

                transaction.transaction_input_list.forEach(input => {
                    if (hasInvalidSignerKey) {
                        return;
                    }
                    promise = promise.then(() => database.getRepository('transaction').updateTransactionOutput(input.output_transaction_id, input.output_position, transaction.transaction_date)) // shard zero
                                     .then(() => {
                                         const transactionOutputRepository = database.getRepository('transaction', input.output_shard_id);
                                         if (!transactionOutputRepository) {
                                             return Promise.resolve();
                                         }
                                         return transactionOutputRepository.updateTransactionOutput(input.output_transaction_id, input.output_position, transaction.transaction_date);
                                     });
                });

                promise = promise.then(() => {
                    return new Promise((resolve, reject) => {
                        this.addTransaction(transaction.transaction_id, transaction.shard_id, transaction.payload_hash, transactionDate,
                            transaction.node_id_origin, transaction.node_id_proxy, transaction.version, transaction.parent_date,
                            transactionStableDate, transaction.timeout_date,
                            transactionStatus, transaction.create_date)
                            .then(() => resolve())
                            .catch(() => {
                                this.updateTransaction(transaction.transaction_id, transaction.shard_id, transaction.payload_hash, transactionDate,
                                    transaction.node_id_origin, transaction.node_id_proxy, transaction.version, transaction.parent_date,
                                    transactionStableDate, transaction.timeout_date,
                                    transactionStatus, transaction.create_date)
                                    .then(() => resolve())
                                    .catch(err => reject(err));
                            });
                    });
                });

                if (transaction.transaction_output_attribute) {
                    _.keys(transaction.transaction_output_attribute).forEach(attributeType => {
                        const attributeValue = transaction.transaction_output_attribute[attributeType];
                        promise              = promise.then(() => this.addTransactionOutputAttribute(transaction.transaction_id, transaction.shard_id, this.normalizationRepository.get(attributeType), JSON.stringify(attributeValue))
                                                                      .catch(_ => this.updateTransactionOutputAttribute(transaction.transaction_id, transaction.shard_id, this.normalizationRepository.get(attributeType), JSON.stringify(attributeValue))));
                    });
                }

                transaction.transaction_parent_list.forEach(parentTransaction => {
                    promise = promise.then(() => new Promise(resolve => this.addTransactionParent(transaction.transaction_id, parentTransaction, transaction.shard_id).then(resolve).catch(resolve)));
                });

                transaction.transaction_input_list.forEach(input => {
                    promise = promise.then(() => {
                        return new Promise((resolve, reject) => {
                            this.addTransactionInput(transaction.transaction_id, transaction.shard_id, input.input_position, input.address, input.address_key_identifier,
                                input.output_transaction_id, input.output_position, input.output_transaction_date, input.output_shard_id,
                                input.double_spend_date, transactionStatus, input.create_date)
                                .then(resolve)
                                .catch(() => {
                                    this.updateTransactionInput(transaction.transaction_id, input.input_position, input.double_spend_date ? new Date(input.double_spend_date * 1000) : null, transactionStatus)
                                        .then(resolve)
                                        .catch(reject);
                                });
                        }).then(() => {
                            delete input['address'];
                        });
                    });
                });

                transaction.transaction_output_list.forEach(output => {
                    promise = promise.then(() => {
                        return new Promise((resolve, reject) => {
                            this.addTransactionOutput(transaction.transaction_id, transaction.shard_id, output.output_position, output.address, output.address_key_identifier,
                                output.amount, output.spent_date, transactionStableDate, output.double_spend_date,
                                transactionStatus, output.create_date)
                                .then(resolve)
                                .catch(() => {
                                    this.updateTransactionOutput(transaction.transaction_id, output.output_position, output.spent_date ? new Date(output.spent_date * 1000) : null,
                                        transactionStableDate ? new Date(transactionStableDate * 1000) : null, output.double_spend_date ? new Date(output.double_spend_date * 1000) : null, transactionStatus)
                                        .then(resolve)
                                        .catch(reject);
                                });
                        }).then(() => {
                            delete output['address'];
                        });
                    });
                });

                transaction.transaction_signature_list.forEach(signature => {
                    promise = promise.then(() => this.addTransactionSignature(transaction.transaction_id, transaction.shard_id, signature.address_base, signature.signature, signature.status, signature.create_date, signature.signer_data));
                });

                promise.then(() => {
                    cachedTransaction.is_stable = transactionStableDate ? 1 : 0;
                    cachedTransaction.status    = transactionStatus;
                    cachedTransaction.transaction_output_list.forEach(output => {
                        output.is_stable = cachedTransaction.is_stable;
                        output.status    = transactionStatus;
                    });
                    this.updateTransactionObjectCache(cachedTransaction);
                    resolve(transaction);
                    unlock();
                }).catch((err) => {
                    console.error(err);
                    reject(err);
                    unlock();
                });
                runPipeline();
            });
        });
    }


    normalizeTransactionObject(transactionDB, {includeUnboundSigners = false} = {}) {
        if (!transactionDB) {
            console.log('[transaction-normalization] tried to normalise a null object');
            return null;
        }
        //TODO: check genesis case
        let transaction                        = {};
        transaction['transaction_id']          = transactionDB.transaction_id;
        transaction['payload_hash']            = transactionDB.payload_hash;
        transaction['transaction_parent_list'] = transactionDB.transaction_parent_list.sort();
        transactionDB.transaction_output_list.forEach(output => {
            const outputAddress       = this.addressRepository.getAddressComponent(output.address);
            output['address_base']    = outputAddress['address'];
            output['address_version'] = outputAddress['version'];
        });
        transaction['transaction_output_list'] = _.sortBy(transactionDB.transaction_output_list.map(o => _.pick(o, [
            'output_position',
            'address_base',
            'address_version',
            'address_key_identifier',
            'amount'
        ])), 'output_position');
        transactionDB.transaction_input_list.forEach(input => {
            const inputAddress       = this.addressRepository.getAddressComponent(input.address);
            input['address_base']    = inputAddress['address'];
            input['address_version'] = inputAddress['version'];
        });
        transaction['transaction_input_list']     = _.sortBy(transactionDB.transaction_input_list.map(i => _.pick(i, [
            'input_position',
            'output_transaction_id',
            'output_transaction_date',
            'output_shard_id',
            'output_position',
            'address_base',
            'address_version',
            'address_key_identifier'
        ])), 'input_position');
        const signatures = [];
        for (const signer of transactionDB.transaction_signature_list) {
            const unbound = signer.status === UNBOUND_SIGNER_STATUS;
            let signerFields;
            if (unbound && (!includeUnboundSigners || signer.signer_data == null)) {
                signerFields = {address_attribute: {key_public: null}};
            }
            else if (signer.signer_data != null) {
                try {
                    signerFields = JSON.parse(signer.signer_data);
                }
                catch (error) {
                    return null;
                }
            }
            else if (signer.address_attribute?.key_public) {
                signerFields = {address_attribute: signer.address_attribute};
            }

            if (!_.isPlainObject(signerFields)) {
                console.log('[transaction-normalization] original signer fields unavailable', transactionDB.transaction_id);
                return null;
            }
            signatures.push({...signerFields, address_base: signer.address_base, signature: signer.signature});
        }
        transaction['transaction_signature_list'] = _.sortBy(signatures, 'address_base');

        transaction['transaction_date'] = [
                                              '0a0',
                                              '0b0',
                                              'la0l',
                                              'lb0l'
                                          ].includes(transactionDB.version) ? transactionDB.transaction_date.toISOString() : Math.floor(transactionDB.transaction_date.getTime() / 1000);
        if (hasOutputAttributes(transactionDB.version)) {
            transaction['node_id_proxy']                = transactionDB.node_id_proxy;
            transaction['transaction_output_attribute'] = transactionDB.transaction_output_attribute;
        }
        transaction['version']        = transactionDB.version;
        transaction['node_id_origin'] = transactionDB.node_id_origin;
        transaction['shard_id']       = transactionDB.shard_id;
        return transaction;
    }

    _getCacheStoreName() {
        return 'transaction_' + (this.database.shardID || 'shard_zero');
    }

    _getTransactionLockKeys() {
        return [this.database.shardID ? `transaction_${this.database.shardID}` : 'transaction'];
    }

    clearTransactionObjectCache(transactionID) {
        const store = this._getCacheStoreName();
        cache.removeCacheItem(store, 'transaction_object_' + transactionID);
        cache.removeCacheItem(store, 'transaction_exists_' + transactionID);
        for (const part of ['transaction', 'input', 'output', 'signature', 'output_attribute', 'parent']) {
            cache.removeCacheItem(store, `transaction_object_${part}_${transactionID}`);
        }
    }

    updateTransactionObjectCache(transaction) {
        cache.setCacheItem(this._getCacheStoreName(), 'transaction_object_' + transaction.transaction_id, _.cloneDeep(transaction));
    }

    _handleMissingSignatures(transaction, {readOnly, onMissingSignatures, scheduleRecovery = true}) {
        if (transaction.transaction_id === genesisConfig.genesis_transaction || transaction.transaction_signature_list?.length) {
            return false;
        }

        const recovery = !readOnly && scheduleRecovery ? this._scheduleMissingSignatureRecovery(transaction.transaction_id) : undefined;
        onMissingSignatures?.(recovery);
        return true;
    }

    _handleTransactionReadError(error, {onReadError}) {
        if (error !== 'transaction_not_found' && error !== 'transaction_missing_signatures') {
            onReadError?.(error);
        }
        return null;
    }

    _handleMissingTransactionHeader(transactionID, {onMissingSignatures}) {
        const recovery = this._missingSignatureRecoveries.get(transactionID);
        if (recovery) {
            onMissingSignatures?.(recovery);
        }
        return Promise.reject('transaction_not_found');
    }

    _scheduleMissingSignatureRecovery(transactionID) {
        if (!this._missingSignatureRecoveries.has(transactionID)) {
            const recovery = this._deleteTransactionWithoutSignatures(transactionID)
                .then(deleted => deleted ? wallet.resyncTransactionWithMissingSignatures(transactionID) : undefined)
                .catch(error => console.log('[transaction-object] missing signature recovery failed', transactionID, error))
                .finally(() => this._missingSignatureRecoveries.delete(transactionID));
            this._missingSignatureRecoveries.set(transactionID, recovery);
        }
        return this._missingSignatureRecoveries.get(transactionID);
    }

    _deleteTransactionWithoutSignatures(transactionID) {
        return new Promise((resolve, reject) => {
            mutex.lock(this._getTransactionLockKeys(), unlock => {
                const incomplete = new Promise((resolveQuery, rejectQuery) => {
                    this.database.get(`SELECT t.transaction_id FROM \`transaction\` t WHERE t.transaction_id = ?
                                       AND NOT EXISTS (SELECT 1 FROM transaction_signature s WHERE s.transaction_id = t.transaction_id)`,
                        [transactionID], (error, row) => error ? rejectQuery(error) : resolveQuery(row));
                });
                incomplete.then(async row => {
                    if (!row) {
                        this.clearTransactionObjectCache(transactionID);
                        return false;
                    }
                    await this.deleteTransaction(transactionID, {strict: true});
                    console.log('[transaction-object] deleted transaction with missing signatures', transactionID, this.database.shardID);
                    return true;
                }).finally(unlock).then(resolve, reject);
            });
        });
    }

    _lockTransactionForRecovery() {
        return new Promise(resolve => mutex.lock(this._getTransactionLockKeys(), resolve));
    }

    // Test the same conversions as a store followed by a read. If e.g. the
    // local address definitions are missing, replacing the rows cannot help.
    _canRestoreTransaction(transactionID, replacement) {
        if (replacement?.transaction_id !== transactionID || !walletUtils.isValidTransactionHash(replacement) ||
            !replacement.transaction_signature_list.length || !replacement.transaction_parent_list.length ||
            !replacement.transaction_input_list.length || !replacement.transaction_output_list.length) {
            return false;
        }
        try {
            const copy = _.cloneDeep(replacement);
            copy.transaction_date = walletUtils.getTransactionDateFromNormalizedObject(copy);
            for (const row of [...copy.transaction_input_list, ...copy.transaction_output_list]) {
                row.address = row.address_base + row.address_version + row.address_key_identifier;
            }
            for (const signer of copy.transaction_signature_list) {
                signer.signer_data = JSON.stringify(_.omit(signer, ['address_base', 'signature']));
            }
            for (const type of Object.keys(copy.transaction_output_attribute || {})) {
                const id = this.normalizationRepository.get(type);
                if (!id || this.normalizationRepository.getType(id) !== type) {
                    return false;
                }
            }
            return !!walletUtils.normalizeStoredTransaction(this, copy, transactionID);
        }
        catch (error) {
            return false;
        }
    }

    // A previous read may have raced a store or returned a stale cache entry.
    // Recheck this shard under its writer lock before removing any rows.
    async deleteCorruptTransaction(transactionID, replacement) {
        if (!transactionID || transactionID === genesisConfig.genesis_transaction || !this._canRestoreTransaction(transactionID, replacement)) {
            return false;
        }

        const unlock = await this._lockTransactionForRecovery(transactionID);
        try {
            let incomplete = false;
            const transaction = await this.getTransactionObjectFromDB(transactionID, {
                readOnly               : true,
                // A pending recovery can be reported even after the header is gone.
                onMissingSignatures    : pending => incomplete = !pending,
                onIncompleteTransaction: () => incomplete = true,
                onMalformedTransaction : () => incomplete = true,
                onReadError            : error => { throw error; }
            });
            if (!transaction && !incomplete) {
                return false;
            }
            if (transaction && (transaction.transaction_id !== transactionID ||
                walletUtils.normalizeStoredTransaction(this, transaction, transactionID))) {
                return false;
            }
            await this.deleteTransaction(transactionID, {strict: true});
            return true;
        }
        finally {
            this.clearTransactionObjectCache(transactionID);
            unlock();
        }
    }

    getTransactionObject(transactionID, options = {}) {
        if (options.readOnly) {
            if (options.forValidation) {
                return this._readValidationObject(transactionID, options)
                           .catch(error => this._handleTransactionReadError(error, options));
            }
            return this.getTransactionObjectFromDB(transactionID, options);
        }
        return new Promise(resolve => {
            const cachedTransaction = cache.getCacheItem(this._getCacheStoreName(), 'transaction_object_' + transactionID);
            if (cachedTransaction) {
                if (this._handleMissingSignatures(cachedTransaction, options)) {
                    return resolve(null);
                }
                cache.refreshCacheTime(this._getCacheStoreName(), 'transaction_object_' + transactionID);
                return resolve(_.cloneDeep(cachedTransaction));
            }

            cache.getCachedIfPresent(this._getCacheStoreName(), 'transaction_object_transaction_' + transactionID, () => this.getTransaction(transactionID))
                 .then(transaction => {

                     if (!transaction) {
                         return this._handleMissingTransactionHeader(transactionID, options);
                     }

                     return cache.getCachedIfPresent(this._getCacheStoreName(), 'transaction_object_output_' + transactionID, () => this.getTransactionOutputs(transactionID))
                                 .then(outputs => {
                                     transaction.transaction_output_list = outputs;
                                     return transaction;
                                 });
                 })
                 .then(transaction => {
                     return cache.getCachedIfPresent(this._getCacheStoreName(), 'transaction_object_input_' + transactionID, () => this.getTransactionInputs(transactionID))
                                 .then(inputs => {
                                     transaction.transaction_input_list = inputs;
                                     return transaction;
                                 });
                 })
                 .then(transaction => {
                     return cache.getCachedIfPresent(this._getCacheStoreName(), 'transaction_object_signature_' + transactionID, () => this.getTransactionSignatures(transactionID))
                                 .then(signatures => {
                                     transaction.transaction_signature_list = signatures;
                                     if (this._handleMissingSignatures(transaction, options)) {
                                         return Promise.reject('transaction_missing_signatures');
                                     }
                                     return transaction;
                                 });
                 })
                 .then(transaction => {
                     if (hasOutputAttributes(transaction.version)) {
                         return cache.getCachedIfPresent(this._getCacheStoreName(), 'transaction_object_output_attribute_' + transactionID, () => this.getTransactionOutputAttributes(transactionID))
                                     .then(outputAttributes => {
                                         transaction['transaction_output_attribute'] = {};
                                         outputAttributes.forEach(outputAttribute => {
                                             transaction.transaction_output_attribute[outputAttribute.attribute_type] = JSON.parse(outputAttribute.value);
                                         });
                                         return transaction;
                                     });
                     }
                     else {
                         return Promise.resolve(transaction);
                     }
                 })
                 .then(transaction => {
                     return cache.getCachedIfPresent(this._getCacheStoreName(), 'transaction_object_parent_' + transactionID, () => this.getTransactionParents(transactionID))
                                 .then(parents => {
                                     transaction.transaction_parent_list = parents;

                                     //TODO: check this... some data is missing
                                     if (transaction.transaction_id !== genesisConfig.genesis_transaction &&
                                         (!transaction.transaction_output_list || transaction.transaction_output_list.length === 0 ||
                                          !transaction.transaction_input_list || transaction.transaction_input_list.length === 0 ||
                                          !transaction.transaction_parent_list || transaction.transaction_parent_list.length === 0)) {
                                         options.onIncompleteTransaction?.();
                                         console.log('[transaction-object] invalid transaction from database with id', transaction);
                                         return Promise.reject('transaction_not_found');
                                     }

                                     cache.setCacheItem(this._getCacheStoreName(), 'transaction_object_' + transactionID, transaction);
                                     return transaction;
                                 });
                 })
                 .then(transaction => this._verifyTransactionDataConsistency(transaction))
                 .then(transaction => resolve(_.cloneDeep(transaction))) /*TODO: addTransactionFromObject is deleting address from output and input object. that is changing the cachedItem. we should not change the object. now we are creating a clone (refactor)*/
                 .catch(error => {
                     resolve(this._handleTransactionReadError(error, options));
                 });
        });
    }

    _validationAddressTable() {
        return this.addressRepository.database === this.database ? 'address_attribute' :
               this.database.shardZero && `${this.database.shardZero}.address_attribute`;
    }

    _validationColumns() {
        return {transaction: '*', input: '*', output: '*', batchQuery: validationQuery.sqliteBatches.get(this._validationAddressTable())};
    }

    _singleValidationQuery(addressTable, prefetch) {
        return validationQuery.sqliteQueries.get(addressTable || null)[prefetch ? 1 : 0];
    }

    async readAttachedFunding(transactionID, funding, probe) {
        const root = database.getRepository('transaction');
        if (this.database.shardZero !== 'shard_zero' || !root || root === this ||
            root._missingSignatureRecoveries.has(transactionID)) {
            return;
        }
        const revision = this._pruneRevision;
        const options = {readOnly: true, forValidation: true, requireRootMiss: true, funding, probe};
        const stored = await this.getTransactionObject(transactionID, options);
        // A move between snapshots invalidates both the body and the probe.
        if (stored && revision === this._pruneRevision) {
            return {stored, competingIDs: options.competingIDs};
        }
    }

    // Keep the normal callbacks and recovery decisions exclusive to the
    // requested transaction. Speculative reads cannot trigger any writes.
    async _readValidationObject(transactionID, options) {
        if (typeof transactionID !== 'string') {
            throw new Error('Invalid validation transaction ID');
        }
        const addressTable = this._validationAddressTable();
        const keyType = addressTable && this.normalizationRepository.get('key_public');
        const prefetch = keyType && options.funding;
        if (options.requireRootMiss && (!prefetch || addressTable !== 'shard_zero.address_attribute')) {
            return null;
        }
        const probe = options.requireRootMiss && options.probe;
        const sql = probe ? validationQuery.attachedFundingWithSpends :
                    options.requireRootMiss ? validationQuery.attachedFunding : this._singleValidationQuery(keyType && addressTable, !!prefetch);
        const parameters = keyType ? [keyType, transactionID] : [transactionID];
        if (probe) {
            parameters.push(probe.position, probe.spenderID);
        }
        const rows = await this._allRows(sql, parameters).catch(error => {
            if (!prefetch || options.requireRootMiss) {
                throw error;
            }
            // An unreadable JSON value further up the path can fail the
            // whole projection. Retry only the requested ID. A failure of
            // that read must propagate through onReadError as usual.
            return this._allRows(this._singleValidationQuery(addressTable), parameters);
        });
        if (!rows.length) {
            return this._handleMissingTransactionHeader(transactionID, options);
        }
        const stored = rows.find(row => row.transaction_id === transactionID);
        if (!stored || (rows.length > 1 && (!prefetch || new Set(rows.map(row => row.transaction_id)).size !== rows.length))) {
            throw new Error('Unrequested or duplicate validation transaction');
        }
        if (probe) {
            const ids = JSON.parse(stored.competing_ids);
            if (!Array.isArray(ids) || !ids.every(id => typeof id === 'string')) {
                throw new Error('Incomplete competing input lookup');
            }
            options.competingIDs = ids;
            for (const row of rows) {
                delete row.competing_ids;
            }
        }
        if (prefetch) {
            for (const row of rows) {
                if (row === stored || row.is_stable !== 0) {
                    continue;
                }
                // Stable shortcuts, disputed records and legacy signer keys
                // require the ordinary read at the time of traversal.
                const candidate = await this._unpackValidationObject(row, keyType, {readOnly: true}).catch(() => null);
                if (candidate && !walletUtils.hasDisputedTransactionStatus(candidate) &&
                    candidate.transaction_signature_list.every(signer => signer.signer_data != null)) {
                    prefetch.set(row.transaction_id, candidate);
                }
            }
        }
        return this._unpackValidationObject(stored, keyType, options);
    }

    async _unpackValidationObject(stored, keyType, options) {
        stored.transaction_date = new Date(stored.transaction_date * 1000);
        stored.transaction_input_list = unpackRows(stored.transaction_input_list);
        stored.transaction_output_list = unpackRows(stored.transaction_output_list);
        stored.transaction_signature_list = unpackRows(stored.transaction_signature_list);
        stored.transaction_parent_list = unpackRows(stored.transaction_parent_list);
        if (this._handleMissingSignatures(stored, options)) {
            return null;
        }
        if (keyType) {
            for (const signer of stored.transaction_signature_list) {
                signer.address_attribute = {key_public: signer.status === UNBOUND_SIGNER_STATUS ? null : signer.key_public};
                delete signer.key_public;
            }
        }
        else {
            await this._attachValidationSignerKeys(stored.transaction_signature_list);
        }
        if (hasOutputAttributes(stored.version)) {
            stored.transaction_output_attribute = {};
            for (const [typeID, value] of unpackRows(stored.attributes)) {
                const type = this.normalizationRepository.getType(typeID);
                try {
                    stored.transaction_output_attribute[type] = JSON.parse(value);
                }
                catch (error) {
                    if (!(error instanceof SyntaxError) || !options.onMalformedTransaction) {
                        throw error;
                    }
                    options.onMalformedTransaction(error);
                    return null;
                }
            }
        }
        delete stored.attributes;
        if (stored.transaction_id !== genesisConfig.genesis_transaction && (!stored.transaction_output_list.length ||
            !stored.transaction_input_list.length || !stored.transaction_parent_list.length)) {
            options.onIncompleteTransaction?.();
            return null;
        }
        return stored;
    }

    async _getValidationSignatures(ids) {
        const signatures = await this._allRows(`SELECT * FROM transaction_signature WHERE transaction_id IN (${marks(ids)})`, ids);
        return this._attachValidationSignerKeys(signatures);
    }

    async _attachValidationSignerKeys(signatures) {
        // Addresses live on the main database, including for a nonzero shard.
        // Legacy signatures rely on the current key when signer_data is absent.
        const bases = new Set(signatures.filter(row => row.status !== UNBOUND_SIGNER_STATUS).map(row => row.address_base));
        const keys = new Map();
        for (const batch of _.chunk([...bases], config.TRANSACTION_INPUT_MAX)) {
            const type = this.normalizationRepository.get('key_public');
            if (!type) {
                throw new Error('Public key attribute type unavailable');
            }
            const rows = await this.addressRepository.listAddressAttribute({address_base_in: batch, address_attribute_type_id: type});
            for (const row of rows) {
                if (row.status !== UNBOUND_SIGNER_STATUS) {
                    keys.set(row.address_base, row.value);
                }
            }
        }
        for (const signer of signatures) {
            const key = signer.status === UNBOUND_SIGNER_STATUS ? null : keys.get(signer.address_base) ?? null;
            signer.address_attribute = {key_public: key};
        }
        return signatures;
    }

    // Load the same stored evidence as getTransactionObject(id, {readOnly: true}).
    // SQLite can project every sibling in one statement when the address table
    // is visible. Other connections use one query per relation. A query failure
    // rejects the batch, while a damaged row affects only its own ID.
    async getTransactionObjectsForValidation(transactionIDs) {
        const result = new Map();
        for (const batch of _.chunk([...new Set(transactionIDs)], config.TRANSACTION_INPUT_MAX)) {
            if (batch.some(id => typeof id !== 'string')) {
                throw new Error('Invalid validation transaction ID');
            }
            const columns = this._validationColumns();
            const keyType = columns.batchQuery && this.normalizationRepository.get('key_public');
            // SQLite permits binary values in text columns but cannot
            // aggregate them into JSON. Isolate that damage via the ordinary
            // relation reads. Other query failures must still propagate.
            const projected = keyType && await this._allRows(columns.batchQuery, [keyType, JSON.stringify(batch)]).catch(error => {
                if (!error?.message?.includes('JSON cannot hold BLOB values')) {
                    throw error;
                }
            });
            const headers = projected || await this._allRows(`SELECT ${columns.transaction} FROM \`transaction\` WHERE transaction_id IN (${marks(batch)})`, batch);
            const found = new Map(headers.map(row => [row.transaction_id, row]));
            const ids = batch.filter(id => found.has(id));
            if (ids.length !== headers.length) {
                throw new Error('Unrequested or duplicate validation transaction');
            }
            for (const id of batch) {
                if (!found.has(id) && this._missingSignatureRecoveries.has(id)) {
                    result.set(id, {error: 'unavailable'});
                }
            }
            if (!found.size) {
                continue;
            }
            if (projected) {
                // A malformed attribute, like a missing child, yields null.
                const options = {readOnly: true, onMalformedTransaction: () => {}};
                for (const [id, row] of found) {
                    const stored = await this._unpackValidationObject(row, keyType, options);
                    result.set(id, stored ? {stored} : {error: 'damaged'});
                }
                continue;
            }
            const attributed = [];
            for (const stored of headers) {
                stored.transaction_date = new Date(stored.transaction_date * 1000);
                stored.transaction_input_list = [];
                stored.transaction_output_list = [];
                stored.transaction_signature_list = [];
                stored.transaction_parent_list = [];
                if (hasOutputAttributes(stored.version)) {
                    stored.transaction_output_attribute = {};
                    attributed.push(stored.transaction_id);
                }
            }
            const [inputs, outputs, signatures, parents, attributes] = await Promise.all([
                this._allRows(`SELECT ${columns.input} FROM transaction_input WHERE transaction_id IN (${marks(ids)})`, ids),
                this._allRows(`SELECT ${columns.output} FROM transaction_output WHERE transaction_id IN (${marks(ids)})`, ids),
                this._getValidationSignatures(ids),
                this.listTransactionParentOf(ids, 'parent'),
                attributed.length ? this._allRows(`SELECT transaction_id, attribute_type_id, value FROM transaction_output_attribute WHERE transaction_id IN (${marks(attributed)})`, attributed) : []
            ]);
            for (const row of inputs) {
                found.get(row.transaction_id).transaction_input_list.push(row);
            }
            for (const row of outputs) {
                found.get(row.transaction_id).transaction_output_list.push(row);
            }
            for (const row of signatures) {
                found.get(row.transaction_id).transaction_signature_list.push(row);
            }
            for (const row of parents) {
                found.get(row.transaction_id_child).transaction_parent_list.push(row.transaction_id_parent);
            }
            for (const row of attributes) {
                const type = this.normalizationRepository.getType(row.attribute_type_id);
                try {
                    found.get(row.transaction_id).transaction_output_attribute[type] = JSON.parse(row.value);
                }
                catch (error) {
                    if (!(error instanceof SyntaxError)) {
                        throw error;
                    }
                    result.set(row.transaction_id, {error: 'damaged'});
                }
            }
            for (const [id, stored] of found) {
                if (id !== genesisConfig.genesis_transaction && (!stored.transaction_signature_list.length ||
                    !stored.transaction_input_list.length || !stored.transaction_output_list.length || !stored.transaction_parent_list.length)) {
                    result.set(id, {error: 'damaged'});
                }
                else if (!result.has(id)) {
                    result.set(id, {stored});
                }
            }
        }
        return result;
    }

    getTransactionObjectFromDB(transactionID, options = {}) {
        return this.getTransaction(transactionID)
                   .then(transaction => {

                       if (!transaction) {
                           return this._handleMissingTransactionHeader(transactionID, options);
                       }

                       return this.getTransactionOutputs(transactionID)
                                  .then(outputs => {
                                      transaction.transaction_output_list = outputs;
                                      return transaction;
                                  });
                   })
                   .then(transaction => {
                       return this.getTransactionInputs(transactionID)
                                  .then(inputs => {
                                      transaction.transaction_input_list = inputs;
                                      return transaction;
                                  });
                   })
                   .then(transaction => {
                       return this.getTransactionSignatures(transactionID)
                                  .then(signatures => {
                                      transaction.transaction_signature_list = signatures;
                                      if (this._handleMissingSignatures(transaction, options)) {
                                          return Promise.reject('transaction_missing_signatures');
                                      }
                                      return transaction;
                                  });
                   })
                   .then(transaction => {
                       if (hasOutputAttributes(transaction.version)) {
                           return this.getTransactionOutputAttributes(transactionID)
                                      .then(outputAttributes => {
                                          transaction['transaction_output_attribute'] = {};
                                          try {
                                              outputAttributes.forEach(outputAttribute => {
                                                  transaction.transaction_output_attribute[outputAttribute.attribute_type] = JSON.parse(outputAttribute.value);
                                              });
                                          }
                                          catch (error) {
                                              if (!(error instanceof SyntaxError) || !options.onMalformedTransaction) {
                                                  throw error;
                                              }
                                              options.onMalformedTransaction(error);
                                              return Promise.reject('transaction_not_found');
                                          }
                                          return transaction;
                                      });
                       }
                       else {
                           return Promise.resolve(transaction);
                       }
                   })
                   .then(transaction => {
                       return this.getTransactionParents(transactionID)
                                  .then(parents => {
                                      transaction.transaction_parent_list = parents;

                                      //TODO: check this... some data is missing
                                      if (transaction.transaction_id !== genesisConfig.genesis_transaction &&
                                          (!transaction.transaction_output_list || transaction.transaction_output_list.length === 0 ||
                                           !transaction.transaction_input_list || transaction.transaction_input_list.length === 0 ||
                                           !transaction.transaction_parent_list || transaction.transaction_parent_list.length === 0)) {
                                          options.onIncompleteTransaction?.();
                                          console.log('[transaction-object] invalid transaction from database with id', transaction);
                                          return Promise.reject('transaction_not_found');
                                      }

                                      return transaction;
                                  });
                   })
                   .then(transaction => options.readOnly ? transaction : this._verifyTransactionDataConsistency(transaction))
                   .catch(error => this._handleTransactionReadError(error, options));
    }

    _verifyTransactionDataConsistency(transaction) {
        // check transaction data
        if (transaction) {
            // A read cannot establish invalidity or a double spend. Leave any
            // such disagreement for consensus and never repair another shard
            // using this shard's unsigned ledger flags.
            if (walletUtils.hasDisputedTransactionStatus(transaction)) {
                return transaction;
            }
            const status            = transaction.status;
            const isStable          = transaction.is_stable;
            const stableDate        = transaction.stable_date;
            let updateCache         = false;
            const inputListToUpdate = [];
            for (const input of transaction.transaction_input_list) {
                if (input.status !== status) {
                    input.status = status;
                    updateCache  = true;
                    inputListToUpdate.push(input);
                }
            }

            const outputListToUpdate = [];
            for (const output of transaction.transaction_output_list) {
                if (output.status !== status || output.is_stable !== isStable) {
                    output.status            = status;
                    output.is_stable         = isStable;
                    output.stable_date       = stableDate;
                    updateCache              = true;
                    outputListToUpdate.push(output);
                }
            }

            if (updateCache) {
                this.updateTransactionObjectCache(transaction);
                async.eachSeries(inputListToUpdate, (input, callback) => {
                    console.log(`[transaction-object] fix transaction input status ${input.transaction_id}:${input.input_position}`);
                    this.updateTransactionInput(input.transaction_id, input.input_position, undefined, input.status)
                        .then(() => callback(), callback);
                }, () => {
                    // the object's dates are unix seconds, as its rows hold
                    // them; updateTransactionOutput takes a Date (null clears)
                    const asDate = seconds => seconds ? new Date(seconds * 1000) : null;
                    async.eachSeries(outputListToUpdate, (output, callback) => {
                        console.log(`[transaction-object] fix transaction output status ${output.transaction_id}:${output.output_position}`);
                        this.updateTransactionOutput(output.transaction_id, output.output_position, undefined, asDate(output.stable_date), undefined, output.status)
                            .then(() => callback(), callback);
                    });
                });
            }
        }
        return transaction;
    }

    addTransactionSignature(transactionID, shardID, addressBase, signature, status, createDate, signerData = null) {
        if (!createDate) {
            createDate = Math.floor(Date.now() / 1000);
        }
        return new Promise((resolve, reject) => {
            this.database.run(`INSERT INTO transaction_signature (transaction_id, shard_id, address_base, signature, status, create_date, signer_data)
                               VALUES (?,?,?,?,?,?,?)
                               ON CONFLICT (transaction_id, address_base) DO UPDATE SET
                                   status = CASE WHEN excluded.status = ${UNBOUND_SIGNER_STATUS} THEN excluded.status ELSE transaction_signature.status END,
                                   signer_data = COALESCE(transaction_signature.signer_data, excluded.signer_data)
                               WHERE transaction_signature.signature = excluded.signature
                                 AND ((excluded.status = ${UNBOUND_SIGNER_STATUS} AND transaction_signature.status != ${UNBOUND_SIGNER_STATUS})
                                      OR (transaction_signature.signer_data IS NULL AND excluded.signer_data IS NOT NULL))`, [
                transactionID,
                shardID,
                addressBase,
                signature,
                status !== undefined ? status : 1,
                createDate,
                signerData
            ], err => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }

    addTransactionParent(transactionIDChild, transactionIDParent, shardID) {
        return new Promise((resolve, reject) => {
            this.database.run('INSERT INTO transaction_parent (transaction_id_child, transaction_id_parent, shard_id) VALUES (?,?,?)', [
                transactionIDChild,
                transactionIDParent,
                shardID
            ], (err) => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }

    updateTransactionParentDate(transactionID, parentDate) {
        return new Promise((resolve, reject) => {
            this.database.run('UPDATE `transaction` SET parent_date = ?, is_parent = ? WHERE transaction_id = ?', [
                parentDate,
                !!parentDate ? 1 : 0,
                transactionID
            ], (err) => {
                if (err) {
                    return reject(err);
                }
                console.log('Update transaction  ' + transactionID);
                resolve();
            });
        });
    }

    updateTransactionOutput(transactionID, outputPosition, spentDate, stableDate, doubleSpendDate, status) {
        return new Promise((resolve, reject) => {
            let sql      = 'UPDATE transaction_output SET';
            const params = [];

            if (spentDate === null) {
                sql += ' spent_date = NULL, is_spent = 0,';
            }
            else if (spentDate) {
                sql += ' spent_date = ?, is_spent = 1,';
                params.push(Math.floor(spentDate.getTime() / 1000));
            }

            if (doubleSpendDate === null) {
                sql += ' double_spend_date = NULL, is_double_spend = 0,';
            }
            else if (doubleSpendDate) {
                sql += ' double_spend_date = ?, is_double_spend = 1,';
                params.push(Math.floor(doubleSpendDate.getTime() / 1000));
            }

            if (stableDate === null) {
                sql += ' stable_date = NULL, is_stable = 0,';
            }
            else if (stableDate) {
                sql += ' stable_date = ?, is_stable = 1,';
                params.push(Math.floor(stableDate.getTime() / 1000));
            }

            if (status !== undefined) {
                sql += ' status = ?,';
                params.push(status);
            }
            // push remaining parameters
            params.push(...[
                transactionID,
                outputPosition
            ]);

            sql = sql.substring(0, sql.length - 1);

            this.database.run(sql + ' WHERE transaction_id = ? and output_position = ?', params, (err) => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }

    updateAllTransactionInput(transactionID, doubleSpendDate) {
        return new Promise((resolve, reject) => {
            let sql        = 'UPDATE transaction_input SET';
            let parameters = [];

            if (doubleSpendDate === null) {
                sql += ' double_spend_date = ?, is_double_spend = ?';
                parameters.push(undefined, undefined);
            }
            else if (doubleSpendDate) {
                sql += ' double_spend_date = ?, is_double_spend = ?';
                parameters.push(Math.floor(doubleSpendDate.getTime() / 1000), 1);
            }

            parameters.push(transactionID);

            this.database.run(sql + ' WHERE transaction_id = ?', parameters, (err) => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }

    updateTransactionInput(transactionID, inputPosition, doubleSpendDate, status) {
        return new Promise((resolve, reject) => {
            // the date left out (undefined), as the consistency fix leaves it,
            // sets the status alone
            const set      = [];
            let parameters = [];

            if (doubleSpendDate === null) {
                set.push('double_spend_date = ?', 'is_double_spend = ?');
                parameters.push(undefined, 0);
            }
            else if (doubleSpendDate) {
                set.push('double_spend_date = ?', 'is_double_spend = ?');
                parameters.push(Math.floor(doubleSpendDate.getTime() / 1000), 1);
            }

            if (status !== undefined) {
                set.push('status = ?');
                parameters.push(status);
            }

            parameters.push(transactionID, inputPosition);

            this.database.run('UPDATE transaction_input SET ' + set.join(', ') + ' WHERE transaction_id = ? and input_position = ?', parameters, (err) => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }


    updateAllTransactionOutput(transactionID, spentDate, stableDate, doubleSpendDate) {
        return new Promise((resolve, reject) => {
            let sql = 'UPDATE transaction_output SET ';

            if (spentDate === null) {
                sql += ' spent_date = NULL, is_spent = 0,';
            }
            else if (spentDate) {
                sql += ' spent_date = ' + Math.floor(spentDate.getTime() / 1000) + ', is_spent = 1,';
            }

            if (doubleSpendDate === null) {
                sql += ' double_spend_date = NULL, is_double_spend = 0,';
            }
            else if (doubleSpendDate) {
                sql += ' double_spend_date = ' + Math.floor(doubleSpendDate.getTime() / 1000) + ', is_double_spend = 1,';
            }

            if (stableDate === null) {
                sql += ' stable_date = NULL, is_stable = 0,';
            }
            else if (stableDate) {
                sql += ' stable_date = ' + Math.floor(stableDate.getTime() / 1000) + ', is_stable = 1,';
            }

            sql = sql.substring(0, sql.length - 1);

            this.database.run(sql + ' WHERE transaction_id = ?', [transactionID], (err) => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }

    getTransactionParents(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT transaction_id_parent FROM transaction_parent WHERE transaction_id_child = ?',
                [transactionID], (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(rows.map(r => r.transaction_id_parent));
                });
        });
    }

    getTransactionChildren(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT transaction_id_child FROM transaction_parent WHERE transaction_id_parent = ?',
                [transactionID], (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(rows.map(r => r.transaction_id_child));
                });
        });
    }

    _writeVerdict(statements) {
        // All verdicts start by updating this shard's transaction header and
        // touch only local tables. Leave shard zero writable during the batch.
        const options = {deferLock: this.database.shardZero === 'shard_zero'};
        return this.database.runTransaction ? this.database.runTransaction(statements, options) :
               runTransaction(this.database, statements, options);
    }

    async invalidateTransaction(transactionID) {
        const now = Math.floor(Date.now() / 1000);
        const [stabilized] = await this._writeVerdict([
            {
                sql: 'UPDATE `transaction` SET is_stable = 1 WHERE transaction_id = ? AND is_stable = 0',
                parameters: [transactionID]
            },
            {
                sql: `UPDATE transaction_output SET status = 3, is_stable = 1, stable_date = ?,
                      is_double_spend = 0, double_spend_date = NULL, is_spent = 0, spent_date = NULL
                      WHERE transaction_id = ?`,
                parameters: [now, transactionID]
            },
            {
                sql: 'UPDATE transaction_input SET status = 3, is_double_spend = 0, double_spend_date = NULL WHERE transaction_id = ?',
                parameters: [transactionID]
            },
            {
                sql: 'UPDATE `transaction` SET status = 3, stable_date = ? WHERE transaction_id = ?',
                parameters: [now, transactionID]
            }
        ]);
        backlogMetrics.finalized('invalid', stabilized);
    }

    findInvalidInputSource(inputs, includeSiblingOutputs = false) {
        if (inputs.length === 0) {
            return Promise.resolve();
        }

        const references = inputs.map(() => '(?, ?)').join(', ');
        const parameters = inputs.flatMap(input => [input.output_transaction_id, input.output_position]);
        const outputPositionMatch = includeSiblingOutputs ? '' : 'AND o.output_position = source.output_position';
        return new Promise((resolve, reject) => {
            this.database.get(`
                WITH source(output_transaction_id, output_position) AS (VALUES ${references})
                SELECT source.output_transaction_id, source.output_position
                FROM source
                WHERE EXISTS (SELECT 1 FROM \`transaction\` t
                              WHERE t.transaction_id = source.output_transaction_id AND t.status = 3)
                   OR EXISTS (SELECT 1 FROM transaction_output o
                              WHERE o.transaction_id = source.output_transaction_id AND o.status = 3 ${outputPositionMatch})
                LIMIT 1`,
                parameters, (error, row) => error ? reject(error) : resolve(row));
        });
    }

    getTransactionOutputs(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT * FROM transaction_output WHERE transaction_id = ?',
                [transactionID], (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(rows);
                });
        });
    }

    getTransactionInputs(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT * FROM transaction_input WHERE transaction_id = ?',
                [transactionID], (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(rows);
                });
        });
    }

    // This index only identifies candidates. Consensus verifies their signed inputs
    // and priority, including spends already marked invalid or double-spent locally.
    async listCompetingTransactionInputs(transactionID, inputs, includeShardZero = false) {
        // Most steps of a long single-input history need just one index probe.
        if (inputs.length === 1) {
            return this._readCompetingInputBatch(transactionID, inputs, includeShardZero);
        }
        const sources = _.uniqBy(inputs, input => input.output_transaction_id + ':' + input.output_position);
        const matches = [];
        // A full transaction fits in one lookup.
        for (const batch of _.chunk(sources, config.TRANSACTION_INPUT_MAX)) {
            const rows = await this._readCompetingInputBatch(transactionID, batch, includeShardZero);
            for (const row of rows) {
                matches.push(row);
            }
        }
        return matches;
    }

    async _readCompetingInputBatch(transactionID, inputs, includeShardZero) {
        const single = inputs.length === 1;
        const probe = single ? competingInputs.single : competingInputs.batch;
        const parameters = single ? [inputs[0].output_transaction_id, inputs[0].output_position, transactionID] :
                           [JSON.stringify(inputs.map(input => [input.output_transaction_id, input.output_position])), transactionID];
        const revision = this._pruneRevision;
        let rows = await this._allRows(includeShardZero ? probe.paired : probe.main, parameters);
        // SQLite can open the destination snapshot before the attached
        // source, regardless of UNION order. If pruning moved a spend
        // during the read, probe zero first to avoid missing both copies.
        if (includeShardZero && revision !== this._pruneRevision) {
            const root = await this._allRows(probe.root, parameters);
            rows = root.concat(await this._allRows(probe.main, parameters));
        }
        if (single) {
            return rows;
        }
        if (rows.length !== (includeShardZero ? 2 : 1)) {
            throw new Error('Incomplete competing input lookup');
        }
        return rows.flatMap(row => JSON.parse(row.spends).map(([id, index]) => {
            const {output_transaction_id, output_position} = inputs[index];
            return {transaction_id: id, output_transaction_id, output_position};
        }));
    }

    listTransactionInput(where, orderBy, limit, shardID) {
        return new Promise((resolve, reject) => {
            let {
                    sql,
                    parameters
                } = Database.buildQuery('SELECT transaction_input.*, `transaction`.transaction_date, `transaction`.create_date as transaction_create_date FROM `transaction_input` INNER JOIN `transaction` ON transaction_input.transaction_id = `transaction`.transaction_id', where, orderBy, limit, shardID);
            this.database.all(sql,
                parameters, (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(rows);
                });
        });
    }

    listTransactionOutput(where, orderBy, limit) {
        return new Promise((resolve, reject) => {
            let {
                    sql,
                    parameters
                } = Database.buildQuery('SELECT transaction_output.*, `transaction`.transaction_date, `transaction`.create_date as transaction_create_date, `transaction`.status as transaction_status FROM `transaction_output` INNER JOIN `transaction` ON transaction_output.transaction_id = `transaction`.transaction_id', where, orderBy, limit);
            this.database.all(sql,
                parameters, (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(rows);
                });
        });
    }

    countTransactionOutputs(where) {
        return new Promise((resolve, reject) => {
            let {
                    sql,
                    parameters
                } = Database.buildQuery('SELECT count(*) as total FROM `transaction_output`', where);
            this.database.get(sql,
                parameters, (err, row) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(row.total);
                });
        })
    }

    listWalletLeafTransactions(addressKeyIdentifier) {
        return new Promise((resolve, reject) => {
            const sql = `SELECT o.transaction_id
                         FROM transaction_output o
                                  LEFT JOIN transaction_input i
                                            ON i.output_transaction_id =
                                               o.transaction_id AND
                                               i.output_position =
                                               o.output_position
                         WHERE o.address_key_identifier = ?
                           AND i.output_transaction_id IS NULL`;
            this.database.all(sql, [addressKeyIdentifier], (err, rows) => {
                if (err) {
                    return reject(err);
                }
                resolve(rows);
            });
        });
    }

    listWalletTransactionOutputNotSpent(addressKeyIdentifier) {
        return new Promise((resolve, reject) => {
            const sql = `SELECT *
                         FROM transaction_output
                         WHERE address_key_identifier = ?1
                           AND transaction_id NOT IN (SELECT o.transaction_id
                                                      FROM transaction_output o
                                                               INNER JOIN transaction_input i
                                                                          ON o.transaction_id =
                                                                             i.output_transaction_id AND
                                                                             o.output_position =
                                                                             i.output_position
                                                               INNER JOIN transaction_output o2
                                                                          ON o2.transaction_id =
                                                                             i.transaction_id AND
                                                                             o2.is_double_spend =
                                                                             0 AND
                                                                             o2.status
                                                                                 !=
                                                                             3
                                                      WHERE o.address_key_identifier = ?1
                                                      UNION
                                                      SELECT o.transaction_id
                                                      FROM transaction_output o
                                                               INNER JOIN shard_zero.transaction_input i
                                                                          ON o.transaction_id =
                                                                             i.output_transaction_id AND
                                                                             o.output_position =
                                                                             i.output_position
                                                               INNER JOIN shard_zero.transaction_output o2
                                                                          ON o2.transaction_id =
                                                                             i.transaction_id AND
                                                                             o2.is_double_spend =
                                                                             0 AND
                                                                             o2.status !=
                                                                             3
                                                      WHERE o.address_key_identifier = ?1
                                                      UNION
                                                      SELECT o.transaction_id
                                                      FROM shard_zero.transaction_output o
                                                               INNER JOIN transaction_input i
                                                                          ON o.transaction_id =
                                                                             i.output_transaction_id AND
                                                                             o.output_position =
                                                                             i.output_position
                                                               INNER JOIN transaction_output o2
                                                                          ON o2.transaction_id =
                                                                             i.transaction_id AND
                                                                             o2.is_double_spend =
                                                                             0 AND
                                                                             o2.status !=
                                                                             3
                                                      WHERE o.address_key_identifier = ?1
                                                      UNION
                                                      SELECT o.transaction_id
                                                      FROM shard_zero.transaction_output o
                                                               INNER JOIN shard_zero.transaction_input i
                                                                          ON o.transaction_id =
                                                                             i.output_transaction_id AND
                                                                             o.output_position =
                                                                             i.output_position
                                                               INNER JOIN shard_zero.transaction_output o2
                                                                          ON o2.transaction_id =
                                                                             i.transaction_id AND
                                                                             o2.is_double_spend =
                                                                             0 AND
                                                                             o2.status !=
                                                                             3
                                                      WHERE o.address_key_identifier = ?1)`;
            this.database.all(sql,
                [addressKeyIdentifier], (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(rows);
                });
        });
    }

    getTransactionInput(where) {
        return new Promise((resolve, reject) => {
            let {
                    sql,
                    parameters
                } = Database.buildQuery('SELECT * FROM `transaction_input`', where);
            this.database.get(sql,
                parameters, (err, row) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(row);
                });
        });
    }

    getTransactionOutput(where) {
        return new Promise((resolve, reject) => {
            let {
                    sql,
                    parameters
                } = Database.buildQuery('SELECT transaction_output.*, `transaction`.transaction_date FROM `transaction_output` INNER JOIN `transaction` ON transaction_output.transaction_id = `transaction`.transaction_id', where);
            this.database.get(sql,
                parameters, (err, row) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(row);
                });
        });
    }

    isTransactionStable(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.get('SELECT transaction_id FROM `transaction` WHERE transaction_id = ? AND is_stable = 1',
                [transactionID], (err, row) => {
                    if (err) {
                        return reject(err);
                    }
                    resolve(!!row);
                });
        });
    }

    getTransactionUnstableInputs(transactionID) {
        return this.getTransactionInputs(transactionID)
                   .then(inputs => {
                       const unstableInputs = [];
                       return new Promise(resolve => {
                           async.eachSeries(inputs, (input, callback) => {
                               database.getRepository('transaction') // shard zero
                                       .isTransactionStable(input.output_transaction_id)
                                       .then(isStableShardZero => {
                                           if (isStableShardZero) {
                                               return callback();
                                           }
                                           const transactionRepository = database.getRepository('transaction', input.output_shard_id);
                                           if (transactionRepository) {
                                               transactionRepository.isTransactionStable(input.output_transaction_id)
                                                                    .then((isStable) => {
                                                                        if (!isStable) {
                                                                            unstableInputs.push(input);
                                                                        }
                                                                        callback();
                                                                    })
                                                                    .catch(() => callback());
                                           }
                                           else {
                                               unstableInputs.push(input);
                                               callback();
                                           }
                                       });
                           }, () => {
                               resolve(unstableInputs);
                           });
                       });
                   });
    }

    getTransactionSignatures(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT * FROM transaction_signature WHERE transaction_id = ?',
                [transactionID], (err, rows) => {
                    if (err) {
                        return reject(err);
                    }

                    Promise.all(rows.map(async signer => {
                        const keyPublic = signer.status === UNBOUND_SIGNER_STATUS ? null :
                                          await this.addressRepository.getAddressBaseAttribute(signer.address_base, 'key_public');
                        return {...signer, address_attribute: {key_public: keyPublic}};
                    })).then(resolve, reject);
                });
        });
    }

    addTransaction(transactionID, shardID, payloadHash, transactionDate, nodeIDOrigin, nodeIDProxy, version, parentDate, stableDate, timeoutDate, status, createDate) {
        if (!createDate) {
            createDate = Math.floor(ntp.now().getTime() / 1000);
        }

        return new Promise((resolve, reject) => {
            this.database.run('INSERT INTO `transaction` (transaction_id, version, shard_id, payload_hash, transaction_date, node_id_origin, node_id_proxy, parent_date, is_parent, stable_date, is_stable, timeout_date, is_timeout, status, create_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
                transactionID,
                version,
                shardID,
                payloadHash,
                transactionDate,
                nodeIDOrigin,
                nodeIDProxy,
                parentDate,
                !!parentDate ? 1 : 0,
                stableDate,
                !!stableDate ? 1 : 0,
                timeoutDate,
                !!timeoutDate ? 1 : 0,
                status !== undefined ? status : 1,
                createDate
            ], (err) => {
                if (err) {
                    return reject(err);
                }
                console.log('[transaction] transaction added ' + transactionID);
                resolve();
            });
        });
    }

    updateTransaction(transactionID, shardID, payloadHash, transactionDate, nodeIDOrigin, nodeIDProxy, version, parentDate, stableDate, timeoutDate, status, createDate) {
        return new Promise((resolve, reject) => {
            this.database.run('UPDATE `transaction` SET version=coalesce(?, version), shard_id=coalesce(?, shard_id), payload_hash=coalesce(?, payload_hash), \
                              transaction_date=coalesce(?, transaction_date), node_id_origin=coalesce(?, node_id_origin), node_id_proxy=coalesce(?, node_id_proxy), parent_date=coalesce(?, parent_date), \
                              is_parent=coalesce(?, is_parent), stable_date=coalesce(?, stable_date), is_stable=coalesce(?, is_stable), \
                              timeout_date=coalesce(?, timeout_date), is_timeout=coalesce(?, is_timeout), status=coalesce(?, status), create_date=coalesce(?, create_date) \
                              WHERE transaction_id=?', [
                version,
                shardID,
                payloadHash,
                transactionDate,
                nodeIDOrigin,
                nodeIDProxy,
                parentDate,
                !!parentDate ? 1 : 0,
                stableDate,
                !!stableDate ? 1 : 0,
                timeoutDate,
                !!timeoutDate ? 1 : 0,
                status !== undefined ? status : 1,
                createDate,
                transactionID
            ], (err) => {
                if (err) {
                    return reject(err);
                }
                console.log('[transaction] transaction updated ' + transactionID);
                resolve();
            });
        });
    }

    addTransactionInput(transactionID, shardID, inputPosition, address, addressKeyIdentifier, outputTransactionID, outputPosition, outputTransactionDate, outputShardID, doubleSpendDate, status, createDate) {
        if (!createDate) {
            createDate = Math.floor(Date.now() / 1000);
        }
        return new Promise((resolve, reject) => {
            this.database.run('INSERT INTO transaction_input (transaction_id, shard_id, input_position, address, address_key_identifier, output_transaction_id, output_position, output_transaction_date, output_shard_id, double_spend_date, is_double_spend, status, create_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', [
                transactionID,
                shardID,
                inputPosition,
                address,
                addressKeyIdentifier,
                outputTransactionID,
                outputPosition,
                outputTransactionDate,
                outputShardID,
                doubleSpendDate,
                !!doubleSpendDate ? 1 : 0,
                status !== undefined ? status : 1,
                createDate
            ], (err) => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }

    addTransactionOutput(transactionID, shardID, outputPosition, address, addressKeyIdentifier, amount, spentDate, stableDate, doubleSpendDate, status, createDate) {
        if (!createDate) {
            createDate = Math.floor(Date.now() / 1000);
        }
        return new Promise((resolve, reject) => {
            this.database.run('INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount, spent_date, is_spent, stable_date, is_stable, double_spend_date, is_double_spend, status, create_date) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)', [
                transactionID,
                shardID,
                outputPosition,
                address,
                addressKeyIdentifier,
                amount,
                spentDate,
                !!spentDate ? 1 : 0,
                stableDate,
                !!stableDate ? 1 : 0,
                doubleSpendDate,
                !!doubleSpendDate ? 1 : 0,
                status !== undefined ? status : 1,
                createDate
            ], (err) => {
                if (err) {
                    return reject(err);
                }
                resolve();
            });
        });
    }

    findUnstableTransaction(excludeTransactionIDList, returnHibernatedTransactions = false) {
        // a spend broadcast with it has time to arrive first
        const insertDate = Math.floor(Date.now() / 1000) - settleDelay();
        const params = [insertDate, JSON.stringify(excludeTransactionIDList || [])];
        let expirationFilter = '';
        if (!returnHibernatedTransactions) {
            const unstableDateStart = ntp.now().getTime() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60 * 1000;
            expirationFilter = `AND (t.transaction_date > ? OR ${hasUnboundSignerSQL('t.transaction_id')})`;
            params.push(Math.floor(unstableDateStart / 1000));
        }

        return new Promise((resolve, reject) => {
            this.database.all(`SELECT t.*
                               FROM \`transaction\` t
                               WHERE t.create_date < ? AND t.is_stable = 0 AND t.status != 3
                                 AND EXISTS (SELECT 1 FROM transaction_output o WHERE o.transaction_id = t.transaction_id)
                                 AND t.transaction_id NOT IN (SELECT value FROM json_each(?))
                                 ${expirationFilter}
                               ORDER BY t.create_date ASC, t.transaction_date ASC, t.transaction_id ASC
                               LIMIT 1`, params, (err, rows) => {
                if (err) {
                    return reject(err);
                }
                resolve(rows);
            });
        });
    }

    isDoubleSpendTransaction(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT EXISTS(SELECT transaction_id FROM transaction_output AS o WHERE o.transaction_id = ? and o.is_double_spend = 1) as is_double_spend',
                [transactionID], (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row.is_double_spend === 1);
                });
        });
    }

    // Both engines acknowledge the transaction header. Read back the stored
    // output flags directly, without exposing wallet addresses or amounts.
    getDoubleSpendOutputFlags(transactionID) {
        return this._allRows(`SELECT o.output_position, o.status, o.is_stable, o.is_double_spend, o.is_spent
                              FROM transaction_output o JOIN \`transaction\` t ON t.transaction_id = o.transaction_id
                              WHERE t.transaction_id = ? AND t.is_stable = 1 ORDER BY o.output_position`, [transactionID]);
    }

    async updateTransactionAsDoubleSpend(transactionID, doubleSpendInput) {
        if (!transactionID) {
            return false;
        }

        const now = Math.floor(Date.now() / 1000);
        const storedTransaction = 'EXISTS (SELECT 1 FROM `transaction` WHERE transaction_id = $id)';
        const storedOutputs = 'EXISTS (SELECT 1 FROM transaction_output WHERE transaction_id = $id)';
        const matchesInput = 'output_transaction_id = $outputID AND output_shard_id = $shardID AND output_position = $position';
        const statements = [
            {
                sql: `UPDATE \`transaction\` SET is_stable = 1 WHERE transaction_id = $id AND is_stable = 0 AND ${storedOutputs}`,
                parameters: {$id: transactionID}
            },
            {
                sql: `UPDATE \`transaction\` SET stable_date = $now WHERE transaction_id = $id AND ${storedOutputs}`,
                parameters: {$id: transactionID, $now: now}
            },
            {
                sql: `UPDATE transaction_input
                      SET is_double_spend = CASE WHEN ${matchesInput} THEN 1 ELSE 0 END,
                          double_spend_date = CASE WHEN ${matchesInput} THEN $now ELSE NULL END
                      WHERE transaction_id = $id AND ${storedTransaction} AND ${storedOutputs}`,
                parameters: {
                    $id      : transactionID,
                    $now     : now,
                    $outputID: doubleSpendInput?.output_transaction_id ?? null,
                    $shardID : doubleSpendInput?.output_shard_id ?? null,
                    $position: doubleSpendInput?.output_position ?? null
                }
            },
            {
                sql: `UPDATE transaction_output SET is_spent = 1, spent_date = $now,
                          is_double_spend = 1, double_spend_date = $now, is_stable = 1, stable_date = $now
                      WHERE transaction_id = $id AND ${storedTransaction}`,
                parameters: {$id: transactionID, $now: now}
            }
        ];
        const [stabilized, updated] = await this._writeVerdict(statements);
        backlogMetrics.finalized('double_spend', stabilized);
        return updated > 0;
    }

    async resetTransaction(transactionID, cause) {
        console.log(`[transaction-object] reset transaction (${transactionID}${cause ? `: cause ${cause}` : ''})`);
        try {
            // Reset an already pending transaction as before, but count only
            // headers that move from stable to pending in this commit.
            const [reopened] = await this._writeVerdict([
                'UPDATE `transaction` SET stable_date = NULL, is_stable = 0, status = 1 WHERE transaction_id = ? AND is_stable = 1',
                'UPDATE `transaction` SET stable_date = NULL, status = 1 WHERE transaction_id = ? AND (stable_date IS NOT NULL OR status <> 1)',
                'UPDATE transaction_input SET double_spend_date = NULL, is_double_spend = 0, status = 1 WHERE transaction_id = ?',
                'UPDATE transaction_output SET stable_date = NULL, is_stable = 0, spent_date = NULL, is_spent = 0, double_spend_date = NULL, is_double_spend = 0, status = 1 WHERE transaction_id = ?'
            ].map(sql => ({sql, parameters: [transactionID]})));
            backlogMetrics.reopened(reopened);
        }
        catch (error) {
            console.log('[Database] reset transaction failed', transactionID, error);
        }
    }

    getTransactionObjectBySpentOutputTransaction(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT transaction_id, output_position, output_shard_id from transaction_input WHERE output_transaction_id = ?',
                [transactionID], (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }

                    if (rows.length === 0) {
                        return resolve([]);
                    }

                    let transactions = [];
                    async.eachSeries(rows, (input, callback) => {
                        this.getTransactionObject(input.transaction_id)
                            .then(transaction => {
                                transactions.push({
                                    transaction,
                                    transaction_input: {
                                        output_transaction_id: transactionID,
                                        output_shard_id      : input.output_shard_id,
                                        output_position      : input.output_position
                                    }
                                });
                                callback();
                            });
                    }, () => resolve(transactions));
                });
        });
    }

    getInputDoubleSpend(input, transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT transaction_input.*, `transaction`.transaction_date FROM transaction_input INNER JOIN `transaction` on `transaction`.transaction_id = transaction_input.transaction_id \
                               INNER JOIN transaction_output on transaction_output.transaction_id = `transaction`.transaction_id \
                               WHERE transaction_input.output_transaction_id = ? AND transaction_input.output_position = ? AND transaction_input.transaction_id != ? AND transaction_output.is_double_spend = 0 AND `transaction`.status != 3 AND NOT ' + hasUnboundSignerSQL('`transaction`.transaction_id'),
                [
                    input.output_transaction_id,
                    input.output_position,
                    transactionID
                ], (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(rows || []);
                });
        });
    }

    listTransactionSpendingOutput(transactionID, outputPosition) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT t.*, o.is_double_spend, o.is_spent FROM `transaction` t INNER JOIN transaction_input i ON t.transaction_id = i.transaction_id INNER JOIN transaction_output o ON o.transaction_id = t.transaction_id ' +
                              'WHERE i.output_transaction_id = ? AND i.output_position = ? AND NOT ' + hasUnboundSignerSQL('t.transaction_id'),
                [
                    transactionID,
                    outputPosition
                ], (err, rows) => {
                    if (err) {
                        return reject(err);
                    }
                    rows.forEach(row => row.transaction_date = new Date(row.transaction_date * 1000));
                    resolve(rows);
                });
        });
    }

    getSpendTransactions(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT i.transaction_id FROM transaction_input i INNER JOIN `transaction` t ON i.transaction_id = t.transaction_id ' +
                              'WHERE i.output_transaction_id = ? AND NOT ' + hasUnboundSignerSQL('t.transaction_id'),
                [transactionID], (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(rows);
                });
        });
    }

    getOutputSpendDate(transactionID, outputPosition) {
        return new Promise((resolve, reject) => {
            this.database.get('SELECT min(transaction_date) as transaction_date from `transaction` t \
                                inner join transaction_input i on i.transaction_id = t.transaction_id \
                                inner join transaction_output o on i.transaction_id = o.transaction_id \
                                where i.output_transaction_id = ? and i.output_position = ? \
                                and o.status != 3 and o.is_double_spend = 0 and NOT ' + hasUnboundSignerSQL('t.transaction_id'),
                [
                    transactionID,
                    outputPosition
                ],
                (err, data) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    return resolve(data.transaction_date);
                });
        });
    }

    // Bypass the transaction object cache. A header with no outputs must
    // be distinguishable from a shard that does not store this transaction.
    _readStableFlags(transactionID) {
        return this._allRows(`SELECT t.is_stable AS header_stable, o.output_position, o.is_stable, o.is_double_spend, o.double_spend_date,
                                     EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = t.transaction_id
                                             AND (i.is_double_spend <> 0 OR i.double_spend_date IS NOT NULL)) AS disputed_input
                              FROM \`transaction\` t LEFT JOIN transaction_output o ON o.transaction_id = t.transaction_id
                              WHERE t.transaction_id = ?`, [transactionID]);
    }

    async updateTransactionAsStable(transactionID, expectedPositions) {
        if (!transactionID) {
            return false;
        }
        const before = await this._readStableFlags(transactionID);
        if (!before.length) {
            return false;
        }
        const positions = expectedPositions ?? before.map(output => output.output_position);
        const expected = new Set(positions);
        const complete = rows => rows.length === expected.size && rows.every(row => expected.has(row.output_position));
        if (!expected.size || expected.size !== positions.length || !positions.every(Number.isInteger) || !complete(before)) {
            throw new Error(`incomplete outputs before stable write for transaction ${transactionID}`);
        }

        const changes = await this._writeStable(transactionID, positions);
        if (!changes) {
            throw new Error(`transaction ${transactionID} disappeared during stable write`);
        }
        // Record committed header transitions once, separately from a
        // successful local validation (which also requires readback).
        backlogMetrics.finalized('valid', changes.stabilized);
        backlogMetrics.finalized('parent', changes.parents);
        // A transient read failure must never cause us to replay the write.
        let after;
        try {
            after = await this._readStableFlags(transactionID).catch(error => {
                console.error('[wallet-transaction-consensus-status] retrying stable write verification', transactionID, this.database.shardID, error);
                return this._readStableFlags(transactionID);
            });
        }
        catch (cause) {
            throw Object.assign(new Error(`failed to verify stable write for transaction ${transactionID}`, {cause}), {written: true, ...changes});
        }
        if (!complete(after) || after.some(row => row.header_stable !== 1 || row.is_stable !== 1 ||
            row.is_double_spend !== 0 || row.double_spend_date !== null || row.disputed_input)) {
            throw Object.assign(new Error(`incomplete stable flags for transaction ${transactionID}`), {written: true, ...changes});
        }
        return changes;
    }

    async _writeStable(transactionID, positions) {
        const now = Math.floor(Date.now() / 1000);
        const parents = 'SELECT output_transaction_id FROM transaction_input WHERE transaction_id = $id';
        const outputs = `UPDATE transaction_output AS o SET
                             is_double_spend = 0, double_spend_date = NULL, is_stable = 1, stable_date = $now,
                             is_spent = EXISTS (
                                 SELECT 1 FROM transaction_input i
                                 JOIN transaction_output o2 ON i.transaction_id = o2.transaction_id
                                 WHERE i.output_transaction_id = o.transaction_id AND i.output_position = o.output_position
                                   AND o2.status != 3 AND o2.is_double_spend = 0
                             ),
                             spent_date = (
                                 SELECT t.transaction_date FROM \`transaction\` t
                                 JOIN transaction_input i ON i.transaction_id = t.transaction_id
                                 JOIN transaction_output o2 ON i.transaction_id = o2.transaction_id
                                 WHERE i.output_transaction_id = o.transaction_id AND i.output_position = o.output_position
                                   AND o2.status != 3 AND o2.is_double_spend = 0
                             )`;
        const key = {$id: transactionID};
        const dated = {...key, $now: now};
        // Count only 0 -> 1 transitions, even for retries. Refresh the
        // timestamps of already stable headers as the original write did.
        const statements = [
            {sql: 'UPDATE \`transaction\` AS t SET is_stable = 1 WHERE transaction_id = $id AND is_stable = 0', parameters: key},
            {sql: `UPDATE \`transaction\` SET is_stable = 1 WHERE transaction_id IN (${parents}) AND is_stable = 0`, parameters: key},
            {sql: `UPDATE \`transaction\` SET stable_date = $now WHERE transaction_id IN (${parents})`, parameters: dated},
            {sql: 'UPDATE transaction_input SET is_double_spend = 0, double_spend_date = NULL WHERE transaction_id = $id', parameters: key},
            {
                sql: `${outputs} WHERE transaction_id = $id AND output_position IN (SELECT value FROM json_each($positions))`,
                parameters: {...dated, $positions: JSON.stringify(positions)},
                expectedChanges: positions.length
            },
            {sql: `${outputs} WHERE transaction_id IN (${parents})`, parameters: dated},
            {
                // If a trigger skipped a flag update, roll back the header,
                // outputs and parent changes together.
                sql: `UPDATE \`transaction\` SET stable_date = $now WHERE transaction_id = $id AND is_stable = 1
                      AND (SELECT COUNT(*) FROM transaction_output WHERE transaction_id = $id) = $count
                      AND NOT EXISTS (SELECT 1 FROM transaction_output WHERE transaction_id = $id
                                      AND (is_stable <> 1 OR is_double_spend <> 0 OR double_spend_date IS NOT NULL))
                      AND NOT EXISTS (SELECT 1 FROM transaction_input WHERE transaction_id = $id
                                      AND (is_double_spend <> 0 OR double_spend_date IS NOT NULL))`,
                parameters: {...dated, $count: positions.length},
                expectedChanges: 1
            }
        ];
        const [stabilized, parentCount] = await this._writeVerdict(statements);
        return {stabilized, parents: parentCount};
    }

    setPathAsStableFrom(transactionID) {
        return new Promise((resolve, reject) => {
            mutex.lock(['transaction-stable-path'], unlock => {
                this.database.exec(`
                    DROP TABLE IF EXISTS transaction_input_chain;
                    CREATE
                    TEMPORARY TABLE transaction_input_chain AS
                    WITH RECURSIVE transaction_input_chain (transaction_id, status)
                                       AS (
                            SELECT "${transactionID}", 1
                            UNION
                            SELECT i.output_transaction_id, i.status
                            FROM transaction_input i
                                     INNER JOIN transaction_input_chain c
                                                ON i.transaction_id = c.transaction_id)
                    SELECT transaction_id
                    FROM transaction_input_chain
                    WHERE status = 1;
                    UPDATE 'transaction' AS t
                    SET is_stable = 1, stable_date = CAST (strftime('%s', 'now') AS INTEGER)
                    WHERE transaction_id IN (SELECT transaction_id FROM transaction_input_chain);
                    UPDATE transaction_input
                    SET is_double_spend   = 0,
                        double_spend_date = NULL
                    WHERE transaction_id IN
                          (SELECT transaction_id FROM transaction_input_chain);
                    UPDATE transaction_output AS o
                    SET is_double_spend = 0,
                        double_spend_date = NULL,
                        is_stable = 1,
                        stable_date = CAST(strftime('%s', 'now') AS INTEGER),
                        is_spent = EXISTS (
                        SELECT i.output_transaction_id
                        FROM transaction_input i
                        INNER JOIN transaction_output o2
                        ON i.transaction_id = o2.transaction_id
                        WHERE i.output_transaction_id = o.transaction_id
                        AND i.output_position = o.output_position
                        AND o2.status != 3 AND o2.is_double_spend = 0
                        ),
                        spent_date = (
                        SELECT t.transaction_date
                        FROM 'transaction' t
                        INNER JOIN transaction_input i
                        ON i.transaction_id = t.transaction_id
                        INNER JOIN transaction_output o2 ON i.transaction_id = o2.transaction_id
                        WHERE i.output_transaction_id = o.transaction_id
                        AND i.output_position = o.output_position
                        AND
                        o2.status != 3
                        and o2.is_double_spend = 0
                        )
                    WHERE transaction_id IN (SELECT transaction_id FROM transaction_input_chain);
                `, (err) => {
                    unlock();
                    if (err) {
                        return reject(err);
                    }
                    else {
                        return resolve();
                    }
                });
            });
        });
    }

    setTransactionAsStable(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.run('UPDATE `transaction` SET stable_date=CAST(strftime(\'%s\',\'now\') AS INTEGER), is_stable = 1 WHERE transaction_id = ?',
                [transactionID], (err) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve();
                });
        });
    }

    setOutputAsStable(transactionID) {
        return this.updateAllTransactionOutput(transactionID, undefined, ntp.now(), undefined);
    }

    setInputsAsSpend(transactionID) {
        return new Promise((resolve) => {
            this.getTransactionInputs(transactionID)
                .then(inputs => {
                    let outputs = _.map(inputs, input => ({
                        transaction_id : input.output_transaction_id,
                        output_position: input.output_position,
                        output_shard_id: input.output_shard_id
                    }));
                    let now     = ntp.now();
                    async.eachSeries(outputs, (output, callback) => {
                        database.applyShardZeroAndShardRepository('transaction', output.output_shard_id, transactionOutputRepository => {
                            return transactionOutputRepository.updateTransactionOutput(output.transaction_id, output.output_position, now, now, undefined);
                        }).then(() => callback());
                    }, () => {
                        resolve();
                    });
                });
        });
    }

    getFreeOutput(addressKeyIdentifier) {
        return new Promise((resolve) => {
            const now = Math.floor(ntp.now().getTime() / 1000);
            this.database.all('SELECT transaction_output.*, `transaction`.transaction_date FROM transaction_output ' +
                              'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
                              'WHERE transaction_output.address_key_identifier=? AND is_spent = 0 AND transaction_output.is_stable = 1 AND is_double_spend = 0 AND transaction_output.status != 3 AND `transaction`.transaction_date < ? ' +
                              'AND transaction_output.address NOT LIKE "%' + config.ADDRESS_VERSION_NFT + '%" ' +
                              'AND transaction_output.address NOT LIKE "%' + config.ADDRESS_VERSION_BRIDGE + '%"',
                [
                    addressKeyIdentifier,
                    now
                ], (err, rows) => {
                    resolve(rows);
                });
        });
    }

    /**
     * a page of getFreeOutput's outputs in order of amount, transaction id
     * and output position (core/wallet/free-output.js), by
     * idx_transaction_output_free_amount
     * @param descending largest first
     * @param after      the last output of the page before ({amount,
     * transaction_id, output_position}), or none
     * @param limit      the most outputs
     */
    listFreeOutputPage(addressKeyIdentifier, {descending = false, after = null, limit}) {
        return new Promise((resolve, reject) => {
            const now        = Math.floor(ntp.now().getTime() / 1000);
            const direction  = descending ? 'DESC' : 'ASC';
            const parameters = [
                addressKeyIdentifier,
                now
            ];
            let cursor       = '';
            if (after) {
                cursor = `AND (transaction_output.amount, transaction_output.transaction_id, transaction_output.output_position) ${descending ? '<' : '>'} (?, ?, ?) `;
                parameters.push(after.amount, after.transaction_id, after.output_position);
            }
            parameters.push(Number(limit));
            this.database.all('SELECT transaction_output.*, `transaction`.transaction_date FROM transaction_output ' +
                              'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
                              'WHERE transaction_output.address_key_identifier=? AND transaction_output.is_spent = 0 AND transaction_output.is_stable = 1 AND transaction_output.is_double_spend = 0 AND transaction_output.status != 3 AND `transaction`.transaction_date < ? ' +
                              'AND transaction_output.address NOT LIKE "%' + config.ADDRESS_VERSION_NFT + '%" ' +
                              'AND transaction_output.address NOT LIKE "%' + config.ADDRESS_VERSION_BRIDGE + '%" ' +
                              cursor +
                              `ORDER BY transaction_output.amount ${direction}, transaction_output.transaction_id ${direction}, transaction_output.output_position ${direction} LIMIT ?`,
                parameters, (err, rows) => err ? reject(err) : resolve(rows));
        });
    }

    countWalletFreeOutput(addressKeyIdentifier) {
        return new Promise((resolve) => {
            const now = Math.floor(ntp.now().getTime() / 1000);
            this.database.get('SELECT count(1) as count FROM transaction_output ' +
                              'INNER JOIN `transaction` ON `transaction`.transaction_id = transaction_output.transaction_id ' +
                              'WHERE transaction_output.address_key_identifier=? AND is_spent = 0 AND transaction_output.is_stable = 1 AND is_double_spend = 0 AND transaction_output.status != 3 AND `transaction`.transaction_date < ? ' +
                              'AND transaction_output.address NOT LIKE "%' + config.ADDRESS_VERSION_NFT + '%" ' +
                              'AND transaction_output.address NOT LIKE "%' + config.ADDRESS_VERSION_BRIDGE + '%"',
                [
                    addressKeyIdentifier,
                    now
                ], (err, row) => {
                    resolve(row.count);
                });
        });
    }

    listTransactionWithFreeOutput(addressKeyIdentifier, includeDoubleSpend = false) {
        return new Promise((resolve) => {
            this.database.all(`SELECT DISTINCT transaction_output.transaction_id
                               FROM transaction_output
                               WHERE address_key_identifier = ?
                                 and is_spent = 0
                                 and is_stable = 1
                                 and is_double_spend = 0
                                 and status != 3` +
                              (!includeDoubleSpend ? '' :
                              ' UNION ' + `SELECT DISTINCT transaction_output.transaction_id
                                           FROM transaction_output
                                                    LEFT JOIN transaction_input
                                                              ON transaction_input.output_transaction_id =
                                                                 transaction_output.transaction_id
                                                                  AND
                                                                 transaction_input.output_position =
                                                                 transaction_output.output_position
                                           WHERE transaction_output.address_key_identifier = ?
                                             and transaction_output.is_spent = 1
                                             and transaction_output.is_stable = 1
                                             and transaction_output.is_double_spend = 1
                                             and transaction_output.status != 3
                                             and transaction_input.transaction_id IS NULL`),
                [addressKeyIdentifier].concat(includeDoubleSpend ? [addressKeyIdentifier] : []), (err, rows) => {
                    resolve(rows || []);
                });
        });
    }

    getLastTransactionByAddress(address) {
        return new Promise((resolve, reject) => {
            this.database.get(
                'SELECT `transaction`.transaction_date FROM transaction_output INNER JOIN `transaction` on `transaction`.transaction_id = transaction_output.transaction_id ' +
                'WHERE address = ? ORDER BY `transaction`.transaction_date DESC LIMIT 1',
                [address], (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row ? new Date(row.transaction_date * 1000) : undefined);
                }
            );
        });
    }


    getFreeTransactions() {
        return new Promise((resolve, reject) => {
            this.database.all(
                'SELECT * FROM `transaction` where is_parent = 0 ORDER BY RANDOM() LIMIT 2',
                (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(rows);
                }
            );
        });
    }

    getTopNTransactions(limit) {
        return new Promise((resolve, reject) => {
            this.database.all(
                'SELECT * FROM `transaction` ORDER BY transaction_date desc LIMIT ' + limit,
                (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(rows);
                }
            );
        });
    }

    getTransactionCount() {
        return new Promise((resolve, reject) => {
            this.database.get(
                'SELECT count(*) as count FROM `transaction`',
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row.count);
                }
            );
        });
    }

    getFreeTransactionsCount() {
        return new Promise((resolve, reject) => {
            this.database.get(
                'SELECT count(*) as count FROM `transaction` where is_parent = 0',
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row.count);
                }
            );
        });
    }

    getIncludedTransactionsCount() {
        return new Promise((resolve, reject) => {
            this.database.get(
                'SELECT count(*) as count FROM `transaction` where is_parent = 1',
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row.count);
                }
            );
        });
    }

    getTransactionByOffset(offset) {
        return new Promise(resolve => {
            this.database.get(
                'SELECT * FROM `transaction` LIMIT 1 OFFSET ' + offset,
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row);
                }
            );
        });
    }

    getStableTransactionsCount() {
        return new Promise((resolve, reject) => {
            this.database.get(
                'SELECT count(*) as count FROM `transaction` where is_stable = 1',
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row.count);
                }
            );
        });
    }

    getPendingTransactionsCount() {
        return new Promise((resolve, reject) => {
            this.database.get(
                'SELECT count(*) as count FROM `transaction` where is_stable = 0',
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row.count);
                }
            );
        });
    }

    getInputsCount() {
        return new Promise((resolve, reject) => {
            this.database.get(
                'SELECT count(*) as count FROM transaction_input',
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row.count);
                }
            );
        });
    }

    getOutputsCount() {
        return new Promise((resolve, reject) => {
            this.database.get(
                'SELECT count(*) as count FROM transaction_output',
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row.count);
                }
            );
        });
    }

    getOutput(outputTransactionID, outputPosition) {
        return new Promise((resolve, reject) => {
            this.database.get('SELECT * FROM transaction_output where transaction_id = ? and output_position = ?', [
                    outputTransactionID,
                    outputPosition
                ],
                (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row);
                }
            );
        });
    }

    getTransactionParentDate(transactionID) {
        return new Promise((resolve, reject) => {
            this.database.get('SELECT transaction_date FROM transaction_parent INNER JOIN `transaction` on transaction_parent.transaction_id_child = `transaction`.transaction_id ' +
                              'WHERE transaction_id_parent = ? AND NOT ' + hasUnboundSignerSQL('`transaction`.transaction_id'),
                [transactionID], (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }
                    resolve(row ? row.transaction_date : null);
                }
            );
        });
    }

    getTransaction(transactionID, shardID) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT * FROM `transaction`', {
                transaction_id: transactionID,
                shard_id      : shardID
            });
            this.database.get(sql, parameters, (err, row) => {
                    if (err) {
                        return reject(err);
                    }

                    if (row) {
                        row.transaction_date = new Date(row.transaction_date * 1000);
                    }

                    resolve(row);
                }
            );
        });
    }

    getTransactionExtended(where) {
        return new Promise((resolve, reject) => {
            const {
                      sql,
                      parameters
                  } = Database.buildQuery('SELECT `transaction`.*, ' +
                                          'TS.address_base, TS.signature, TS.status AS signature_status, TS.create_date AS signature_create_date, ' +
                                          'TIN.input_position, TIN.output_transaction_id AS input_output_transaction_id, TIN.output_shard_id AS input_output_shard_id, TIN.output_position AS input_output_position, TIN.output_transaction_date AS input_output_transaction_date, TIN.double_spend_date AS input_double_spend_date, TIN.is_double_spend AS input_is_double_spend, TIN.address AS input_address, TIN.address_key_identifier as input_address_key_identifier, TIN.status AS input_status, TIN.create_date AS input_create_date, ' +
                                          'TOUT.output_position, TOUT.address AS output_address, TOUT.address_key_identifier AS output_address_key_identifier, TOUT.amount, TOUT.stable_date AS output_stable_date, TOUT.is_stable AS output_is_stable, TOUT.spent_date, TOUT.is_spent, TOUT.double_spend_date AS output_double_spend_date, TOUT.is_double_spend AS output_is_double_spend, TOUT.status AS output_status, TOUT.create_date AS output_create_date, ' +
                                          'TOUTA.attribute_type_id AS output_attribute_type_id, TOUTA.value AS output_attribute_value, TOUTA.status AS output_attribute_status, TOUTA.create_date AS output_attribute_create_date, ' +
                                          'TPP.transaction_id_parent, TPP.transaction_id_child, TPP.shard_id AS shard_id_child, TPP.status AS transaction_parent_status, TPP.create_date AS transaction_parent_create_date ' +
                                          'FROM `transaction` INNER JOIN transaction_signature AS TS ON `transaction`.transaction_id = TS.transaction_id ' +
                                          'INNER JOIN transaction_input AS TIN ON `transaction`.transaction_id = TIN.transaction_id ' +
                                          'INNER JOIN transaction_output AS TOUT ON `transaction`.transaction_id = TOUT.transaction_id ' +
                                          'LEFT JOIN transaction_output_attribute AS TOUTA ON `transaction`.transaction_id = TOUTA.transaction_id ' +
                                          'LEFT JOIN transaction_parent AS TPP ON `transaction`.transaction_id = TPP.transaction_id_child ', where);
            this.database.all(sql, parameters, (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }

                    rows.forEach(row => row.transaction_date = new Date(row.transaction_date * 1000));
                    resolve(rows);
                }
            );
        });
    }

    listTransactions(where, orderBy, limit, shardID, offset) {
        return new Promise((resolve, reject) => {
            let {
                    sql,
                    parameters
                } = Database.buildQuery('SELECT * FROM `transaction`', where, orderBy, limit, shardID, offset);
            this.database.all(
                sql,
                parameters, (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }

                    if (rows) {
                        _.map(rows, row => row.transaction_date = new Date(row.transaction_date * 1000));
                    }

                    resolve(rows);
                }
            );
        });
    }

    listTransactionsWithKeyIdentifier(keyIdentifier, where, orderBy, limit, shardID, offset) {
        if (!keyIdentifier) {
            return Promise.resolve([]);
        }

        where['address_key_identifier'] = keyIdentifier;

        return new Promise((resolve, reject) => {
            const {
                    sql: sqlInput,
                    parameters: parametersInput
                } = Database.buildQuery('SELECT DISTINCT `transaction`.* FROM  transaction_input LEFT JOIN `transaction` USING (transaction_id)', where, orderBy, limit);

            const {
                    sql: sqlOutput,
                    parameters: parametersOutput
                } = Database.buildQuery('SELECT DISTINCT `transaction`.* FROM  transaction_output LEFT JOIN `transaction` USING (transaction_id)', where, orderBy, limit);

            const {
                      sql,
                      parameters: parametersUnion
                  } = Database.buildQuery(`SELECT * FROM (${sqlInput}) UNION SELECT * FROM (${sqlOutput})`, undefined, orderBy, limit, undefined, offset);


            const parameters = [...parametersInput, ...parametersOutput, ...parametersUnion];
            this.database.all(
                sql,
                parameters, (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }

                    if (rows) {
                        _.map(rows, row => row.transaction_date = new Date(row.transaction_date * 1000));
                    }

                    resolve(rows);
                }
            );
        });
    }

    listTransactionOutputAttributes(where) {
        return new Promise((resolve, reject) => {
            let {
                    sql,
                    parameters
                } = Database.buildQuery('SELECT * FROM `transaction_output_attribute`', where);
            this.database.all(
                sql,
                parameters, (err, rows) => {
                    if (err) {
                        console.log(err);
                        return reject(err);
                    }

                    resolve(rows);
                }
            );
        });
    }

    hasTransaction(transactionID) {
        return cache.getCachedIfPresent(this._getCacheStoreName(), 'transaction_exists_' + transactionID, () => new Promise((resolve, reject) => {
            this.database.get('SELECT EXISTS(select transaction_id from `transaction` where transaction_id = ?) as transaction_exists',
                [transactionID], (err, row) => {
                    if (err) {
                        console.log(err);
                        return reject();
                    }
                    resolve(row.transaction_exists === 1);
                });
        }));
    }

    _readPruneBatch(before, limit, after) {
        return this._allRows(`SELECT transaction_id, shard_id, transaction_date, rowid AS row_cursor
                              FROM \`transaction\` WHERE transaction_date < ?
                              ${after ? 'AND (transaction_date, rowid) > (?, ?)' : ''}
                              ORDER BY transaction_date, rowid LIMIT ?`,
            after ? [before, after.transaction_date, after.row_cursor, limit] : [before, limit]);
    }

    async pruneShardZero(keyIdentifierSet) {
        const before = moment().subtract(config.TRANSACTION_PRUNE_AGE_MIN, 'minute').unix();
        const limit = Number(config.TRANSACTION_PRUNE_COUNT);
        const transactionList = await this._readPruneBatch(before, limit, this._pruneCursor);
        // Retained or damaged records must not permanently occupy the first batch.
        this._pruneCursor = transactionList.length === limit ? transactionList[limit - 1] : undefined;
        for (const {transaction_id: id, shard_id: shardID} of transactionList) {
            if (shardID === 'AyAC3kjLtjM4vktAJ5Xq6mbXKjzEqXoSsmGhhgjnkXUvjtF2M') { // inactive shard
                continue;
            }
            try {
                await this._pruneShardZeroTransaction(id, shardID, keyIdentifierSet);
            }
            catch (error) {
                console.error('[transaction-prune] could not prune transaction', id, error);
            }
        }
    }

    async _pruneShardZeroTransaction(id, shardID, keyIdentifierSet) {
        // Only a missing header permits creating a copy. Failed or incomplete
        // reads must leave both shards untouched.
        let unavailable = false;
        const defer = () => unavailable = true;
        const read = repository => repository.getTransactionObjectFromDB(id, {
            readOnly               : true,
            onMissingSignatures    : defer,
            onIncompleteTransaction: defer,
            onReadError            : defer
        });
        // Shard writes also copy the raw address, whose suffix is otherwise
        // reconstructed from the separate key identifier column for hashing.
        const inconsistentAddress = row => row.address !== row.address_base + row.address_version + row.address_key_identifier;
        const verify = (repository, stored) => {
            const transaction = walletUtils.normalizeStoredTransaction(repository, stored, id);
            if (!transaction || transaction.shard_id !== shardID || walletUtils.hasDisputedTransactionStatus(stored) ||
                stored.transaction_input_list.some(inconsistentAddress) || stored.transaction_output_list.some(inconsistentAddress)) {
                return null;
            }
            return transaction;
        };

        const source = await read(this);
        const transaction = verify(this, source);
        if (!transaction) {
            return;
        }
        const touchesWallet = wallet.transactionHasKeyIdentifier(transaction, keyIdentifierSet);
        if (!database.getShard(shardID)) {
            if (!touchesWallet) {
                await this.deleteTransaction(id, {strict: true});
            }
            return;
        }

        const destination = database.getRepository('transaction', shardID);
        if (!destination || destination === this) {
            return;
        }
        let copy = await read(destination);
        if (!copy && !unavailable) {
            await destination.addTransactionFromShardObject(source, touchesWallet);
            // The writer caches its argument. Only the persisted rows can
            // establish that the copy succeeded.
            destination.clearTransactionObjectCache(id);
            copy = await read(destination);
        }
        if (!unavailable && _.isEqual(verify(destination, copy), transaction)) {
            // Mark the handoff after the copy is durable and before removing
            // the source, so a concurrent cross-database read can retry.
            destination._pruneRevision = Symbol();
            await this.deleteTransaction(id, {strict: true});
        }
    }

    isSameTransactionObject(transaction, transactionOther) {
        const unboundAddresses = record => _.sortBy(_.filter(record?.transaction_signature_list, {status: UNBOUND_SIGNER_STATUS})
            .map(signer => signer.address_base));
        if (!_.isEqual(unboundAddresses(transaction), unboundAddresses(transactionOther))) {
            return false;
        }
        transaction      = this.normalizeTransactionObject(transaction, {includeUnboundSigners: true});
        transactionOther = this.normalizeTransactionObject(transactionOther, {includeUnboundSigners: true});
        return !!transaction && _.isEqual(transaction, transactionOther);
    }

    deleteTransactions(transactions) {
        return new Promise((resolve) => {
            console.log('[Database] ', transactions.length, ' transactions will be pruned');

            if (transactions.length === 0) {
                return resolve();
            }

            _.each(transactions, transaction => this.clearTransactionObjectCache(transaction.transaction_id));

            this.database.serialize(() => {
                this.database.run('DELETE FROM transaction_input WHERE transaction_id IN  ( ' + transactions.map(() => '?').join(',') + ' )', transactions, (err) => {
                    err && console.log('[Database] Failed pruning inputs. [message] ', err);
                });
                this.database.run('DELETE FROM transaction_output WHERE transaction_id IN  ( ' + transactions.map(() => '?').join(',') + ' )', transactions, (err) => {
                    err && console.log('[Database] Failed pruning outputs. [message] ', err);
                });
                this.database.run('DELETE FROM transaction_output_attribute WHERE transaction_id IN  ( ' + transactions.map(() => '?').join(',') + ' )', transactions, (err) => {
                    err && console.log('[Database] Failed output attribute. [message] ', err);
                });
                this.database.run('DELETE FROM transaction_signature WHERE transaction_id IN  ( ' + transactions.map(() => '?').join(',') + ' )', transactions, (err) => {
                    err && console.log('[Database] Failed pruning signatures. [message] ', err);
                });
                this.database.run('DELETE FROM transaction_parent WHERE transaction_id_child IN  ( ' + transactions.map(() => '?').join(',') + ' )', transactions, (err) => {
                    err && console.log('[Database] Failed pruning parents. [message] ', err);
                });
                this.database.run('DELETE FROM `transaction` WHERE transaction_id IN  ( ' + transactions.map(() => '?').join(',') + ' )', transactions, (err) => {
                    err && console.log('[Database] Failed pruning transactions. [message] ', err);
                    resolve();
                });
            });
        });
    }

    async deleteTransaction(transactionID, {strict = false} = {}) {
        const rowsByTable = [
            ['transaction_input', 'transaction_id'],
            ['transaction_output', 'transaction_id'],
            ['transaction_output_attribute', 'transaction_id'],
            ['transaction_signature', 'transaction_id'],
            ['transaction_parent', 'transaction_id_child'],
            ['`transaction`', 'transaction_id']
        ];

        this.clearTransactionObjectCache(transactionID);
        try {
            if (strict) {
                const statements = rowsByTable.map(([table, column]) => ({
                    sql: `DELETE FROM ${table} WHERE ${column} = ?`, parameters: [transactionID]
                }));
                if (this.database.runTransaction) {
                    await this.database.runTransaction(statements);
                }
                else {
                    await runTransaction(this.database, statements);
                }
                return;
            }
            for (const [table, column] of rowsByTable) {
                await new Promise(resolve => {
                    this.database.run(`DELETE FROM ${table} WHERE ${column} = ?`, [transactionID], error => {
                        if (error) {
                            console.log('[Database] failed deleting transaction rows', transactionID, table, error);
                        }
                        resolve();
                    });
                });
            }
        }
        finally {
            this.clearTransactionObjectCache(transactionID);
        }
    }

    timeoutTransaction(transactionID) {
        return new Promise((resolve, reject) => {
            mutex.lock(['transaction' + (this.database.shardID ? '_' + this.database.shardID : '')], unlock => {
                if (true) { //TODO: enable transaction timeout
                    unlock();
                    return resolve();
                }

                this.database.run('BEGIN TRANSACTION', function(err) {
                    if (err) {
                        reject(err);
                        return unlock();
                    }

                    this.database.run('DELETE FROM transaction_input WHERE transaction_id = ?', transactionID, (err) => {
                        err && console.log('[Database] Failed timeout input. [message] ', err);
                        this.database.run('DELETE FROM transaction_output WHERE transaction_id = ?', transactionID, (err) => {
                            err && console.log('[Database] Failed timeout output. [message] ', err);
                            this.database.run('DELETE FROM transaction_signature WHERE transaction_id = ?', transactionID, (err) => {
                                err && console.log('[Database] Failed timeout signature. [message] ', err);
                                this.database.run('UPDATE `transaction` SET timeout_date=CAST(strftime(\'%s\',\'now\') AS INTEGER), is_timeout = 1, stable_date=CAST(strftime(\'%s\',\'now\') AS INTEGER), is_stable = 1 WHERE transaction_id = ?', transactionID, (err) => {
                                    err && console.log('[Database] Failed timeout transaction. [message] ', err);
                                    this.database.run('COMMIT', (err) => {
                                        err && console.log('[Database] Failed commiting transaction. [message] ', err);
                                        resolve();
                                        unlock();
                                    });
                                });
                            });
                        });
                    });
                });
            });
        });
    }

    _readSpendQueueRows(sql, parameters) {
        return this._allRows(sql, parameters, {background: true});
    }

    async getSpendQueueEnd(source, walletKey) {
        if (source === 'wallet') {
            if (!walletKey) return undefined;
            const [last] = await this._readSpendQueueRows(`
                SELECT rowid AS cursor, create_date AS cursor_date,
                       (SELECT max(rowid) FROM transaction_output) AS max_cursor
                FROM transaction_output INDEXED BY idx_transaction_output_address_key_identifier_create_date
                WHERE address_key_identifier = ?
                ORDER BY create_date DESC, rowid DESC LIMIT 1`, [walletKey]);
            return last;
        }

        const table = source === 'inputs' ? 'transaction_input' : 'transaction_output';
        const [last] = await this._readSpendQueueRows(`SELECT rowid AS cursor FROM ${table} ORDER BY rowid DESC LIMIT 1`, []);
        return last;
    }

    _readOutputSpendQueuePage(index, where, orderBy, parameters, limit, walletOnly = false) {
        // Walk the cursor index once, including rejected rows so the next
        // page advances. Only a potential queue entry needs a header read.
        return this._readSpendQueueRows(`
            SELECT o.rowid AS cursor, o.create_date AS cursor_date, o.transaction_id,
                   o.shard_id, o.output_position, o.address_key_identifier,
                   CASE WHEN o.is_spent = 0 AND o.is_double_spend = 0 ${walletOnly ? 'AND o.is_stable = 1' : ''}
                        THEN (SELECT t.status <> 3 FROM \`transaction\` t WHERE t.transaction_id = o.transaction_id)
                        ELSE 0 END AS eligible
            FROM transaction_output AS o ${index}
            WHERE ${where}
            ORDER BY ${orderBy} LIMIT ?`, [...parameters, limit]);
    }

    async getWalletSpendQueuePage(walletKey, after, end, limit) {
        if (!walletKey) return [];
        const index = 'INDEXED BY idx_transaction_output_address_key_identifier_create_date';
        const keyFilter = 'o.address_key_identifier = ?';
        let rows = [];
        if (after) {
            // Seeking within a timestamp avoids revisiting its earlier rowids
            // when many outputs were created in the same second.
            rows = await this._readOutputSpendQueuePage(index,
                `${keyFilter} AND o.create_date = ? AND o.rowid > ? AND o.rowid <= ?`,
                'o.rowid', [walletKey, after.cursor_date, after.cursor,
                    after.cursor_date === end.cursor_date ? end.cursor : end.max_cursor], limit, true);
            if (rows.length === limit || after.cursor_date === end.cursor_date) return rows;
        }
        const lowerBound = after ? ' AND o.create_date > ?' : '';
        const later = await this._readOutputSpendQueuePage(index,
            `${keyFilter}${lowerBound} AND o.create_date <= ? AND o.rowid <= ?
             AND (o.create_date < ? OR o.rowid <= ?)`,
            'o.create_date, o.rowid', [walletKey, ...(after ? [after.cursor_date] : []),
                end.cursor_date, end.max_cursor, end.cursor_date, end.cursor], limit - rows.length, true);
        return rows.concat(later);
    }

    getSpendQueuePage(source, after, end, limit) {
        const range = after ? 'o.rowid > ? AND o.rowid <= ?' : 'o.rowid <= ?';
        const parameters = after ? [after.cursor, end.cursor] : [end.cursor];
        if (source !== 'inputs') {
            // Drive the join from a physical page without a ledger-wide sort.
            return this._readOutputSpendQueuePage('NOT INDEXED', range, 'o.rowid', parameters, limit);
        }
        return this._readSpendQueueRows(`
            SELECT o.rowid AS cursor,
                   CASE WHEN NOT EXISTS (SELECT 1 FROM \`transaction\` AS t WHERE t.transaction_id = o.output_transaction_id)
                        THEN o.output_transaction_id END AS missing_transaction_id
            FROM transaction_input AS o
            WHERE ${range} ORDER BY o.rowid LIMIT ?`, [...parameters, limit]);
    }

    expireTransactions(expireTime, addressKeyIdentifierList) {
        if (!addressKeyIdentifierList || addressKeyIdentifierList.length === 0) {
            return Promise.reject();
        }

        return database.applyShards((shardID) => {
            return database.getRepository('transaction', shardID).expireTransactionsOnShard(expireTime, addressKeyIdentifierList);
        });
    }

    expireTransactionsOnShard(expireTime, addressKeyIdentifierList) {

        return new Promise((resolve, reject) => {
            if (!config.EXTERNAL_API_NOTIFICATION) {
                this.database.exec(`DROP TABLE IF EXISTS transaction_expired;
                    CREATE
                        TEMPORARY TABLE transaction_expired AS
                    WITH expired AS (SELECT t.transaction_id
                                     FROM 'transaction' t
                                     WHERE t.transaction_date <= ${expireTime}
                                       AND t.status = 1 AND t.is_stable = 1 AND t.create_date <= ${expireTime}
                                       AND NOT EXISTS
                                           (SELECT o.transaction_id
                                            FROM transaction_output o
                                            WHERE is_stable = 0
                                              AND o.address_key_identifier IN
                                                  (${addressKeyIdentifierList.map(k => `"${k}"`).join(',')})
                                              AND o.transaction_id = t.transaction_id)
                                       AND NOT EXISTS
                                           (SELECT o.transaction_id
                                            FROM transaction_input i
                                            INNER JOIN transaction_output o
                                            ON i.transaction_id = t.transaction_id AND o.transaction_id = t.transaction_id
                                            WHERE is_stable = 0
                                                AND +i.address_key_identifier IN
                                                  (${addressKeyIdentifierList.map(k => `"${k}"`).join(',')}))
                                     LIMIT 1000)
                    SELECT *
                    FROM expired;
                    UPDATE transaction_output
                    set status = 2
                    WHERE transaction_id IN
                          (SELECT transaction_id FROM transaction_expired);
                    UPDATE transaction_input
                    set status = 2
                    WHERE transaction_id IN
                          (SELECT transaction_id FROM transaction_expired);
                    UPDATE 'transaction'
                    set status = 2
                    WHERE transaction_id IN
                        (SELECT transaction_id FROM transaction_expired);
                    DROP TABLE IF EXISTS transaction_expired;`, err => {
                        if (err) {
                            console.log('[Database] Failed updating transactions to expired. [message] ', err);
                            reject(err);
                        }
                        else {
                            resolve();
                        }
                    });
            } else {
                this.database.all(`SELECT t.transaction_id
                                     FROM 'transaction' t
                                     WHERE t.transaction_date <= ?1
                                       AND t.status = 1 AND t.is_stable = 1 AND t.create_date <= ?1
                                       AND NOT EXISTS
                                           (SELECT o.transaction_id
                                            FROM transaction_output o
                                            WHERE is_stable = 0
                                              AND o.address_key_identifier IN
                                                  (${addressKeyIdentifierList.map((_, idx) => `?${idx + 2}`).join(',')})
                                              AND o.transaction_id = t.transaction_id)
                                       AND NOT EXISTS
                                           (SELECT o.transaction_id
                                            FROM transaction_input i
                                            INNER JOIN transaction_output o
                                            ON i.transaction_id = t.transaction_id AND o.transaction_id = t.transaction_id
                                            WHERE is_stable = 0
                                                AND +i.address_key_identifier IN
                                                  (${addressKeyIdentifierList.map((_, idx) => `?${idx + 2}`).join(',')}))
                                     LIMIT 1000`,
                    [expireTime, ...addressKeyIdentifierList], (err, transactionList) => {
                        if (err) {
                            return reject(err);
                        }

                        this.database.all(`SELECT o.transaction_id
                                            FROM transaction_output o
                                            INNER JOIN 'transaction' t USING (transaction_id)
                                            WHERE o.address_key_identifier IN
                                                  (${addressKeyIdentifierList.map((_, idx) => `?${idx + 1}`).join(',')})
                                              AND t.transaction_id IN (${transactionList.map((_, idx) => `?${idx + addressKeyIdentifierList.length + 1}`).join(',')})
                                              AND t.version NOT LIKE '%b%'`,
                            [...addressKeyIdentifierList, ...transactionList.map(transaction => transaction.transaction_id)], (err, walletTransactionList) => {
                                if (err) {
                                    return reject(err);
                                }
                                _.each(walletTransactionList, transaction => wallet.notifyExternalAPI(transaction, 'transaction_hibernate'));

                                this.database.exec(`
                                    UPDATE transaction_output
                                    set status = 2
                                    WHERE transaction_id IN
                                          (${transactionList.map(t => `"${t.transaction_id}"`).join(',')});
                                    UPDATE transaction_input
                                    set status = 2
                                    WHERE transaction_id IN
                                          (${transactionList.map(t => `"${t.transaction_id}"`).join(',')});
                                    UPDATE 'transaction'
                                    set status = 2
                                    WHERE transaction_id IN
                                        (${transactionList.map(t => `"${t.transaction_id}"`).join(',')});
                                        `,
                                    (err) => {
                                        if (err) {
                                            console.log('[Database] Failed updating transactions to expired. [message] ', err);
                                            reject(err);
                                        }
                                        else {
                                            resolve();
                                        }
                                    });
                            });
                    });
            }
        });
    }

    async checkup() {
        const pageSize = 64;
        const writeSize = 16;
        const outputFlags = 'o.is_stable = 1 AND o.status <> 3 AND o.is_spent = 1';
        const sameOutput = 'i.output_transaction_id = o.transaction_id AND i.output_position = o.output_position';
        try {
            // LIMIT on distinct source IDs can consume an unbounded number of
            // duplicate spends. Page physical inputs using the index's rowid
            // tiebreaker. Two seeks avoid rescanning the start of a large tie.
            const index = 'idx_transaction_input_status_output_transaction_id';
            const [indexed] = await this._allRows("SELECT 1 FROM sqlite_master WHERE type = 'index' AND name = ?", [index]);
            const source = 'SELECT output_transaction_id AS id, output_position AS pos, rowid AS r, status FROM transaction_input';
            const invalid = `${source} INDEXED BY ${index} WHERE status = 3 AND output_transaction_id`;
            const [last] = await this._allRows(indexed ?
                `${invalid} IS NOT NULL ORDER BY id DESC, r DESC LIMIT 1` : `${source} ORDER BY r DESC LIMIT 1`, []);
            if (!last) {
                return;
            }

            const throughLast = '(output_transaction_id, rowid) <= (?, ?)';
            let after;
            while (true) {
                // Older databases without the status index must also yield,
                // even if there are no invalid inputs in a long rowid range.
                const page = !indexed ? `${source} WHERE rowid > ? AND rowid <= ? ORDER BY r LIMIT ?` :
                             !after ? `${invalid} IS NOT NULL AND ${throughLast} ORDER BY id, r LIMIT ?` :
                             `${invalid} = ? AND rowid > ? AND ${throughLast}
                              UNION ALL ${invalid} > ? AND ${throughLast} ORDER BY id, r LIMIT ?`;
                const bindings = !indexed ? [after?.r ?? 0, last.r, pageSize] :
                                 !after ? [last.id, last.r, pageSize] :
                                 [after.id, after.r, last.id, last.r, after.id, last.id, last.r, pageSize];
                // Probe only the output position named by the invalid input.
                // Inspect a bounded prefix of its spenders and nominate the
                // earliest row once. A later live spend still vetoes the UPDATE.
                const rows = await this._allRows(`
                    SELECT MAX(checkup.id) AS id, MAX(checkup.r) AS r, JSON_GROUP_ARRAY(checkup.pos) FILTER (
                        WHERE checkup.status = 3 AND EXISTS (
                            SELECT 1 FROM transaction_output o
                            WHERE o.transaction_id = checkup.id AND o.output_position = checkup.pos AND ${outputFlags}
                              AND checkup.r = (
                                  SELECT MIN(spender.r) FROM (
                                      SELECT i.rowid AS r, i.status FROM transaction_input i
                                      WHERE ${sameOutput} ORDER BY i.rowid LIMIT 8
                                  ) AS spender HAVING MIN(spender.status = 3)
                              )
                        )
                    ) AS candidates
                    FROM (${page}) AS checkup GROUP BY checkup.id ORDER BY checkup.id`, bindings, {background: true});
                if (!rows.length) {
                    break;
                }
                const repairs = rows.flatMap(row => JSON.parse(row.candidates).map(pos => [row.id, pos]));
                // Preserve transaction-wide repair. Recheck the exact output
                // and all current spenders atomically before freeing siblings.
                for (const batch of _.chunk(repairs, writeSize)) {
                    await new Promise((resolve, reject) => {
                        this.database.run(`
                            UPDATE transaction_output AS checkup SET is_spent = 0
                            WHERE is_spent = 1 AND transaction_id IN (
                                SELECT o.transaction_id FROM JSON_EACH(?) candidate CROSS JOIN transaction_output o
                                WHERE o.transaction_id = JSON_EXTRACT(candidate.value, '$[0]')
                                  AND o.output_position = JSON_EXTRACT(candidate.value, '$[1]')
                                  AND ${outputFlags}
                                  AND EXISTS (SELECT 1 FROM transaction_input i WHERE ${sameOutput} AND i.status = 3)
                                  AND NOT EXISTS (SELECT 1 FROM transaction_input i WHERE ${sameOutput} AND i.status <> 3)
                            )`, [JSON.stringify(batch)], error => error ? reject(error) : resolve());
                    });
                }
                after = indexed ? rows[rows.length - 1] : _.maxBy(rows, 'r');
                if (after.r === last.r) {
                    break;
                }
                await new Promise(resolve => setImmediate(resolve));
            }
        }
        catch (error) {
            // The startup sequence treats checkup as best effort.
            console.error('[Database] transaction checkup failed', error);
        }
    }

    /**
     * cloud sync: the ids of this shard's hibernated transactions (status
     * 2) after the cursor (a transaction id; '' from the first), in id
     * order, at most limit
     */
    listHibernatedTransactionID(cursor, limit) {
        return new Promise((resolve, reject) => {
            this.database.all('SELECT transaction_id FROM `transaction` WHERE status = 2 AND transaction_id > ? ORDER BY transaction_id LIMIT ?',
                [cursor || '', limit], (err, rows) => err ? reject(err) : resolve(rows.map(row => row.transaction_id)));
        });
    }

    // The schemas a ledger audit page reads. MySQL names its own.
    _ledgerAuditSchemas(withShardZero) {
        return {own: 'main.', zero: withShardZero ? 'shard_zero.' : null};
    }

    /**
     * a page of the ledger audit (core/wallet/ledger-audit.js): the inputs
     * that spend outputs of the source transactions after the cursor ('' to
     * start), read in background. withShardZero adds the spends in shard
     * zero, for a shard that reaches it. Changes nothing.
     * @return {Promise<{next: string|null, conflicts: Array, misdated: Array}>}
     * next is the cursor of the next page, null after the last one
     */
    async auditSpendPage(cursor, pageSize, withShardZero = false) {
        const after = cursor || '';
        const sql = ledgerAuditSQL(this._ledgerAuditSchemas(withShardZero), pageSize);
        const [edge] = await this._allRows(sql.boundary, [after], {background: true});
        const next = edge?.output_transaction_id ?? null;
        const read = ({sql: text, repeat}) => {
            const bounds = next === null ? [after] : [after, next];
            return this._allRows(text, Array.from({length: repeat}, () => bounds).flat(), {background: true});
        };
        const conflicts = await read(sql.conflicts(next !== null));
        const misdated = await read(sql.misdated(next !== null));
        return {
            next,
            conflicts: conflicts.map(row => ({
                output_transaction_id: row.output_transaction_id,
                output_position      : Number(row.output_position),
                transaction_id_list  : String(row.spender_list).split(',').sort()
            })),
            misdated: misdated.map(row => ({
                ...row,
                output_position        : Number(row.output_position),
                output_transaction_date: Number(row.output_transaction_date),
                source_transaction_date: Number(row.source_transaction_date)
            }))
        };
    }
}
