// The address repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import config from '../../../core/config/config';
import walletUtils from '../../../core/wallet/wallet-utils';
import Address from '../address';

/**
 * saves an address's public key when it is the key of that address; replaces
 * a saved one only when it is unbound (status 3) or not the address's key.
 * database is the MySQL pool of the main database.
 */
export async function saveVerifiedAddressPublicKey(database, attributeTypeID, addressBase, publicKey) {
    if (!walletUtils.isValidAddressPublicKey(addressBase, publicKey)) {
        return;
    }

    const [existing] = await database.query('SELECT value, status FROM address_attribute WHERE address_base = ? AND address_attribute_type_id = ?',
        [addressBase, attributeTypeID]);
    const replace    = existing && (existing.status === 3 || !walletUtils.isValidAddressPublicKey(addressBase, existing.value));

    // Update only the row inspected above so a concurrent repair wins. The
    // assignments run left to right: value is set when the row still holds
    // what was read; then status, whose status = ? still sees the row's own
    // status and whose value = new.value sees the value just set.
    await database.query(`INSERT INTO address_attribute (address_base, address_attribute_type_id, value) VALUES (?, ?, ?) AS new
                          ON DUPLICATE KEY UPDATE
                              value  = IF(address_attribute.value = ? AND address_attribute.status = ?, new.value, address_attribute.value),
                              status = IF(address_attribute.value = new.value AND address_attribute.status = ?, 1, address_attribute.status)`,
        [addressBase, attributeTypeID, publicKey, replace ? existing.value : null, replace ? existing.status : null, replace ? existing.status : null]);
}

export default class AddressMysql extends Address {
    loadAddressVersion() {
        return this.database.query('SELECT * FROM address_version WHERE is_main_network = ?', [config.MODE_TEST_NETWORK ? 0 : 1])
                   .then(rows => {
                       for (const version of rows) {
                           this.addressVersionList.push(version);
                           this.supportedVersionSet.add(version.version);
                       }
                   })
                   .catch(() => undefined);
    }

    listAddressVersion() {
        return this.database.query('SELECT * FROM address_version');
    }

    addAddressVersion(version, isMainNetwork, regexPattern, isDefault) {
        return this.database.call('address_add_address_version', [version, isMainNetwork, regexPattern, isDefault, isDefault !== false])
                   .then(([rows]) => {
                       const row = rows && rows[0];
                       if (row && (config.MODE_TEST_NETWORK && !isMainNetwork || !config.MODE_TEST_NETWORK && isMainNetwork)) {
                           this.addressVersionList.push(row);
                           this.supportedVersionSet.add(row.version);
                       }
                   });
    }
}
