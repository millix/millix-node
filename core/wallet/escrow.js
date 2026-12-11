import _ from 'lodash';
import base58 from 'bs58';
import crypto from 'crypto';
import config from '../config/config';
import walletUtils from './wallet-utils';
import objectHash from '../crypto/object-hash';
import signature from '../crypto/signature';
import {NodeVersion} from '../utils/utils';
import ntp from '../ntp';

const TERMS_KEY_LIST   = [
    'version',
    'payer_public_key',
    'payee_public_key',
    'amount',
    'portion_bytes',
    'portion_amount',
    'unlock_date',
    'nonce'
].sort();
const MULTISIG_TERMS_KEY_LIST = [
    'version',
    'signer_public_key_list',
    'threshold',
    'unlock_date',
    'nonce'
].sort();
const RECEIPT_KEY_LIST = [
    'version',
    'escrow_address_base',
    'address_key_identifier',
    'total_bytes',
    'sequence',
    'receipt_date'
].sort();
// a storage receipt is a receipt that also names the file copy, the period
// it covers and the amount earned so far (net/cloud-storage.js)
const STORAGE_RECEIPT_KEY_LIST = [
    ...RECEIPT_KEY_LIST,
    'copy_id',
    'period_start',
    'period_end',
    'total_amount'
].sort();
// a machine receipt is a receipt that also names the rental, the period it
// covers, the whole hours owed in it and the amount earned so far: an hour
// is a portion, so total_bytes is total_hours portions (a virtual machine
// rented between two nodes, counted by the hour from each start, an hour
// begun an hour owed)
const MACHINE_RECEIPT_KEY_LIST = [
    ...RECEIPT_KEY_LIST,
    'rental_id',
    'period_start',
    'period_end',
    'total_hours',
    'total_amount'
].sort();

export const ESCROW_ACTION_CLAIM  = 'claim';
export const ESCROW_ACTION_REFUND = 'refund';
export const ESCROW_ACTION_CLOSE  = 'close';
export const ESCROW_ACTION_SIGN   = 'sign';


/**
 * an escrow locks millix so that neither side can take them alone.
 *
 * the escrow terms name a payer key and a payee key, the amount, the price
 * of each portion of data and the unlock date. the escrow address is derived
 * from the hash of the terms (address version ADDRESS_VERSION_ESCROW, key
 * identifier equal to the address base), so an output sent to it commits to
 * the terms without revealing them. a transaction that spends an escrow
 * output reveals the terms in its signed output metadata and must follow
 * one of three paths:
 *
 * - claim: signed by the payee key, carrying a receipt signed by the payer
 *   key. the payee may take the receipted portions, and every millix not yet
 *   earned must go back to the same escrow address.
 * - refund: signed by the payer key, dated at or after the unlock date.
 * - close: signed by both keys, any outputs.
 *
 * the payee key is the key of the payee wallet's key identifier, and a
 * receipt names the payee by that key identifier (address_key_identifier).
 * a receipt states the running total of bytes the payer acknowledges, and
 * earns whole portions of it. for data carried (the vpn) these are the bytes
 * received. for data kept (storage) they are the bytes the payee proved it
 * holds: a storage receipt is the same receipt with the file copy, the
 * period covered and the amount earned, which must be what its total earns
 * by the terms. for machine time (a rented virtual machine) a portion is an
 * hour: a machine receipt is the same receipt with the rental, the period
 * covered, the whole hours owed and the amount earned, its total being
 * those hours' portions and its amount what they earn by the terms. every
 * kind releases an escrow by the same claim.
 *
 * these rules run in walletUtils.isValidTransactionObject, so every node
 * applies them when it verifies a transaction.
 *
 * activation: a transaction that funds or spends an escrow is invalid when
 * dated before ESCROW_ACTIVATION_DATE. nodes before ESCROW_NODE_VERSION_MIN
 * reject the escrow address version, so up to activation every node agrees
 * that no escrow transaction is valid, and nothing changes for older nodes.
 * from activation on, older nodes cannot follow escrow spends: an output an
 * escrow transaction spent still looks unspent to them. so from then on
 * nodes refuse older nodes everything: no transaction is proxied, validated
 * or propagated through them, and their connections are closed at the
 * handshake (isNodeVersionAccepted).
 *
 * a multisig escrow (terms version ESCROW_MULTISIG_TERMS_VERSION) names any
 * number of signer keys, ascending and distinct, and a threshold m, with
 * 1 <= m <= n. its address is derived from the hash of its terms the same
 * way, with the same address version. anyone may fund it, from any number of
 * transactions. a spend follows one of two paths:
 *
 * - sign: signed by at least m distinct keys of the list, any outputs. each
 *   signer adds its own entry to the transaction signature list, as any
 *   signer of a transaction does.
 * - refund: dated at or after the unlock date, signed by a listed key or by
 *   a funder. the escrow entry carries the transactions that funded the
 *   spent outputs, and every millix goes back to the address that paid it
 *   in (the first input of its funding transaction that is not an escrow),
 *   all but the transaction fees.
 *
 * the same activation scheme applies: a multisig spend dated before
 * ESCROW_MULTISIG_ACTIVATION_DATE is invalid, and from then on nodes refuse
 * nodes before ESCROW_MULTISIG_NODE_VERSION_MIN everything. two-key escrows
 * (terms version ESCROW_TERMS_VERSION) are unchanged.
 */
