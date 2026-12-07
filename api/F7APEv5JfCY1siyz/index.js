import Endpoint from '../endpoint';
import database from '../../database/database';
import async from 'async';
import _ from 'lodash';
import fileManager from '../../core/storage/file-manager';
import wallet from '../../core/wallet/wallet';
import {eachShard, isFlag, isKeyIdentifier, mergeSorted, parseListOrder, recipientsOf, SENT_ORDER} from '../../core/wallet/ledger-read';


/**
 * api list_transaction_output_attribute_sent
 */
class _F7APEv5JfCY1siyz extends Endpoint {
    constructor() {
        super('F7APEv5JfCY1siyz');
        this.normalizationRepository = database.getRepository('normalization');
    }

    /**
     *
     * @param app
     * @param req (p0: date_begin, p1: date_end, p2: node_id_origin, p3:
     *     is_stable, p4: is_parent, p5: is_timeout, p6: create_date_begin, p7:
     *     create_date_end, p8: status, p9: version, p10:
     *     address_key_identifier, p11: attribute_type_id, p12: data_type,
     *     p13:order_by="create_date desc", p14: record_limit=1000, p15:
     *     shard_id, p16: raw=0 (1: the data as stored, no file decrypted;
     *     see _raw), p17: address_key_identifier_counterparty (with raw: only
     *     transactions paying this key), p18: ids_only=0 (with raw: each row
     *     only its transaction_id and dates))
     * @param res
     */
    handler(app, req, res) {
        if (isFlag(req.query.p16)) {
            return this._raw(req, res);
        }
        const orderBy  = req.query.p13 || '`transaction`.create_date desc';
        const limit    = parseInt(req.query.p14) || 1000;
        const shardID  = req.query.p15 || undefined;
        const dataType = req.query.p12 || undefined;

        database.applyShards((dbShardID) => {
            const transactionRepository = database.getRepository('transaction', dbShardID);
            if (!transactionRepository) {
                return Promise.resolve([]);
            }
            return transactionRepository.listTransactionInput({
                '`transaction`.transaction_date_begin': req.query.p0,
                '`transaction`.transaction_date_end'  : req.query.p1,
                '`transaction`.node_id_origin'        : req.query.p2,
                '`transaction`.is_stable'             : req.query.p3,
                '`transaction`.is_parent'             : req.query.p4,
                '`transaction`.is_timeout'            : req.query.p5,
                '`transaction`.create_date_begin'     : req.query.p6,
                '`transaction`.create_date_end'       : req.query.p7,
                '`transaction`.status'                : req.query.p8,
                '`transaction`.version'               : req.query.p9,
                'address_key_identifier'              : req.query.p10,
                'input_position'                      : 0,
                '`transaction`.shard_id'              : shardID
            }, orderBy, limit);
        }, orderBy, limit, shardID).then(inputList => {
            const data = inputList.map(input => ({
                transaction_id             : input.transaction_id,
                transaction_date           : input.transaction_date,
                transaction_create_date    : input.transaction_create_date,
                address_key_identifier_from: input.address_key_identifier,
                address_from               : input.address
            }));
            return new Promise((resolve) => {
                async.eachSeries(data, (transaction, callback) => {
                    database.firstShards((shardID) => {
                        const transactionRepository = database.getRepository('transaction', shardID);
                        return transactionRepository.getTransactionOutput({
                            '`transaction`.transaction_id': transaction.transaction_id,
                            'output_position'             : 0
                        });
                    }).then(output => {
                        if (!output) {
                            return Promise.reject('transaction_output_not_found');
                        }
                        transaction['address_key_identifier_to'] = output.address_key_identifier;
                        transaction['address_to']                = output.address;
                        transaction['amount']                    = output.amount;
                        transaction['is_stable']                 = output.is_stable;
                        callback();
                    });
                }, () => resolve(data));
            });
        }).then(data => {
            const dataToRemove = new Set();
            async.eachSeries(data, (transaction, callback) => {
                database.applyShards((shardID) => {
                    const transactionRepository = database.getRepository('transaction', shardID);
                    return transactionRepository.listTransactionOutputAttributes({
                        transaction_id   : transaction.transaction_id,
                        attribute_type_id: req.query.p11
                    });
                }, orderBy, limit, shardID)
                        .then(attributes => {
                            async.eachSeries(attributes, (attribute, attributeCallback) => {
                                attribute.value = JSON.parse(attribute.value);
                                if (attribute.attribute_type_id === this.normalizationRepository.get('transaction_output_metadata')) {
                                    if (!attribute.value.file_list || attribute.value.file_list.length === 0) {
                                        dataToRemove.add(transaction);
                                        return attributeCallback();
                                    }
                                    attribute.value.file_data = {};
                                    async.eachSeries(attribute.value.file_list, (file, fileReadCallback) => {
                                        const key = file.key || file[wallet.defaultKeyIdentifier]?.key;
                                        if (!key) {
                                            return fileReadCallback();
                                        }

                                        if (dataType && file.type !== dataType) {
                                            dataToRemove.add(transaction);
                                            return fileReadCallback();
                                        }

                                        fileManager.decryptFile(transaction.address_key_identifier_from, transaction.transaction_date, transaction.transaction_id, file.hash, key, file.public)
                                                   .then(fileData => {
                                                       attribute.value.file_data[file.hash] = JSON.parse(fileData.toString());
                                                       fileReadCallback();
                                                   }).catch(() => fileReadCallback());
                                    }, () => attributeCallback());
                                }
                                else {
                                    attributeCallback();
                                }
                            }, () => {
                                transaction.transaction_output_attribute = attributes;
                                callback();
                            });
                        });
            }, () => {
                _.pull(data, ...dataToRemove);
                res.send(data);
            });
        }).catch(e => res.send({
            api_status : 'fail',
            api_message: `unexpected generic api error: (${e})`
        }));
    }

