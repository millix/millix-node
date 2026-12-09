// The keychain repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import walletUtils from '../../../core/wallet/wallet-utils';
import {Database} from '../../database';
import Keychain from '../keychain';

// a keychain address with its attributes, a row per attribute
const ADDRESS_ROWS = `SELECT ka.address, ka.address_base, ka.address_version, ka.address_key_identifier, k.wallet_id, k.address_position, k.is_change, ka.create_date,
                             atp.attribute_type, at.value AS attribute_value, at.status AS attribute_status
                      FROM keychain AS k INNER JOIN keychain_address AS ka ON k.address_base = ka.address_base
                      LEFT JOIN address_attribute AS at ON at.address_base = k.address_base
                      LEFT JOIN address_attribute_type AS atp ON atp.address_attribute_type_id = at.address_attribute_type_id`;

function placeholders(list) {
    return list.map(() => '?').join(', ');
}

export default class KeychainMysql extends Keychain {
    addAddress(walletID, isChange, addressPosition, addressBase, addressVersion, addressKeyIdentifier, addressAttribute, status = 1) {
        const address    = addressBase + addressVersion + addressKeyIdentifier;
        const attributes = [];
        let typeMissing  = false;
        for (const [attributeName, attributeValue] of Object.entries(addressAttribute)) {
            const attributeTypeID = this.normalizationRepository.get(attributeName);
            if (!attributeTypeID) {
                typeMissing = true;
            }
            // a public key is saved only when it is the address's own
            else if (attributeName !== 'key_public' || walletUtils.isValidAddressPublicKey(addressBase, attributeValue)) {
                attributes.push([attributeTypeID, attributeValue]);
            }
        }
        return this.database.call('keychain_add_address', [
            walletID,
            isChange,
            addressPosition,
            addressBase,
            addressVersion,
            addressKeyIdentifier,
            status,
            this.normalizationRepository.get('key_public') || null,
            JSON.stringify(attributes)
        ]).then(([[refused]]) => {
            if (typeMissing) {
                return Promise.reject('[keychain] attribute type id not found');
            }
            if (refused.keychain_failed && refused.keychain_address_failed) {
                return Promise.reject(new Error(`[keychain] address ${address} is already in the keychain`));
            }
            return {
                address,
                wallet_id             : walletID,
                address_base          : addressBase,
                address_version       : addressVersion,
                address_key_identifier: addressKeyIdentifier,
                is_change             : isChange,
                address_position      : addressPosition,
                address_attribute     : addressAttribute
            };
        });
    }

    getNextAddressPosition(walletID) {
        return this.database.query('SELECT MAX(address_position) AS address_position FROM keychain WHERE wallet_id = ?', [walletID])
                   .then(([row]) => row.address_position !== undefined ? row.address_position + 1 : undefined);
    }

    getAddresses(addresses) {
        return this.database.query(`${ADDRESS_ROWS} WHERE ka.address IN (${placeholders(addresses)})`, addresses)
                   .then(rows => this._processAddressList(rows));
    }

    getAddressesByAddressBase(addressBaseList) {
        return this.database.query(`${ADDRESS_ROWS} WHERE ka.address_base IN (${placeholders(addressBaseList)})`, addressBaseList)
                   .then(rows => this._processAddressList(rows));
    }

    getAddress(address) {
        return this.database.query(`SELECT ka.address, ka.address_base, ka.address_version, ka.address_key_identifier, k.wallet_id, k.address_position, k.is_change, ka.status, ka.create_date,
                                           atp.attribute_type, at.value AS attribute_value, at.status AS attribute_status
                                    FROM keychain AS k INNER JOIN keychain_address AS ka ON k.address_base = ka.address_base
                                    LEFT JOIN address_attribute AS at ON at.address_base = k.address_base
                                    LEFT JOIN address_attribute_type AS atp ON atp.address_attribute_type_id = at.address_attribute_type_id
                                    WHERE ka.address = ?`, [address])
                   .then(rows => this._processAddress(rows));
    }

    activateAndGetNextAddress(walletId) {
        return this.database.call('keychain_activate_and_get_next_address', [walletId])
                   .then(([rows]) => {
                       const nextAddress = this._processAddressList(rows || [])[0];
                       if (!nextAddress) {
                           return Promise.reject();
                       }
                       nextAddress.status = 1;
                       return nextAddress;
                   });
    }

    getWalletDefaultKeyIdentifier(walletID) {
        return this.database.query('SELECT address_base AS address_key_identifier FROM keychain WHERE wallet_id = ? AND is_change = 0 AND address_position = 0', [walletID])
                   .then(([row]) => row ? row.address_key_identifier : null, () => null);
    }

    getWalletKnownKeyIdentifier() {
        return this.database.query('SELECT DISTINCT address_base AS address_key_identifier FROM keychain WHERE is_change = 0 AND address_position = 0')
                   .then(rows => new Set(rows.map(row => row.address_key_identifier)), () => new Set());
    }

    getWalletAddresses(walletID) {
        return this.database.query(`SELECT ka.address, ka.address_base, ka.address_version, ka.address_key_identifier, k.wallet_id, k.address_position, k.is_change, k.create_date,
                                           atp.attribute_type, at.value AS attribute_value, at.status AS attribute_status
                                    FROM keychain AS k INNER JOIN keychain_address AS ka ON k.address_base = ka.address_base
                                    LEFT JOIN address_attribute AS at ON at.address_base = k.address_base
                                    LEFT JOIN address_attribute_type AS atp ON atp.address_attribute_type_id = at.address_attribute_type_id
                                    WHERE k.wallet_id = ?`, [walletID])
                   .then(rows => this._processAddressList(rows));
    }

    listWalletAddresses(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery(`SELECT ka.address, ka.address_base, ka.address_version, ka.address_key_identifier, k.wallet_id, k.address_position, k.is_change, ka.status, ka.create_date,
                                              atp.attribute_type, at.value AS attribute_value, at.status AS attribute_status
                                       FROM keychain AS k INNER JOIN keychain_address AS ka ON k.address_base = ka.address_base
                                       LEFT JOIN address_attribute AS at ON at.address_base = k.address_base
                                       LEFT JOIN address_attribute_type AS atp ON atp.address_attribute_type_id = at.address_attribute_type_id`, where, 'ka.' + orderBy, limit);
        return this.database.query(sql, parameters)
                   .then(rows => this._processAddressList(rows));
    }
}