class Escrow {

    _isPositiveInteger(value) {
        return Number.isInteger(value) && value > 0;
    }

    _isPublicKey(value) {
        try {
            return typeof value === 'string' && base58.decode(value).length === 33;
        }
        catch (e) {
            return false;
        }
    }

    isEscrowAddressVersion(addressVersion) {
        return addressVersion === config.ADDRESS_VERSION_ESCROW;
    }

    /**
     * true if an input or an output of the transaction is an escrow address
     */
    isEscrowTransaction(inputList = [], outputList = []) {
        return _.some(inputList, input => this.isEscrowAddressVersion(input.address_version)) ||
               _.some(outputList, output => this.isEscrowAddressVersion(output.address_version));
    }

    isActive(transactionDate) {
        return transactionDate >= config.ESCROW_ACTIVATION_DATE;
    }

    isMultisigActive(transactionDate) {
        return transactionDate >= config.ESCROW_MULTISIG_ACTIVATION_DATE;
    }

    _now() {
        return Math.floor(ntp.now().getTime() / 1000);
    }

    /**
     * the lowest handshake version of a node that may proxy, validate or
     * receive a transaction with these inputs and outputs: from activation
     * on, ESCROW_NODE_VERSION_MIN for every transaction, and from the
     * multisig activation on, ESCROW_MULTISIG_NODE_VERSION_MIN
     */
    getNodeVersionMin(inputList, outputList, nodeVersionMin) {
        const now = this._now();
        if (this.isMultisigActive(now)) {
            return NodeVersion.fromString(config.ESCROW_MULTISIG_NODE_VERSION_MIN);
        }
        return this.isActive(now) || this.isEscrowTransaction(inputList, outputList) ? NodeVersion.fromString(config.ESCROW_NODE_VERSION_MIN) : nodeVersionMin;
    }

    /**
     * true if the peer's handshake version is high enough for a transaction
     * with these inputs and outputs (or, without them, for any transaction)
     */
    isNodeVersionAccepted(ws, inputList = [], outputList = [], nodeVersionMin = new NodeVersion(0, 0, 0)) {
        return NodeVersion.ofNullable(NodeVersion.fromString(ws?.features?.version)).compareTo(this.getNodeVersionMin(inputList, outputList, nodeVersionMin)) >= 0;
    }

