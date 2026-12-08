// The address repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import _ from 'lodash';
import config from '../../../core/config/config';
import {Database} from '../../database';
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

    removeAddressVersion(version) {
        return this.database.query('DELETE FROM address_version WHERE version = ?', [version])
                   .then(() => {
                       // the same list, emptied of the version
                       const kept                     = this.addressVersionList.filter(addressVersion => addressVersion.version !== version);
                       this.addressVersionList.length = 0;
                       this.addressVersionList.push(...kept);
                       this.supportedVersionSet.delete(version);
                   })
                   .catch(() => undefined);
    }

    async addAddress(address, addressBase, addressVersion, addressKeyIdentifier, addressAttribute) {
        // an address already there is kept as it is
        await this.database.query('INSERT INTO address (address, address_base, address_version, address_key_identifier) VALUES (?, ?, ?, ?)',
            [address, addressBase, addressVersion, addressKeyIdentifier]).catch(() => undefined);
        await Promise.all(Object.entries(addressAttribute || {}).map(([name, value]) => this.upsertAddressAttribute(addressBase, name, value)));
    }

    upsertAddressAttribute(addressBase, attributeName, attributeValue) {
        const attributeTypeID = this.normalizationRepository.get(attributeName);
        if (attributeName === 'key_public') {
            return saveVerifiedAddressPublicKey(this.database, attributeTypeID, addressBase, attributeValue);
        }
        return this.database.query('INSERT IGNORE INTO address_attribute (address_base, address_attribute_type_id, value) VALUES (?, ?, ?)',
            [addressBase, attributeTypeID, attributeValue])
                   .then(() => undefined, () => Promise.reject());
    }

    getAddressBaseAttribute(addressBase, attributeName) {
        const attributeTypeID = this.normalizationRepository.get(attributeName);
        if (!attributeTypeID) {
            return Promise.reject('[address] attribute not found');
        }
        return this.database.query('SELECT value, status FROM address_attribute WHERE address_base = ? AND address_attribute_type_id = ?',
            [addressBase, attributeTypeID])
                   .then(([row]) => row && (attributeName !== 'key_public' || row.status !== 3) ? row.value : null);
    }

    getAddressesCount() {
        return this.database.query('SELECT COUNT(DISTINCT address) AS address_count, COUNT(DISTINCT address_key_identifier) AS address_key_identifier_count FROM address')
                   .then(([row]) => row);
    }

    listAddress(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery(`SELECT address.*, atp.attribute_type, at.value AS attribute_value, at.status AS attribute_status FROM address
                                       LEFT JOIN address_attribute AS at ON at.address_base = address.address_base
                                       LEFT JOIN address_attribute_type AS atp ON atp.address_attribute_type_id = at.address_attribute_type_id`, where, orderBy, limit);
        return this.database.query(sql, parameters)
                   .then(rows => {
                       const addresses = {};
                       for (const row of rows) {
                           let address = addresses[row.address];
                           if (!address) {
                               address                = _.pick(row, 'address', 'address_base', 'address_version', 'address_key_identifier', 'status', 'create_date');
                               addresses[row.address] = address;
                           }
                           if (row.attribute_type && (row.attribute_type !== 'key_public' || row.attribute_status !== 3)) {
                               if (!address.address_attribute) {
                                   address.address_attribute = {};
                               }
                               address.address_attribute[row.attribute_type] = row.attribute_value;
                           }
                       }
                       return _.values(addresses);
                   });
    }

    listAddressAttribute(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM address_attribute', where, orderBy, limit);
        return this.database.query(sql, parameters);
    }
}
