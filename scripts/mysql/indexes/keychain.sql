-- The indexes the keychain repository's statements read by, each made from the
-- EXPLAIN of a statement that read its table whole.

-- getAddresses by full address: keychain_address's primary key starts at address_base
CREATE INDEX idx_keychain_address_address ON keychain_address (address);
