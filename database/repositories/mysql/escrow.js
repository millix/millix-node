// The escrow repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Escrow from '../escrow';
import {Database} from '../../database';

export default class EscrowMysql extends Escrow {

    /**
     * an escrow already stored under its address is kept as it is: the
     * duplicate key alone is passed over, any other refusal is an error
     * @param payeeKeyIdentifier the key identifier of the payee's wallet
     */
    addEscrow(escrowAddress, addressBase, role, payeeKeyIdentifier, terms, fundingTransactionID) {
        return this.database.query('INSERT INTO escrow (escrow_address, address_base, `role`, payee_key_identifier, `terms`, funding_transaction_id, unlock_date) VALUES (?, ?, ?, ?, ?, ?, ?) ' +
                                   'ON DUPLICATE KEY UPDATE escrow_address = escrow_address',
            [
                escrowAddress,
                addressBase,
                role,
                payeeKeyIdentifier,
                JSON.stringify(terms),
                fundingTransactionID || null,
                terms.unlock_date
            ]).then(() => undefined);
    }

    // reads by idx_escrow_address_base
    getEscrow(addressBase) {
        return this.database.query('SELECT * FROM escrow WHERE address_base = ? LIMIT 1', [addressBase])
                   .then(rows => this._parse(rows[0]));
    }

    // the node lists by status (idx_escrow_status)
    listEscrow(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM escrow', where, orderBy, limit);
        return this.database.query(sql, parameters)
                   .then(rows => rows.map(row => this._parse(row)));
    }
}
