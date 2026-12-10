-- The indexes the address repository's statements read by, each made from the
-- EXPLAIN of a statement that read its table whole (scripts/mysql/explain-check.js).

-- listAddress by a key identifier (the api's p2): the addresses of that identifier
CREATE INDEX idx_address_address_key_identifier ON address (address_key_identifier);
