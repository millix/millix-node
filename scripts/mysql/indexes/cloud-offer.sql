-- The cloud-offer repository's indexes on MySQL (database/repositories/mysql/cloud-offer.js),
-- one for each way it reads, each proven by EXPLAIN (tickets node-110 on). The
-- unique key on address_key_identifier, service (schema/main.sql) serves
-- getOffer and addOffer's check. An index already there is kept on every start.

-- listOffers: WHERE service = ? [AND country = ?] AND end_date >= ?
CREATE INDEX idx_cloud_offer_service_country_end_date ON cloud_offer (`service`, `country`, end_date);
-- removeExpiredOffers, and listOffers with no service: WHERE end_date <= ? / >= ?
CREATE INDEX idx_cloud_offer_end_date ON cloud_offer (end_date);
