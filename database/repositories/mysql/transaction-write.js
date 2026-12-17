// The transaction repository's writing methods on MySQL (the
// transaction-write lane). mysql/transaction.js applies this to the SQLite
// repository, so each method written here takes the place of the one it
// inherits.
import _ from 'lodash';
import ntp from '../../../core/ntp';
import eventBus from '../../../core/event-bus';
import backlogMetrics from '../../../core/backlog-metrics';
import genesisConfig from '../../../core/genesis/genesis-config';
import config from '../../../core/config/config';
import console from '../../../core/console';
import wallet from '../../../core/wallet/wallet';
import walletUtils, {UNBOUND_SIGNER_STATUS} from '../../../core/wallet/wallet-utils';
import database from '../../database';
import ledgerLock from '../../mysql/ledger-lock';

// what the stores share and a writer of the whole ledger holds alone
// (database/mysql/ledger-lock.js)
const LEDGER_KEY = 'ledger';
// a store the server ended to undo a deadlock (or a lock it waited too long
// for) is sent again, up to this many times in all
const STORE_TRIES = 3;
const RETRIED     = new Set(['ER_LOCK_DEADLOCK', 'ER_LOCK_WAIT_TIMEOUT']);

const addressOf = item => item.address_base + item.address_version + item.address_key_identifier;
// a date SQLite is given as it is (a Date binds as its milliseconds)
const number    = value => value instanceof Date ? value.getTime() : value;

