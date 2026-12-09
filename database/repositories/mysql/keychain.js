// The keychain repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import walletUtils from '../../../core/wallet/wallet-utils';
import Keychain from '../keychain';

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
}
