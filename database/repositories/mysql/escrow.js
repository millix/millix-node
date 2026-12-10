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

    /**
     * keeps the receipt only if its sequence and total move forward. the
     * check and the write are one statement; the stored sequence is read
     * back alone, by idx_escrow_address_base.
     * @return {Promise<boolean>} true if the receipt is the latest stored
     */
    updateReceipt(addressBase, receipt, receiptSignature) {
        return this.database.query('UPDATE escrow SET `receipt` = ?, receipt_signature = ?, receipt_total_bytes = ?, receipt_sequence = ? ' +
                                   'WHERE address_base = ? AND receipt_sequence < ? AND receipt_total_bytes <= ?',
            [
                JSON.stringify(receipt),
                receiptSignature,
                receipt.total_bytes,
                receipt.sequence,
                addressBase,
                receipt.sequence,
                receipt.total_bytes
            ])
                   .then(() => this.database.query('SELECT receipt_sequence FROM escrow WHERE address_base = ? LIMIT 1', [addressBase]))
                   .then(rows => rows.length > 0 && Number(rows[0].receipt_sequence) === receipt.sequence);
    }

    // by idx_escrow_address_base
    updateFundingTransaction(addressBase, fundingTransactionID) {
        return this.database.query('UPDATE escrow SET funding_transaction_id = ? WHERE address_base = ?', [
            fundingTransactionID,
            addressBase
        ]).then(() => undefined);
    }

    // by idx_escrow_address_base
    updateStatus(addressBase, status) {
        return this.database.query('UPDATE escrow SET `status` = ? WHERE address_base = ?', [
            status,
            addressBase
        ]).then(() => undefined);
    }
}