    isValidTerms(terms) {
        return _.isPlainObject(terms) &&
               _.isEqual(_.keys(terms).sort(), TERMS_KEY_LIST) &&
               terms.version === config.ESCROW_TERMS_VERSION &&
               this._isPublicKey(terms.payer_public_key) &&
               this._isPublicKey(terms.payee_public_key) &&
               terms.payer_public_key !== terms.payee_public_key &&
               this._isPositiveInteger(terms.amount) &&
               this._isPositiveInteger(terms.portion_bytes) &&
               terms.portion_bytes >= config.ESCROW_PORTION_BYTES_MIN &&
               this._isPositiveInteger(terms.portion_amount) &&
               terms.portion_amount <= terms.amount &&
               this._isPositiveInteger(terms.unlock_date) &&
               typeof terms.nonce === 'string' && /^[0-9a-f]{32}$/.test(terms.nonce);
    }

    isMultisigTerms(terms) {
        return _.isPlainObject(terms) && terms.version === config.ESCROW_MULTISIG_TERMS_VERSION;
    }

    /**
     * multisig terms: 1 to ESCROW_MULTISIG_SIGNER_MAX signer keys, in
     * ascending order with none twice (one set of signers, one address), and
     * a threshold between 1 and the number of signers
     */
    isValidMultisigTerms(terms) {
        const signerList = terms?.signer_public_key_list;
        return _.isPlainObject(terms) &&
               _.isEqual(_.keys(terms).sort(), MULTISIG_TERMS_KEY_LIST) &&
               terms.version === config.ESCROW_MULTISIG_TERMS_VERSION &&
               Array.isArray(signerList) &&
               signerList.length >= 1 && signerList.length <= config.ESCROW_MULTISIG_SIGNER_MAX &&
               _.every(signerList, (key, index) => this._isPublicKey(key) && (index === 0 || signerList[index - 1] < key)) &&
               Number.isInteger(terms.threshold) && terms.threshold >= 1 && terms.threshold <= signerList.length &&
               this._isPositiveInteger(terms.unlock_date) &&
               typeof terms.nonce === 'string' && /^[0-9a-f]{32}$/.test(terms.nonce);
    }

    /**
     * new multisig terms for these signer keys (any order; a key given twice
     * is listed once) and threshold
     */
    newMultisigTerms(signerPublicKeyList, threshold, unlockDate) {
        return {
            version               : config.ESCROW_MULTISIG_TERMS_VERSION,
            signer_public_key_list: _.uniq(signerPublicKeyList).sort(),
            threshold,
            unlock_date           : unlockDate,
            nonce                 : crypto.randomBytes(16).toString('hex')
        };
    }

    getAddressBaseFromTerms(terms) {
        return walletUtils.getAddressFromPublicKey(objectHash.getHashBuffer(terms));
    }

    /**
     * @param terms
     * @return {{address_base, address_version, address_key_identifier, address}}
     */
    getEscrowAddress(terms) {
        const addressBase = this.getAddressBaseFromTerms(terms);
        return {
            address_base          : addressBase,
            address_version       : config.ADDRESS_VERSION_ESCROW,
            address_key_identifier: addressBase,
            address               : `${addressBase}${config.ADDRESS_VERSION_ESCROW}${addressBase}`
        };
    }

    getAddressFromPublicKey(publicKey) {
        return walletUtils.getAddressFromPublicKey(base58.decode(publicKey));
    }

    /**
     * the amount the payee has earned for totalBytes: whole portions only,
     * never more than the escrow amount
     */
    getEarnedAmount(terms, totalBytes) {
        return Math.min(terms.amount, Math.floor(totalBytes / terms.portion_bytes) * terms.portion_amount);
    }

    getBytesCovered(terms) {
        return Math.floor(terms.amount / terms.portion_amount) * terms.portion_bytes;
    }

    signReceipt(receipt, privateKeyBuffer) {
        return signature.sign(objectHash.getHashBuffer(receipt), privateKeyBuffer);
    }