    /**
     * the transactions a key sent (p10, required; any of their inputs is the
     * key's) that carry the data attribute (p11, default
     * transaction_output_metadata), its value as stored: no file is
     * decrypted, and rows whose data has no file list are kept. each row has
     * transaction_id, shard_id, transaction_date, transaction_create_date,
     * version, attribute_value and recipient_list: every output not to the
     * sender with its address, key identifier, amount and position, the fee
     * left out. p17: only transactions paying that key; p18=1: each row only
     * its transaction_id, shard_id, dates and version. p0-p9 filter as
     * above; invalid transactions are left out unless p8 asks for a status.
     * p12 (data_type) does not apply. order_by: create_date or
     * transaction_date, asc or desc.
     */
    _raw(req, res) {
        const key          = req.query.p10;
        const counterparty = req.query.p17 || null;
        const idsOnly      = isFlag(req.query.p18);
        const limit        = parseInt(req.query.p14) || 1000;
        const order        = parseListOrder(SENT_ORDER.columns, SENT_ORDER.tail, String(req.query.p13 || 'create_date desc').replace(/^`?transaction`?\./, ''));
        if (!isKeyIdentifier(key) || (counterparty && !isKeyIdentifier(counterparty))) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p10<address_key_identifier> is required with p16<raw>; p17 is a key identifier'
            });
        }
        if (!order) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p13<order_by> must be create_date or transaction_date, then asc or desc'
            });
        }
        const filter = {
            key,
            counterparty,
            attributeTypeID: req.query.p11 || undefined,
            idsOnly
        };
        eachShard(database, repository => repository.listSentRaw(req.query, filter, order, limit), req.query.p15 || undefined)
            .then(rows => _.uniqBy(mergeSorted(rows, order), 'transaction_id').slice(0, limit))
            .then(rows => idsOnly ? rows : recipientsOf(database, rows.map(row => row.transaction_id), key).then(recipients => {
                rows.forEach(row => row.recipient_list = recipients.get(row.transaction_id) || []);
                return rows;
            }))
            .then(rows => res.send(rows))
            .catch(e => res.send({
                api_status : 'fail',
                api_message: `unexpected generic api error: (${e})`
            }));
    }
}


export default new _F7APEv5JfCY1siyz();
