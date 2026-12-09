-- The indexes the keychain repository's statements read by, each made from the
-- EXPLAIN of a statement that read its table whole.

-- getAddresses by full address: keychain_address's primary key starts at address_base
CREATE INDEX idx_keychain_address_address ON keychain_address (address);

-- getWalletKnownKeyIdentifier: every wallet's first address (is_change 0,
-- position 0); the UNIQUE (wallet_id, is_change, address_position) starts at wallet_id
CREATE INDEX idx_keychain_is_change_address_position ON keychain (is_change, address_position);

-- listWalletAddresses by a key identifier (the api's p0)
CREATE INDEX idx_keychain_address_address_key_identifier ON keychain_address (address_key_identifier);
