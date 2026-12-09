// The cloud-offer repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import CloudOffer from '../cloud-offer';

export default class CloudOfferMysql extends CloudOffer {

    /**
     * stores a verified offer unless an offer from the same wallet (key
     * identifier) for the same service with the same or a newer publish date
     * is already stored (read by the unique key on address_key_identifier,
     * service). an older offer from the same wallet for the same service is
     * replaced in its row, as a new row: its status and create date start
     * again.
     * @param offer verified offer
     * @return {Promise<boolean>} true if the offer is stored after the call
     */
    addOffer(offer) {
        return this.database.query('INSERT INTO cloud_offer (offer_id, address_key_identifier, `service`, `country`, `city`, publish_date, end_date, `offer`) ' +
                                   'SELECT * FROM (SELECT ? AS offer_id, ? AS address_key_identifier, ? AS `service`, ? AS `country`, ? AS `city`, ? AS publish_date, ? AS end_date, ? AS `offer`) AS fresh ' +
                                   'WHERE NOT EXISTS (SELECT 1 FROM cloud_offer WHERE address_key_identifier = ? AND `service` = ? AND publish_date >= ?) ' +
                                   'ON DUPLICATE KEY UPDATE offer_id = fresh.offer_id, address_key_identifier = fresh.address_key_identifier, `service` = fresh.`service`, `country` = fresh.`country`, ' +
                                   '`city` = fresh.`city`, publish_date = fresh.publish_date, end_date = fresh.end_date, `offer` = fresh.`offer`, `status` = DEFAULT(`status`), create_date = UNIX_TIMESTAMP()',
            [
                offer.offer_id,
                offer.address_key_identifier,
                offer.service,
                offer.location.country,
                offer.location.city || null,
                offer.create_date,
                offer.end_date,
                JSON.stringify(offer),
                offer.address_key_identifier,
                offer.service,
                offer.create_date
            ]).then(() => this.hasOffer(offer.offer_id));
    }

    // by the primary key
    hasOffer(offerID) {
        return this.database.query('SELECT 1 AS found FROM cloud_offer WHERE offer_id = ?', [offerID])
                   .then(rows => rows.length > 0);
    }

    // by the primary key
    getOfferByID(offerID) {
        return this.database.query('SELECT `offer` FROM cloud_offer WHERE offer_id = ?', [offerID])
                   .then(rows => rows.length > 0 ? JSON.parse(rows[0].offer) : undefined);
    }
}