    isStorageReceipt(receipt) {
        return _.isPlainObject(receipt) && _.isEqual(_.keys(receipt).sort(), STORAGE_RECEIPT_KEY_LIST);
    }

    /**
     * the fields a storage receipt adds: the copy, a period that does not
     * end before it starts, and the amount its total earns by the terms
     */
    _isValidStorageReceipt(terms, receipt) {
        return typeof receipt.copy_id === 'string' && /^[0-9a-f]{32}$/.test(receipt.copy_id) &&
               this._isPositiveInteger(receipt.period_start) &&
               Number.isInteger(receipt.period_end) && receipt.period_end >= receipt.period_start &&
               receipt.total_amount === this.getEarnedAmount(terms, receipt.total_bytes);
    }

    isMachineReceipt(receipt) {
        return _.isPlainObject(receipt) && _.isEqual(_.keys(receipt).sort(), MACHINE_RECEIPT_KEY_LIST);
    }

    /**
     * the fields a machine receipt adds: the rental (its id at the host, 12
     * to 64 hex characters), a period that does not end before it starts,
     * the whole hours owed, a total of exactly that many portions, and the
     * amount that total earns by the terms
     */
    _isValidMachineReceipt(terms, receipt) {
        return typeof receipt.rental_id === 'string' && /^[0-9a-f]{12,64}$/.test(receipt.rental_id) &&
               this._isPositiveInteger(receipt.period_start) &&
               Number.isInteger(receipt.period_end) && receipt.period_end >= receipt.period_start &&
               Number.isInteger(receipt.total_hours) && receipt.total_hours >= 0 &&
               receipt.total_bytes === receipt.total_hours * terms.portion_bytes &&
               receipt.total_amount === this.getEarnedAmount(terms, receipt.total_bytes);
    }

    isValidReceipt(terms, receipt, receiptSignature, addressBase) {
        try {
            return _.isPlainObject(receipt) &&
                   (_.isEqual(_.keys(receipt).sort(), RECEIPT_KEY_LIST) || (this.isStorageReceipt(receipt) && this._isValidStorageReceipt(terms, receipt)) ||
                    (this.isMachineReceipt(receipt) && this._isValidMachineReceipt(terms, receipt))) &&
                   receipt.version === config.ESCROW_RECEIPT_VERSION &&
                   receipt.escrow_address_base === addressBase &&
                   receipt.address_key_identifier === this.getAddressFromPublicKey(terms.payee_public_key) &&
                   Number.isInteger(receipt.total_bytes) && receipt.total_bytes >= 0 &&
                   this._isPositiveInteger(receipt.sequence) &&
                   this._isPositiveInteger(receipt.receipt_date) &&
                   typeof receiptSignature === 'string' &&
                   signature.verify(objectHash.getHashBuffer(receipt), receiptSignature, terms.payer_public_key);
        }
        catch (e) {
            return false;
        }
    }

    /**
     * true if the transaction carries a signature by publicKey whose
     * signature address is the address of that key. the signatures
     * themselves are verified by isValidTransactionObject.
     */
    _isSignedBy(transaction, publicKey) {
        const addressBase = this.getAddressFromPublicKey(publicKey);
        return _.some(transaction.transaction_signature_list, transactionSignature =>
            transactionSignature.address_base === addressBase &&
            transactionSignature.address_attribute &&
            transactionSignature.address_attribute.key_public === publicKey);
    }

    /**
     * the number of distinct keys of the list that sign the transaction
     */
    _countSigners(transaction, publicKeyList) {
        return _.filter(_.uniq(publicKeyList), publicKey => this._isSignedBy(transaction, publicKey)).length;
    }

    _getOutputAddress(output) {
        return `${output.address_base}${output.address_version}${output.address_key_identifier}`;
    }

