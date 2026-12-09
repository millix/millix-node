// The cloud-broker repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import CloudBroker from '../cloud-broker';
import {Database} from '../../database';

export default class CloudBrokerMysql extends CloudBroker {

    /**
     * a certificate already stored under its id, or for its funding
     * transaction, is kept as it is: a duplicate key alone is passed over,
     * any other refusal is an error
     * @param certificate
     * @param paymentAmount what the payment of a pass paid the broker (null
     * for a trial)
     */
    addCertificate(certificate, paymentAmount = null) {
        return this.database.query('INSERT INTO cloud_broker_certificate (certificate_id, funding_transaction_id, holder_public_key, `certificate`, end_date, is_trial, payment_amount) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
                                   'ON DUPLICATE KEY UPDATE certificate_id = certificate_id', [
            certificate.certificate_id,
            certificate.funding_transaction_id,
            certificate.holder_public_key,
            JSON.stringify(certificate),
            certificate.end_date,
            certificate.trial === true ? 1 : 0,
            paymentAmount
        ]).then(() => undefined);
    }

    /**
     * the certificates without their records, oldest first. the broker's
     * report lists every certificate, so every row is read.
     */
    listCertificate(where, orderBy = 'create_date asc', limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT certificate_id, funding_transaction_id, holder_public_key, is_trial, payment_amount, piece_issued_count, end_date, create_date FROM cloud_broker_certificate', where, orderBy, limit);
        return this.database.query(sql, parameters);
    }

    // by the primary key
    getCertificate(certificateID) {
        return this.database.query('SELECT * FROM cloud_broker_certificate WHERE certificate_id = ?', [certificateID])
                   .then(rows => this._parseCertificate(rows[0]));
    }

    // by the unique key on funding_transaction_id
    getCertificateByFundingTransaction(fundingTransactionID) {
        return this.database.query('SELECT * FROM cloud_broker_certificate WHERE funding_transaction_id = ?', [fundingTransactionID])
                   .then(rows => this._parseCertificate(rows[0]));
    }

    // the count moves forward only (by the primary key)
    updatePieceIssuedCount(certificateID, pieceIssuedCount) {
        return this.database.query('UPDATE cloud_broker_certificate SET piece_issued_count = GREATEST(piece_issued_count, ?) WHERE certificate_id = ?', [
            pieceIssuedCount,
            certificateID
        ]).then(() => undefined);
    }

    // by the primary key (certificate_id, address_key_identifier)
    getReceipt(certificateID, addressKeyIdentifier) {
        return this.database.query('SELECT * FROM cloud_broker_receipt WHERE certificate_id = ? AND address_key_identifier = ?', [
            certificateID,
            addressKeyIdentifier
        ]).then(rows => rows[0]);
    }

    /**
     * stores the receipt, or moves the stored one forward when its sequence
     * grows and its total does not shrink (by the primary key). each column
     * is set only on that condition; total_bytes and sequence are set last,
     * so every condition reads the stored values.
     */
    _upsertReceipt(certificateID, addressKeyIdentifier, receipt, receiptSignature, now) {
        const forward = 'cloud_broker_receipt.`sequence` < fresh.`sequence` AND cloud_broker_receipt.total_bytes <= fresh.total_bytes';
        return this.database.query('INSERT INTO cloud_broker_receipt (certificate_id, address_key_identifier, piece_index, total_bytes, `sequence`, `receipt`, receipt_signature, first_receipt_date, update_date) ' +
                                   'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) AS fresh ON DUPLICATE KEY UPDATE ' +
                                   `piece_index = IF(${forward}, fresh.piece_index, cloud_broker_receipt.piece_index), ` +
                                   `\`receipt\` = IF(${forward}, fresh.\`receipt\`, cloud_broker_receipt.\`receipt\`), ` +
                                   `receipt_signature = IF(${forward}, fresh.receipt_signature, cloud_broker_receipt.receipt_signature), ` +
                                   `update_date = IF(${forward}, fresh.update_date, cloud_broker_receipt.update_date), ` +
                                   `total_bytes = IF(${forward}, fresh.total_bytes, cloud_broker_receipt.total_bytes), ` +
                                   `\`sequence\` = IF(${forward}, fresh.\`sequence\`, cloud_broker_receipt.\`sequence\`)`, [
            certificateID,
            addressKeyIdentifier,
            receipt.piece_index,
            receipt.total_bytes,
            receipt.sequence,
            JSON.stringify(receipt),
            receiptSignature,
            now,
            now
        ]).then(() => undefined);
    }

