// The cloud-notice repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import CloudNotice from '../cloud-notice';
import {Database} from '../../database';

export default class CloudNoticeMysql extends CloudNotice {

    /**
     * a notice already stored under its id is kept as it is: the duplicate
     * key alone is passed over, any other refusal is an error
     */
    _insertNotice(notice, subject) {
        return this.database.query('INSERT INTO cloud_notice (notice_id, notice_type, address_key_identifier, `subject`, `notice`, anchor_transaction_id, end_date) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
                                   'ON DUPLICATE KEY UPDATE notice_id = notice_id', [
            notice.notice_id,
            notice.notice_type,
            notice.address_key_identifier,
            subject,
            JSON.stringify(notice),
            notice.anchor_transaction_id,
            notice.end_date
        ]).then(() => undefined);
    }

    // by the primary key
    getNotice(noticeID) {
        return this.database.query('SELECT * FROM cloud_notice WHERE notice_id = ?', [noticeID])
                   .then(rows => this._parse(rows[0]));
    }

    // by the primary key
    setNoticeAnchored(noticeID, anchorDate) {
        return this.database.query('UPDATE cloud_notice SET `status` = 1, anchor_date = ? WHERE notice_id = ?', [
            anchorDate,
            noticeID
        ]).then(() => undefined);
    }

    /**
     * the node lists by status, oldest first (idx_cloud_notice_status_create_date);
     * its API by subject and status (idx_cloud_notice_subject_status_end_date)
     */
    listNotice(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM cloud_notice', where, orderBy, limit);
        return this.database.query(sql, parameters)
                   .then(rows => rows.map(row => this._parse(row)));
    }

    /**
     * the anchored notices about a subject that have not expired, with the
     * date this node first saw a host offer from each reporter: the notices
     * by idx_cloud_notice_subject_status_end_date, each host by its primary
     * key
     */
    listNoticeWithHost(subject, now) {
        return this.database.query('SELECT cloud_notice.notice_id, cloud_notice.address_key_identifier, cloud_notice.anchor_date, cloud_host.first_offer_date ' +
                                   'FROM cloud_notice LEFT JOIN cloud_host ON cloud_host.address_key_identifier = cloud_notice.address_key_identifier ' +
                                   'WHERE cloud_notice.`subject` = ? AND cloud_notice.`status` = 1 AND cloud_notice.end_date > ?', [
            subject,
            now
        ]);
    }

    // by the primary key
    removeNotice(noticeID) {
        return this.database.query('DELETE FROM cloud_notice WHERE notice_id = ?', [noticeID]).then(() => undefined);
    }

    // by idx_cloud_notice_end_date
    removeExpiredNotice(now) {
        return this.database.query('DELETE FROM cloud_notice WHERE end_date <= ?', [now]).then(() => undefined);
    }

    /**
     * the first and last time this node saw a host offer from a wallet: a
     * wallet seen before keeps its first date and moves its last date
     * forward only (by the primary key)
     */
    recordHost(addressKeyIdentifier, now) {
        return this.database.query('INSERT INTO cloud_host (address_key_identifier, first_offer_date, last_offer_date) VALUES (?, ?, ?) AS seen ' +
                                   'ON DUPLICATE KEY UPDATE last_offer_date = GREATEST(cloud_host.last_offer_date, seen.last_offer_date)', [
            addressKeyIdentifier,
            now,
            now
        ]).then(() => undefined);
    }
}
