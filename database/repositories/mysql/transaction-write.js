// The transaction repository's writing methods on MySQL (the
// transaction-write lane). mysql/transaction.js applies this to the SQLite
// repository, so each method written here takes the place of the one it
// inherits.
import _ from 'lodash';
import ntp from '../../../core/ntp';
import eventBus from '../../../core/event-bus';
import config from '../../../core/config/config';
import console from '../../../core/console';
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
        const parents = _.uniq(transaction.transaction_parent_list).sort();
        const spent   = _.uniq(transaction.transaction_input_list.map(input => input.output_transaction_id))
                         .filter(transactionID => transactionID && transactionID !== transaction.transaction_id);
        // asked for before anything else, so stores start in the order they came
        const locked  = ledgerLock.acquire({
            exclusive: ['transaction:' + transaction.transaction_id, ...parents.map(transactionID => 'transaction:' + transactionID)],
            shared   : [LEDGER_KEY, ...spent.map(transactionID => 'transaction:' + transactionID)]
        });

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
            transaction_parent_list          : parents,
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
            stored.ledger_databases = await this._getLedgerDatabaseNames();
            const json              = JSON.stringify(stored);
            for (let tries = 1; ; tries++) {
                try {
                    await this.database.call('transaction_store', [json]);
                    break;
                }
                catch (err) {
                    if (tries >= STORE_TRIES || !RETRIED.has(err && err.code)) {
                        throw err;
                    }
                }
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
};