    /**
     * what each funder put into the multisig escrows the transaction
     * refunds: every spent output is looked up in the funding transaction the
     * escrow entry carries, which must hash to the output's transaction id.
     * the funder is the first input of that transaction that is not an
     * escrow. null if an output cannot be traced to a funder.
     * @return {Map<string, {address_base, amount}>|null} by funder address
     */
    _getMultisigFunderMap(transaction, refundList) {
        const funderMap = new Map();
        for (const {addressBase, escrowEntry, inputList} of refundList) {
            const fundingList = escrowEntry.funding_transaction_list;
            if (!Array.isArray(fundingList) || fundingList.length === 0 ||
                _.uniq(_.map(fundingList, fundingTransaction => fundingTransaction?.transaction_id)).length !== fundingList.length) {
                return null;
            }
            const fundingMap = new Map();
            for (const fundingTransaction of fundingList) {
                if (!_.isPlainObject(fundingTransaction) || !walletUtils.isValidTransactionHash(fundingTransaction)) {
                    return null;
                }
                fundingMap.set(fundingTransaction.transaction_id, fundingTransaction);
            }
            // every funding transaction pays one of the spent outputs
            if (!_.every(fundingList, fundingTransaction => _.some(inputList, input => input.output_transaction_id === fundingTransaction.transaction_id))) {
                return null;
            }
            for (const input of inputList) {
                const fundingTransaction = fundingMap.get(input.output_transaction_id);
                const output             = fundingTransaction && _.find(fundingTransaction.transaction_output_list, {output_position: input.output_position});
                if (!output || output.address_base !== addressBase || output.address_version !== input.address_version ||
                    output.address_key_identifier !== input.address_key_identifier || !this._isPositiveInteger(output.amount)) {
                    return null;
                }
                const funderInput = _.find(_.sortBy(fundingTransaction.transaction_input_list, 'input_position'), fundingInput => !this.isEscrowAddressVersion(fundingInput.address_version));
                if (!funderInput) {
                    return null;
                }
                const funderAddress = this._getOutputAddress(funderInput);
                const funder        = funderMap.get(funderAddress) || {
                    address_base: funderInput.address_base,
                    amount      : 0
                };
                funder.amount += output.amount;
                funderMap.set(funderAddress, funder);
            }
        }
        return funderMap;
    }

    /**
     * a multisig refund: every millix of the refunded escrow outputs goes
     * back to the address that paid it in, all but the fees, and a listed key
     * or a funder signs it
     */
    _isValidMultisigRefund(transaction, refundList) {
        const funderMap = this._getMultisigFunderMap(transaction, refundList);
        if (!funderMap) {
            return false;
        }

        const signerAddressSet = new Set(_.map(transaction.transaction_signature_list, transactionSignature => transactionSignature.address_base));
        const isSignedByListedKey = _.some(refundList, ({escrowEntry}) => this._countSigners(transaction, escrowEntry.terms.signer_public_key_list) > 0);
        const isSignedByFunder    = _.some([...funderMap.values()], funder => signerAddressSet.has(funder.address_base));
        if (!isSignedByListedKey && !isSignedByFunder) {
            return false;
        }

        const feeAmount = _.sum(_.map(_.filter(transaction.transaction_output_list, output => output.output_position < 0), output => output.amount));
        let shortAmount = 0;
        for (const [funderAddress, funder] of funderMap) {
            const amountReturned = _.sum(_.map(_.filter(transaction.transaction_output_list, output => output.output_position >= 0 && this._getOutputAddress(output) === funderAddress), output => output.amount));
            shortAmount += Math.max(0, funder.amount - amountReturned);
        }
        return shortAmount <= feeAmount;
    }

