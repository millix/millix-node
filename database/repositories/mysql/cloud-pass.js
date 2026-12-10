// The cloud-pass repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import CloudPass from '../cloud-pass';
import {Database} from '../../database';

export default class CloudPassMysql extends CloudPass {

    addPass(passID, brokerAddress, holderPublicKey, status) {
        return this.database.query('INSERT INTO cloud_pass (pass_id, broker_address, holder_public_key, `status`) VALUES (?, ?, ?, ?)', [
            passID,
            brokerAddress,
            holderPublicKey,
            status
        ]).then(() => undefined);
    }

    /**
     * sets the named columns of a pass (by the primary key); an object is
     * stored as its JSON
     */
    updatePass(passID, fields) {
        const columnList = Object.keys(fields);
        return this.database.query(`UPDATE cloud_pass SET ${columnList.map(column => `\`${column.replace(/`/g, '')}\` = ?`).join(', ')} WHERE pass_id = ?`,
            columnList.map(column => typeof fields[column] === 'object' && fields[column] !== null ? JSON.stringify(fields[column]) : fields[column]).concat([passID]))
                   .then(() => undefined);
    }

    // by the primary key
    getPass(passID) {
        return this.database.query('SELECT * FROM cloud_pass WHERE pass_id = ?', [passID])
                   .then(rows => this._parsePass(rows[0]));
    }

    // by the unique key on certificate_id
    getPassByCertificate(certificateID) {
        return this.database.query('SELECT * FROM cloud_pass WHERE certificate_id = ? LIMIT 1', [certificateID])
                   .then(rows => this._parsePass(rows[0]));
    }

    // the node lists by status, newest first (idx_cloud_pass_status_create_date)
    listPass(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM cloud_pass', where, orderBy, limit);
        return this.database.query(sql, parameters)
                   .then(rows => rows.map(row => this._parsePass(row)));
    }

    /**
     * a certificate already stored under its id is kept as it is: the
     * duplicate key alone is passed over, any other refusal is an error
     */
    addVPNCertificate(certificate) {
        return this.database.query('INSERT INTO cloud_vpn_certificate (certificate_id, broker_address, `certificate`, end_date) VALUES (?, ?, ?, ?) ' +
                                   'ON DUPLICATE KEY UPDATE certificate_id = certificate_id', [
            certificate.certificate_id,
            certificate.broker_address,
            JSON.stringify(certificate),
            certificate.end_date
        ]).then(() => undefined);
    }

    // by the primary key
    getVPNCertificate(certificateID) {
        return this.database.query('SELECT * FROM cloud_vpn_certificate WHERE certificate_id = ?', [certificateID])
                   .then(rows => this._parseVPNCertificate(rows[0]));
    }

    // by the primary key
    updateVPNCertificatePieceList(certificateID, pieceIndexList) {
        return this.database.query('UPDATE cloud_vpn_certificate SET piece_index_list = ? WHERE certificate_id = ?', [
            JSON.stringify(pieceIndexList),
            certificateID
        ]).then(() => undefined);
    }

    // keeps the receipt only if its sequence moves forward (by the primary key)
    updateVPNCertificateReceipt(certificateID, receipt, receiptSignature) {
        return this.database.query('UPDATE cloud_vpn_certificate SET `receipt` = ?, receipt_signature = ?, receipt_total_bytes = ?, receipt_sequence = ? WHERE certificate_id = ? AND receipt_sequence < ?', [
            JSON.stringify(receipt),
            receiptSignature,
            receipt.total_bytes,
            receipt.sequence,
            certificateID,
            receipt.sequence
        ]).then(() => undefined);
    }

    /**
     * the certificates whose latest receipt is not yet reported: the
     * comparison is written as idx_cloud_vpn_certificate_unreported's
     * expression, so only those rows are read
     */
    listUnreportedVPNCertificate() {
        return this.database.query('SELECT * FROM cloud_vpn_certificate WHERE (receipt_sequence > reported_sequence) = 1', [])
                   .then(rows => rows.map(row => this._parseVPNCertificate(row)));
    }

    // the reported sequence moves forward only (by the primary key)
    updateVPNCertificateReported(certificateID, reportedSequence) {
        return this.database.query('UPDATE cloud_vpn_certificate SET reported_sequence = GREATEST(reported_sequence, ?) WHERE certificate_id = ?', [
            reportedSequence,
            certificateID
        ]).then(() => undefined);
    }
}