    /**
     * every receipt with the data of its certificate, oldest first for each
     * certificate: the broker counts what every receipt earned, so every
     * receipt is read; each certificate by its primary key
     */
    listReceiptWithCertificate() {
        return this.database.query('SELECT cloud_broker_receipt.certificate_id, cloud_broker_receipt.address_key_identifier, cloud_broker_receipt.total_bytes, ' +
                                   'cloud_broker_receipt.first_receipt_date, cloud_broker_receipt.update_date, cloud_broker_certificate.is_trial, cloud_broker_certificate.`certificate` ' +
                                   'FROM cloud_broker_receipt INNER JOIN cloud_broker_certificate ON cloud_broker_certificate.certificate_id = cloud_broker_receipt.certificate_id ' +
                                   'ORDER BY cloud_broker_receipt.certificate_id, cloud_broker_receipt.first_receipt_date, cloud_broker_receipt.address_key_identifier', [])
                   .then(rows => rows.map(row => ({
                       ...row,
                       data_bytes : JSON.parse(row.certificate).data_bytes,
                       certificate: undefined
                   })));
    }

    // by the primary key
    upsertHost(addressKeyIdentifier, payoutAddress, now) {
        return this.database.query('INSERT INTO cloud_broker_host (address_key_identifier, payout_address, update_date) VALUES (?, ?, ?) AS fresh ' +
                                   'ON DUPLICATE KEY UPDATE payout_address = fresh.payout_address, update_date = fresh.update_date', [
            addressKeyIdentifier,
            payoutAddress,
            now
        ]).then(() => undefined);
    }

    // the broker lists every exit node it pays, so every row is read
    listHost(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM cloud_broker_host', where, orderBy, limit);
        return this.database.query(sql, parameters);
    }

    /**
     * records a payout transaction and what it paid each exit node, in one
     * call of cloud_broker_add_payout (one transaction)
     * @param transactionID
     * @param paymentList [{address_key_identifier, amount, amount_trial}]:
     * amount_trial is the part of amount paid for trial traffic
     */
    addPayout(transactionID, paymentList, now) {
        return this.database.call('cloud_broker_add_payout', [
            transactionID,
            JSON.stringify(paymentList.map(payment => ({
                address_key_identifier: payment.address_key_identifier,
                amount                : payment.amount,
                amount_trial          : payment.amount_trial || 0
            }))),
            now
        ]).then(() => undefined);
    }

    /**
     * what the payouts paid each exit node in total and for trial traffic:
     * the report sums every payout, read in order of
     * idx_cloud_broker_payout_summary (it holds every column summed, so no
     * row is read). the sums are numbers, as on SQLite.
     */
    listPayoutSummaryByHost() {
        return this.database.query('SELECT address_key_identifier, CAST(SUM(amount) AS SIGNED) AS amount, CAST(SUM(amount_trial) AS SIGNED) AS amount_trial, ' +
                                   'COUNT(transaction_id) AS payout_count, MAX(create_date) AS last_payout_date ' +
                                   'FROM cloud_broker_payout GROUP BY address_key_identifier', []);
    }

    /**
     * how many trial certificates and pass certificates exit nodes
     * receipted: every receipt, each certificate by its primary key
     * @return {Promise<{trial: number, pass: number}>}
     */
    countReceiptedCertificate() {
        return this.database.query('SELECT cloud_broker_certificate.is_trial, COUNT(DISTINCT cloud_broker_receipt.certificate_id) AS certificate_count ' +
                                   'FROM cloud_broker_receipt INNER JOIN cloud_broker_certificate ON cloud_broker_certificate.certificate_id = cloud_broker_receipt.certificate_id ' +
                                   'GROUP BY cloud_broker_certificate.is_trial', [])
                   .then(rows => ({
                       trial: rows.find(row => Number(row.is_trial) === 1)?.certificate_count || 0,
                       pass : rows.find(row => Number(row.is_trial) === 0)?.certificate_count || 0
                   }));
    }

    // the primary key (transaction_id, address_key_identifier) gives each transaction in order
    countPayoutTransaction() {
        return this.database.query('SELECT COUNT(DISTINCT transaction_id) AS transaction_count FROM cloud_broker_payout', [])
                   .then(rows => rows[0].transaction_count);
    }

    /**
     * every exit node the trial does not extend to, oldest first: the broker
     * reads the whole list, in the order of
     * idx_cloud_broker_trial_block_create_date
     */
    listTrialBlock() {
        return this.database.query('SELECT * FROM cloud_broker_trial_block ORDER BY create_date, address_key_identifier', []);
    }

    // by the primary key
    isTrialBlocked(addressKeyIdentifier) {
        return this.database.query('SELECT address_key_identifier FROM cloud_broker_trial_block WHERE address_key_identifier = ?', [addressKeyIdentifier])
                   .then(rows => rows.length > 0);
    }

    /**
     * replaces the exit nodes the trial does not extend to, in one call of
     * cloud_broker_set_trial_block_list (one transaction). nodes already on
     * the list keep the date they were added.
     * @param keyIdentifierList
     */
    setTrialBlockList(keyIdentifierList, now) {
        return this.database.call('cloud_broker_set_trial_block_list', [JSON.stringify(keyIdentifierList), now]).then(() => undefined);
    }

    // the broker's API lists the newest payouts first: read in the order of idx_cloud_broker_payout_newest
    listPayout(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM cloud_broker_payout', where, orderBy, limit);
        return this.database.query(sql, parameters);
    }
}