    /**
     * checks every escrow input of a transaction against the escrow rules.
     * must run after the transaction signatures were verified.
     * @param transaction
     * @param transactionDate unix time in seconds
     * @return {boolean}
     */
    isValidEscrowSpend(transaction, transactionDate) {
        const escrowInputList = _.filter(transaction.transaction_input_list, input => this.isEscrowAddressVersion(input.address_version));
        if (escrowInputList.length === 0) {
            return true;
        }

        // the terms and receipts travel in the output metadata, which is
        // only signed from transaction version 3. refresh transactions
        // cannot spend escrow outputs.
        const version       = transaction.version;
        const versionType   = version.charAt(1);
        const versionNumber = parseInt(version.substring(2, version.length - 1));
        if (versionType !== 'a' || !(versionNumber >= 3)) {
            return false;
        }

        const escrowList = transaction.transaction_output_attribute?.transaction_output_metadata?.escrow;
        if (!Array.isArray(escrowList)) {
            return false;
        }

        const addressBaseList = _.uniq(_.map(escrowInputList, input => input.address_base));
        if (escrowList.length !== addressBaseList.length) {
            return false;
        }

        // multisig refunds are checked together, so that a funder of two
        // refunded escrows is owed both amounts
        const multisigRefundList = [];
        try {
            const isValid = _.every(addressBaseList, addressBase => {
                const escrowEntryList = _.filter(escrowList, entry => _.isPlainObject(entry) && entry.address_base === addressBase);
                if (escrowEntryList.length !== 1) {
                    return false;
                }

                const escrowEntry = escrowEntryList[0];
                const terms       = escrowEntry.terms;
                if (this.isMultisigTerms(terms)) {
                    if (!this.isMultisigActive(transactionDate) || !this.isValidMultisigTerms(terms) || this.getAddressBaseFromTerms(terms) !== addressBase ||
                        !_.every(escrowInputList, input => input.address_base !== addressBase || input.address_key_identifier === addressBase)) {
                        return false;
                    }
                    switch (escrowEntry.action) {
                        case ESCROW_ACTION_SIGN:
                            return this._countSigners(transaction, terms.signer_public_key_list) >= terms.threshold;
                        case ESCROW_ACTION_REFUND:
                            if (transactionDate < terms.unlock_date) {
                                return false;
                            }
                            multisigRefundList.push({
                                addressBase,
                                escrowEntry,
                                inputList: _.filter(escrowInputList, input => input.address_base === addressBase)
                            });
                            return true;
                        default:
                            return false;
                    }
                }

                if (!this.isValidTerms(terms) || this.getAddressBaseFromTerms(terms) !== addressBase ||
                    !_.every(escrowInputList, input => input.address_base !== addressBase || input.address_key_identifier === addressBase)) {
                    return false;
                }

                switch (escrowEntry.action) {
                    case ESCROW_ACTION_REFUND:
                        return transactionDate >= terms.unlock_date && this._isSignedBy(transaction, terms.payer_public_key);
                    case ESCROW_ACTION_CLOSE:
                        return this._isSignedBy(transaction, terms.payer_public_key) && this._isSignedBy(transaction, terms.payee_public_key);
                    case ESCROW_ACTION_CLAIM: {
                        if (!this._isSignedBy(transaction, terms.payee_public_key) ||
                            !this.isValidReceipt(terms, escrowEntry.receipt, escrowEntry.receipt_signature, addressBase)) {
                            return false;
                        }
                        // whatever the receipt does not cover goes back to
                        // the escrow address
                        const amountReturned = _.sum(_.map(_.filter(transaction.transaction_output_list, output =>
                            output.address_base === addressBase &&
                            output.address_version === config.ADDRESS_VERSION_ESCROW &&
                            output.address_key_identifier === addressBase), output => output.amount));
                        return amountReturned >= terms.amount - this.getEarnedAmount(terms, escrowEntry.receipt.total_bytes);
                    }
                    default:
                        return false;
                }
            });
            return isValid && (multisigRefundList.length === 0 || this._isValidMultisigRefund(transaction, multisigRefundList));
        }
        catch (e) {
            return false;
        }
    }
}


export default new Escrow();