export default Base => class TransactionWriteMysql extends Base {

    /**
     * the node's ledger databases, shard zero's (the main one) first
     */
    _getLedgerDatabaseNames() {
        return database.applyShards(shardID => {
            const repository = database.getRepository('transaction', shardID);
            return Promise.resolve(repository && repository.database && repository.database.databaseName);
        }).then(names => _.uniq(names.filter(name => typeof name === 'string')));
    }

    /**
     * the ledger lock of a store, asked for at once so stores start in the
     * order they came: the transaction held alone, and its parents (a
     * parent's parent date is its last stored child's, as develop's one at a
     * time gives); the ledger and the transactions it spends from shared
     */
    _lockStore(transaction) {
        const parents = _.uniq(transaction.transaction_parent_list);
        const spent   = _.uniq(transaction.transaction_input_list.map(input => input.output_transaction_id))
                         .filter(transactionID => transactionID && transactionID !== transaction.transaction_id);
        return ledgerLock.acquire({
            exclusive: ['transaction:' + transaction.transaction_id, ...parents.map(transactionID => 'transaction:' + transactionID)],
            shared   : [LEDGER_KEY, ...spent.map(transactionID => 'transaction:' + transactionID)]
        });
    }

    _lockTransactionForRecovery(transactionID) {
        return ledgerLock.acquire({exclusive: ['transaction:' + transactionID], shared: [LEDGER_KEY]});
    }

    /**
     * one CALL transaction_store, sent again when the server ended it for a
     * deadlock or a lock wait
     */
    async _callStore(stored, copied) {
        stored.ledger_databases = await this._getLedgerDatabaseNames();
        const json              = JSON.stringify(stored);
        for (let tries = 1; ; tries++) {
            try {
                return await this.database.call('transaction_store', [json, copied ? 1 : 0]);
            }
            catch (err) {
                if (tries >= STORE_TRIES || !RETRIED.has(err && err.code)) {
                    throw err;
                }
            }
        }
    }

    /**
     * stores a transaction the node received or made, as develop's
     * addTransactionFromObject does on SQLite, with one CALL of the procedure
     * transaction_store (scripts/mysql/procedures/transaction.sql), in one
     * database transaction: its rows, its parents' parent date, the spent
     * mark of the outputs it spends and its new addresses. Stores run at
     * once: one waits only for a store of a transaction it spends from or
     * names as a parent, and for a store of another child of one of its
     * parents (a parent's parent date is its last stored child's, as on
     * develop).
     */
    async addTransactionFromObject(transaction, isWalletTransaction) {
        const locked = this._lockStore(transaction);

        const cachedTransaction   = _.cloneDeep(transaction);
        const unboundSigners      = new Set(transaction.transaction_signature_list.filter(signer => !walletUtils.isValidTransactionSignerKey(signer)));
        const hasInvalidSignerKey = unboundSigners.size > 0;
        const transactionDate     = Math.floor(new Date(transaction.transaction_date).getTime() / 1000);
        let status;
        if (!isWalletTransaction) {
            const expireDate = ntp.now().getTime() - config.TRANSACTION_OUTPUT_EXPIRE_OLDER_THAN * 60 * 1000;
            status           = Math.round(expireDate / 1000) < transactionDate ? 1 : 2;
        }
        else {
            status = 1;
        }
        const rowCreateDate = Math.floor(Date.now() / 1000);
        const signerKeys    = [];
        const stored        = {
            transaction_id                   : transaction.transaction_id,
            shard_id                         : transaction.shard_id,
            payload_hash                     : transaction.payload_hash,
            version                          : transaction.version,
            node_id_origin                   : transaction.node_id_origin,
            node_id_proxy                    : transaction.node_id_proxy,
            transaction_date                 : transactionDate,
            // null: read from the ledger by the procedure
            parent_date                      : null,
            stable_date                      : null,
            timeout_date                     : null,
            status,
            create_date                      : Math.floor(ntp.now().getTime() / 1000),
            transaction_parent_list          : _.uniq(transaction.transaction_parent_list).sort(),
            // the rows other stores write too, named in one order by all of them
            transaction_input_list           : _.sortBy(transaction.transaction_input_list.map((input, idx) => {
                cachedTransaction.transaction_input_list[idx].address = addressOf(input);
                return {
                    input_position         : input.input_position,
                    address                : addressOf(input),
                    address_base           : input.address_base,
                    address_version        : input.address_version,
                    address_key_identifier : input.address_key_identifier,
                    output_transaction_id  : input.output_transaction_id,
                    output_position        : input.output_position,
                    output_transaction_date: number(input.output_transaction_date),
                    output_shard_id        : input.output_shard_id,
                    double_spend_date      : null,
                    status,
                    create_date            : rowCreateDate
                };
            }), ['output_transaction_id', 'output_position']),
            transaction_output_list          : transaction.transaction_output_list.map((output, idx) => {
                cachedTransaction.transaction_output_list[idx].address = addressOf(output);
                return {
                    output_position       : output.output_position,
                    address               : addressOf(output),
                    address_base          : output.address_base,
                    address_version       : output.address_version,
                    address_key_identifier: output.address_key_identifier,
                    amount                : output.amount,
                    // null: read from the ledger by the procedure
                    spent_date            : null,
                    stable_date           : null,
                    double_spend_date     : null,
                    status,
                    create_date           : rowCreateDate
                };
            }),
            transaction_output_attribute_list: _.keys(transaction.transaction_output_attribute || {}).map(attributeType => ({
                attribute_type_id: this.normalizationRepository.get(attributeType),
                value            : JSON.stringify(transaction.transaction_output_attribute[attributeType])
            })),
            transaction_signature_list       : transaction.transaction_signature_list.map((signature, index) => {
                const {address_base: signerAddress, signature: signerSignature, ...signerFields} = signature;
                const signerData         = JSON.stringify(signerFields);
                const unbound            = unboundSigners.has(signature);
                const cachedSigner       = cachedTransaction.transaction_signature_list[index];
                cachedSigner.status      = unbound ? UNBOUND_SIGNER_STATUS : 1;
                cachedSigner.signer_data = signerData;
                if (unbound) {
                    cachedSigner.address_attribute = {key_public: null};
                }
                else {
                    signerKeys.push([signerAddress, signature.address_attribute.key_public]);
                }
                return {
                    address_base: signerAddress,
                    signature   : signerSignature,
                    status      : cachedSigner.status,
                    create_date : rowCreateDate,
                    signer_data : signerData
                };
            }),
            // develop writes neither the parents' parent date nor the spent
            // mark for a transaction with an unbound signer
            ledger_mark                      : hasInvalidSignerKey ? 0 : 1,
            output_spent_date                : Math.floor(ntp.now().getTime() / 1000)
        };

        const release = await locked;
        try {
            const [[{inserted}]] = await this._callStore(stored, false);
            if (inserted && transaction.transaction_id !== genesisConfig.genesis_transaction) {
                backlogMetrics.received();
            }
            // the signers' keys: the address repository checks a key before it
            // replaces one it holds (address.js saveVerifiedAddressPublicKey)
            for (const [signerAddress, publicKey] of signerKeys) {
                await Promise.resolve()
                             .then(() => this.addressRepository.upsertAddressAttribute(signerAddress, 'key_public', publicKey))
                             .catch(err => console.log('[transaction-warn] save signer key error', err));
            }
        }
        catch (err) {
            console.log('[transaction-warn] add transaction error', transaction.transaction_id, err);
            release();
            throw err;
        }
        release();
        console.log('[transaction] transaction added ' + transaction.transaction_id);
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
        return transaction;
    }

    /**
     * stores a transaction copied from another shard, as develop's
     * addTransactionFromShardObject does on SQLite, with one CALL of
     * transaction_store (copied): the rows this shard holds already take the
     * copy's values, its dates are the copy's and no address is written. The
     * outputs it spends are marked spent with its own date.
     */
    async addTransactionFromShardObject(transaction, isWalletTransaction) {
        const locked              = this._lockStore(transaction);
        const cachedTransaction   = transaction;
        transaction               = _.cloneDeep(cachedTransaction);
        const hasInvalidSignerKey = walletUtils.hasUnboundTransactionSigner(transaction);
        const transactionDate     = Math.floor(transaction.transaction_date.getTime() / 1000);
        const stableDate          = transaction.stable_date || transaction.transaction_output_list[0].stable_date;
        // develop: the copy's status once it is stable, else 1 (isWalletTransaction
        // decides nothing there)
        const status              = stableDate ? transaction.status : 1;
        const stored              = {
            transaction_id                   : transaction.transaction_id,
            shard_id                         : transaction.shard_id,
            payload_hash                     : transaction.payload_hash,
            version                          : transaction.version,
            node_id_origin                   : transaction.node_id_origin,
            node_id_proxy                    : transaction.node_id_proxy,
            transaction_date                 : transactionDate,
            parent_date                      : transaction.parent_date,
            stable_date                      : stableDate,
            timeout_date                     : transaction.timeout_date,
            status,
            create_date                      : transaction.create_date,
            transaction_parent_list          : _.uniq(transaction.transaction_parent_list).sort(),
            transaction_input_list           : _.sortBy(transaction.transaction_input_list.map(input => ({
                input_position         : input.input_position,
                address                : input.address,
                address_key_identifier : input.address_key_identifier,
                output_transaction_id  : input.output_transaction_id,
                output_position        : input.output_position,
                output_transaction_date: number(input.output_transaction_date),
                output_shard_id        : input.output_shard_id,
                double_spend_date      : input.double_spend_date,
                status,
                create_date            : input.create_date
            })), ['output_transaction_id', 'output_position']),
            transaction_output_list          : transaction.transaction_output_list.map(output => ({
                output_position       : output.output_position,
                address               : output.address,
                address_key_identifier: output.address_key_identifier,
                amount                : output.amount,
                spent_date            : output.spent_date,
                stable_date           : stableDate,
                double_spend_date     : output.double_spend_date,
                status,
                create_date           : output.create_date
            })),
            transaction_output_attribute_list: _.keys(transaction.transaction_output_attribute || {}).map(attributeType => ({
                attribute_type_id: this.normalizationRepository.get(attributeType),
                value            : JSON.stringify(transaction.transaction_output_attribute[attributeType])
            })),
            transaction_signature_list       : transaction.transaction_signature_list.map(signature => ({
                address_base: signature.address_base,
                signature   : signature.signature,
                status      : signature.status,
                create_date : signature.create_date,
                signer_data : signature.signer_data
            })),
            ledger_mark                      : hasInvalidSignerKey ? 0 : 1,
            output_spent_date                : transactionDate
        };

        const release = await locked;
        try {
            await this._callStore(stored, true);
        }
        catch (err) {
            console.error(err);
            release();
            throw err;
        }
        release();
        cachedTransaction.is_stable = stableDate ? 1 : 0;
        cachedTransaction.status    = status;
        cachedTransaction.transaction_output_list.forEach(output => {
            output.is_stable = cachedTransaction.is_stable;
            output.status    = status;
        });
        this.updateTransactionObjectCache(cachedTransaction);
        return transaction;
    }

    /**
     * an output attribute's shard and value (develop rejects with the
     * error's message)
     */
    updateTransactionOutputAttribute(transactionID, shardID, attributeTypeID, attributeValue) {
        return this.database.query('UPDATE transaction_output_attribute SET shard_id = ?, `value` = ? WHERE transaction_id = ? AND attribute_type_id = ?', [
            shardID,
            attributeValue,
            transactionID,
            attributeTypeID
        ]).then(() => undefined, err => Promise.reject(err.message));
    }

    /**
     * a transaction's parent date, and whether it is a parent
     */
    updateTransactionParentDate(transactionID, parentDate) {
        return this.database.query('UPDATE `transaction` SET parent_date = ?, is_parent = ? WHERE transaction_id = ?', [
            parentDate,
            !!parentDate ? 1 : 0,
            transactionID
        ]).then(() => console.log('Update transaction  ' + transactionID));
    }

    /**
     * an output's spent, double spend and stable dates (a Date sets one, null
     * clears it, undefined leaves it) and its status. async, as each update
     * here: a value that is not a Date rejects, as on SQLite, and never throws
     * out of a caller's callback
     */
    async updateTransactionOutput(transactionID, outputPosition, spentDate, stableDate, doubleSpendDate, status) {
        const set        = [];
        const parameters = [];
        const date       = (column, flag, value) => {
            if (value === null) {
                set.push(`${column} = NULL`, `${flag} = 0`);
            }
            else if (value) {
                set.push(`${column} = ?`, `${flag} = 1`);
                parameters.push(Math.floor(value.getTime() / 1000));
            }
        };
        date('spent_date', 'is_spent', spentDate);
        date('double_spend_date', 'is_double_spend', doubleSpendDate);
        date('stable_date', 'is_stable', stableDate);
        if (status !== undefined) {
            set.push('`status` = ?');
            parameters.push(status);
        }
        parameters.push(transactionID, outputPosition);
        return this.database.query(`UPDATE transaction_output SET ${set.join(', ')} WHERE transaction_id = ? AND output_position = ?`, parameters)
                   .then(() => undefined);
    }

    /**
     * every input of a transaction double spent at a date, or not (null: the
     * date and the mark cleared, as develop: is_double_spend NULL)
     */
    async updateAllTransactionInput(transactionID, doubleSpendDate) {
        const set        = [];
        const parameters = [];
        if (doubleSpendDate === null) {
            set.push('double_spend_date = NULL', 'is_double_spend = NULL');
        }
        else if (doubleSpendDate) {
            set.push('double_spend_date = ?', 'is_double_spend = 1');
            parameters.push(Math.floor(doubleSpendDate.getTime() / 1000));
        }
        parameters.push(transactionID);
        return this.database.query(`UPDATE transaction_input SET ${set.join(', ')} WHERE transaction_id = ?`, parameters)
                   .then(() => undefined);
    }

    /**
     * one input double spent at a date, or not (null), and its status
     */
    async updateTransactionInput(transactionID, inputPosition, doubleSpendDate, status) {
        const set        = [];
        const parameters = [];
        if (doubleSpendDate === null) {
            set.push('double_spend_date = NULL', 'is_double_spend = 0');
        }
        else if (doubleSpendDate) {
            set.push('double_spend_date = ?', 'is_double_spend = 1');
            parameters.push(Math.floor(doubleSpendDate.getTime() / 1000));
        }
        if (status !== undefined) {
            set.push('`status` = ?');
            parameters.push(status);
        }
        parameters.push(transactionID, inputPosition);
        return this.database.query(`UPDATE transaction_input SET ${set.join(', ')} WHERE transaction_id = ? AND input_position = ?`, parameters)
                   .then(() => undefined);
    }

    /**
     * every output of a transaction: its spent, double spend and stable dates
     * (a Date sets one, null clears it, undefined leaves it)
     */
    async updateAllTransactionOutput(transactionID, spentDate, stableDate, doubleSpendDate) {
        const set        = [];
        const parameters = [];
        const date       = (column, flag, value) => {
            if (value === null) {
                set.push(`${column} = NULL`, `${flag} = 0`);
            }
            else if (value) {
                set.push(`${column} = ?`, `${flag} = 1`);
                parameters.push(Math.floor(value.getTime() / 1000));
            }
        };
        date('spent_date', 'is_spent', spentDate);
        date('double_spend_date', 'is_double_spend', doubleSpendDate);
        date('stable_date', 'is_stable', stableDate);
        parameters.push(transactionID);
        return this.database.query(`UPDATE transaction_output SET ${set.join(', ')} WHERE transaction_id = ?`, parameters)
                   .then(() => undefined);
    }

    /**
     * a transaction's row; fails when the transaction is stored already
     */
    addTransaction(transactionID, shardID, payloadHash, transactionDate, nodeIDOrigin, nodeIDProxy, version, parentDate, stableDate, timeoutDate, status, createDate) {
        if (!createDate) {
            createDate = Math.floor(ntp.now().getTime() / 1000);
        }
        return this.database.query('INSERT INTO `transaction` (transaction_id, `version`, shard_id, payload_hash, transaction_date, node_id_origin, node_id_proxy, parent_date, is_parent, stable_date, is_stable, timeout_date, is_timeout, `status`, create_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)', [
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
        ]).then(() => console.log('[transaction] transaction added ' + transactionID));
    }

    /**
     * a transaction's row takes each value given (null or undefined leaves
     * one); its flags follow the dates given
     */
    updateTransaction(transactionID, shardID, payloadHash, transactionDate, nodeIDOrigin, nodeIDProxy, version, parentDate, stableDate, timeoutDate, status, createDate) {
        return this.database.query('UPDATE `transaction` SET `version` = COALESCE(?, `version`), shard_id = COALESCE(?, shard_id), payload_hash = COALESCE(?, payload_hash), ' +
                                   'transaction_date = COALESCE(?, transaction_date), node_id_origin = COALESCE(?, node_id_origin), node_id_proxy = COALESCE(?, node_id_proxy), ' +
                                   'parent_date = COALESCE(?, parent_date), is_parent = COALESCE(?, is_parent), stable_date = COALESCE(?, stable_date), is_stable = COALESCE(?, is_stable), ' +
                                   'timeout_date = COALESCE(?, timeout_date), is_timeout = COALESCE(?, is_timeout), `status` = COALESCE(?, `status`), create_date = COALESCE(?, create_date) ' +
                                   'WHERE transaction_id = ?', [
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
        ]).then(() => console.log('[transaction] transaction updated ' + transactionID));
    }

    /**
     * a transaction double spent: stable, its input that spends the output
     * named double spent (its other inputs not), its outputs spent, double
     * spent and stable, now; one CALL of
     * transaction_update_transaction_as_double_spend. Answers whether the
     * transaction (with its outputs) was found.
     */
    async updateTransactionAsDoubleSpend(transactionID, doubleSpendInput) {
        if (!transactionID) {
            return false;
        }
        const [[{updated, stabilized}]] = await this.database.call('transaction_update_transaction_as_double_spend', [
            transactionID,
            doubleSpendInput?.output_transaction_id ?? null,
            doubleSpendInput?.output_shard_id ?? null,
            doubleSpendInput?.output_position ?? null,
            Math.floor(Date.now() / 1000)
        ]);
        backlogMetrics.finalized('double_spend', stabilized);
        return updated > 0;
    }

    _writeVerdict(statements) {
        return this.database.transaction(async session => {
            const changes = [];
            for (const {sql, parameters} of statements) {
                changes.push((await session.query(sql, parameters)).affectedRows);
            }
            return changes;
        });
    }

    async resetTransaction(transactionID, cause) {
        console.log(`[transaction-object] reset transaction (${transactionID}${cause ? `: cause ${cause}` : ''})`);
        try {
            const [[{reopened}]] = await this.database.call('transaction_reset_transaction', [transactionID]);
            backlogMetrics.reopened(reopened);
        }
        catch (err) {
            console.log('[Database] reset transaction. [message] ', err);
        }
    }

    updateTransactionAsStable(transactionID, expectedPositions) {
        // Keep the single CALL for direct maintenance writes. Consensus
        // supplies the signed positions and verifies them after the CALL.
        return expectedPositions === undefined ? this._writeStable(transactionID) :
               super.updateTransactionAsStable(transactionID, expectedPositions);
    }

    async _writeStable(transactionID, positions) {
        const [result] = await this.database.call('transaction_update_transaction_as_stable', [
            transactionID, Math.floor(Date.now() / 1000), positions ? JSON.stringify(positions) : null
        ]);
        const changes = result?.[0];
        if (!changes) {
            throw new Error('transaction_update_transaction_as_stable returned no write acknowledgment');
        }
        return changes.stabilized === null ? false : changes;
    }

    async setPathAsStableFrom(transactionID) {
        await this.database.call('transaction_set_path_as_stable_from', [transactionID, Math.floor(Date.now() / 1000)]);
    }

    // a stable, valid output marked spent whose every spender is an invalid
    // input (status 3) is spent no more: is_spent goes back to 0, as on
    // SQLite for every output of its transaction (develop clears the whole
    // transaction's outputs, not the one output). One statement: the
    // invalid inputs by transaction_input_status, each output by its key,
    // its valid spenders by transaction_input_spent_output
    checkup() {
        return this.database.query(
            'UPDATE transaction_output AS o INNER JOIN (' +
            'SELECT DISTINCT spent.transaction_id FROM transaction_input AS i ' +
            'INNER JOIN transaction_output AS spent ON spent.transaction_id = i.output_transaction_id AND spent.output_position = i.output_position ' +
            'WHERE i.status = 3 AND spent.is_stable = 1 AND spent.status <> 3 AND spent.is_spent = 1 ' +
            'AND NOT EXISTS (SELECT 1 FROM transaction_input AS valid WHERE valid.output_transaction_id = spent.transaction_id AND valid.output_position = spent.output_position AND valid.status <> 3)' +
            ') AS unspent ON unspent.transaction_id = o.transaction_id SET o.is_spent = 0'
        ).then(() => undefined, () => undefined);
    }

    setTransactionAsStable(transactionID) {
        return this.database.query('UPDATE `transaction` SET stable_date = UNIX_TIMESTAMP(), is_stable = 1 WHERE transaction_id = ?', [transactionID])
                   .then(() => undefined)
                   .catch(err => {
                       console.log(err);
                       throw err;
                   });
    }

    async deleteTransactions(transactions) {
        console.log('[Database] ', transactions.length, ' transactions will be pruned');
        if (transactions.length === 0) {
            return;
        }
        // SQLite clears the cache by transaction.transaction_id and binds the list itself: both forms taken
        const transactionIDs = transactions.map(transaction => transaction?.transaction_id ?? transaction);
        _.each(transactionIDs, transactionID => this.clearTransactionObjectCache(transactionID));
        try {
            await this.database.call('transaction_delete_transactions', [JSON.stringify(transactionIDs)]);
        }
        catch (err) {
            console.log('[Database] Failed pruning transactions. [message] ', err);
        }
    }

    async deleteTransaction(transactionID, {strict = false} = {}) {
        const statements = [
            'DELETE FROM transaction_input WHERE transaction_id = ?',
            'DELETE FROM transaction_output WHERE transaction_id = ?',
            'DELETE FROM transaction_output_attribute WHERE transaction_id = ?',
            'DELETE FROM transaction_signature WHERE transaction_id = ?',
            'DELETE FROM transaction_parent WHERE transaction_id_child = ?',
            'DELETE FROM `transaction` WHERE transaction_id = ?'
        ];
        this.clearTransactionObjectCache(transactionID);
        try {
            if (strict) {
                await this.database.call('transaction_delete_transactions', [JSON.stringify([transactionID])]);
                return;
            }
            for (const sql of statements) {
                try {
                    await this.database.query(sql, [transactionID]);
                }
                catch (error) {
                    console.log('[Database] failed deleting transaction rows', transactionID, sql, error);
                }
            }
        }
        finally {
            this.clearTransactionObjectCache(transactionID);
        }
    }

    async timeoutTransaction(transactionID) {
        if (true) { //TODO: enable transaction timeout (switched off as on develop: nothing is sent)
            return;
        }
        await this.database.call('transaction_timeout_transaction', [transactionID, Math.floor(Date.now() / 1000)]);
    }

    async expireTransactionsOnShard(expireTime, addressKeyIdentifierList) {
        const notify = !!config.EXTERNAL_API_NOTIFICATION;
        let walletTransactionList;
        try {
            [walletTransactionList] = await this.database.call('transaction_expire_transactions_on_shard', [
                expireTime,
                JSON.stringify(addressKeyIdentifierList),
                notify ? 1 : 0
            ]);
        }
        catch (err) {
            console.log('[Database] Failed updating transactions to expired. [message] ', err);
            throw err;
        }
        // SQLite notifies before it writes status 2; the procedure answers the
        // same rows before its writes, all in one call
        if (notify) {
            _.each(walletTransactionList, transaction => wallet.notifyExternalAPI(transaction, 'transaction_hibernate'));
        }
    }
};
