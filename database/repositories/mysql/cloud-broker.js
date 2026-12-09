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
}
