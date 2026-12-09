// The cloud-notice repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import CloudNotice from '../cloud-notice';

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
}
