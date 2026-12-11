import {after, before, describe, test} from 'node:test';
import assert from 'node:assert/strict';
import _ from 'lodash';
import config from '../core/config/config';
import walletUtils from '../core/wallet/wallet-utils';
import objectHash from '../core/crypto/object-hash';
import escrow from '../core/wallet/escrow';
import {
    buildTransaction,
    escrowInput,
    isValidTransaction,
    newKey,
    newNonce,
    now,
    setEscrowActivationDate,
    stubRepositories,
    VERSION,
    walletAddress
} from './helper';

const startDate = now();
const other     = newKey();
const receiver  = newKey();

function newSignerList(count) {
    return _.times(count, () => newKey());
}

function multisigTerms(signerList, threshold, overrides = {}) {
    return {
        ...escrow.newMultisigTerms(_.map(signerList, signer => signer.public_key), threshold, startDate + 600),
        ...overrides
    };
}

function escrowOutput(escrowAddress, amount) {
    return {
        address_base          : escrowAddress.address_base,
        address_version       : escrowAddress.address_version,
        address_key_identifier: escrowAddress.address_key_identifier,
        amount
    };
}

function walletOutput(key, amount) {
    return {
        ...walletAddress(key),
        amount
    };
}

/**
 * a transaction by which funder pays amount into the escrow (output
 * position 0), from one of its wallet outputs
 */
function fund(escrowAddress, funder, amount, transactionDate = startDate - 120) {
    return buildTransaction({
        inputList : [escrowInput(walletAddress(funder), amount + config.TRANSACTION_FEE_PROXY, transactionDate - 60)],
        outputList: [escrowOutput(escrowAddress, amount)],
        signerList: [funder],
        transactionDate
    });
}

/**
 * the escrow output a funding transaction created, as an input
 */
function fundedInput(fundingTransaction, outputPosition = 0) {
    const output = _.find(fundingTransaction.transaction_output_list, {output_position: outputPosition});
    return {
        output_transaction_id  : fundingTransaction.transaction_id,
        output_position        : outputPosition,
        output_transaction_date: fundingTransaction.transaction_date,
        output_shard_id        : fundingTransaction.shard_id,
        address_base           : output.address_base,
        address_version        : output.address_version,
        address_key_identifier : output.address_key_identifier
    };
}

function spend({terms, inputList, outputList, signerList, entry, transactionDate = startDate}) {
    const escrowAddress = escrow.getEscrowAddress(terms);
    return buildTransaction({
        inputList : inputList || [escrowInput(escrowAddress, 700000)],
        outputList,
        signerList,
        transactionDate,
        metadata  : {
            escrow: [
                {
                    address_base: escrowAddress.address_base,
                    terms,
                    ...entry
                }
            ]
        }
    });
}

function sign(terms, signerList, outputList = [walletOutput(receiver, 699000)]) {
    return spend({terms, outputList, signerList, entry: {action: 'sign'}});
}

let restoreRepositories, restoreActivationDate, multisigActivationDate;
before(() => {
    restoreRepositories                    = stubRepositories();
    restoreActivationDate                  = setEscrowActivationDate(0);
    multisigActivationDate                 = config.ESCROW_MULTISIG_ACTIVATION_DATE;
    config.ESCROW_MULTISIG_ACTIVATION_DATE = 0;
});
after(() => {
    restoreRepositories();
    restoreActivationDate();
    config.ESCROW_MULTISIG_ACTIVATION_DATE = multisigActivationDate;
});


describe('multisig escrow terms', () => {
    const signerList = newSignerList(3);
    const terms      = multisigTerms(signerList, 2);

    test('accepts well formed terms, from 1 signer up to ESCROW_MULTISIG_SIGNER_MAX', () => {
        assert.ok(escrow.isValidMultisigTerms(terms));
        assert.ok(escrow.isValidMultisigTerms(multisigTerms(newSignerList(1), 1)));
        assert.ok(escrow.isValidMultisigTerms(multisigTerms(newSignerList(config.ESCROW_MULTISIG_SIGNER_MAX), config.ESCROW_MULTISIG_SIGNER_MAX)));
    });

    test('lists the signers in ascending order, a key given twice once', () => {
        const keyList = [signerList[2].public_key, signerList[0].public_key, signerList[2].public_key, signerList[1].public_key];
        const built   = escrow.newMultisigTerms(keyList, 2, startDate + 600);
        assert.deepEqual(built.signer_public_key_list, _.uniq(keyList).sort());
        assert.ok(escrow.isValidMultisigTerms(built));
    });

    test('the address is derived from the hash of the terms, with the escrow address version', () => {
        const escrowAddress = escrow.getEscrowAddress(terms);
        assert.equal(escrowAddress.address_base, walletUtils.getAddressFromPublicKey(objectHash.getHashBuffer(terms)));
        assert.equal(escrowAddress.address_version, config.ADDRESS_VERSION_ESCROW);
        assert.equal(escrowAddress.address_key_identifier, escrowAddress.address_base);
        assert.notEqual(escrow.getAddressBaseFromTerms({...terms, threshold: 3}), escrowAddress.address_base);
        assert.notEqual(escrow.getAddressBaseFromTerms({...terms, nonce: newNonce()}), escrowAddress.address_base);
    });

    test('two-key terms are not multisig terms, and multisig terms are not two-key terms', () => {
        assert.equal(escrow.isMultisigTerms(terms), true);
        assert.equal(escrow.isValidTerms(terms), false);
        assert.equal(escrow.isMultisigTerms({version: config.ESCROW_TERMS_VERSION}), false);
    });

    const sortedKeyList = terms.signer_public_key_list;
    for (const [name, change] of [
        ['no signer is listed', {signer_public_key_list: []}],
        ['a signer is listed twice', {signer_public_key_list: [sortedKeyList[0], sortedKeyList[0], sortedKeyList[1]].sort()}],
        ['the signers are not in ascending order', {signer_public_key_list: [...sortedKeyList].reverse()}],
        ['a signer is not a key', {signer_public_key_list: [...sortedKeyList, 'not-a-key'].sort()}],
        ['there are more signers than ESCROW_MULTISIG_SIGNER_MAX', {signer_public_key_list: _.map(newSignerList(config.ESCROW_MULTISIG_SIGNER_MAX + 1), 'public_key').sort(), threshold: 1}],
        ['the threshold is 0', {threshold: 0}],
        ['the threshold is above the number of signers', {threshold: 4}],
        ['the threshold is not an integer', {threshold: 1.5}],
        ['the unlock date is missing', {unlock_date: undefined}],
        ['the nonce is not 16 hex bytes', {nonce: 'abc'}],
        ['there is an extra field', {note: 'x'}]
    ]) {
        test(`refuses terms where ${name}`, () => {
            const changed = {...terms, ...change};
            Object.keys(changed).forEach(key => changed[key] === undefined && delete changed[key]);
            assert.equal(escrow.isValidMultisigTerms(changed), false);
        });
    }
});

describe('multisig escrow sign (walletUtils.isValidTransactionObject)', () => {
    const three = newSignerList(3);
    const seven = newSignerList(7);
    const one   = newSignerList(1);

    const cases = [
        ['2 of 3: two listed keys sign, any outputs', true, () => sign(multisigTerms(three, 2), [three[0], three[2]])],
        ['2 of 3: all three sign', true, () => sign(multisigTerms(three, 2), three)],
        ['2 of 3: one listed key alone (below the threshold)', false, () => sign(multisigTerms(three, 2), [three[1]])],
        ['2 of 3: one listed key twice counts once', false, () => sign(multisigTerms(three, 2), [three[1], three[1]])],
        ['2 of 3: one listed key and a key not listed', false, () => sign(multisigTerms(three, 2), [three[0], other])],
        ['2 of 3: only keys not listed', false, () => sign(multisigTerms(three, 2), [other, receiver])],
        ['2 of 3: a listed key labeled with another address (address not derived from its key)', false,
            () => sign(multisigTerms(three, 2), [three[0], {...three[1], address_base: other.address_base}])],
        ['6 of 7 (a 6-player table and the app): six sign', true, () => sign(multisigTerms(seven, 6), seven.slice(1))],
        ['6 of 7: five sign', false, () => sign(multisigTerms(seven, 6), seven.slice(2))],
        ['6 of 7: five sign and a key not listed', false, () => sign(multisigTerms(seven, 6), [...seven.slice(2), other])],
        ['6 of 7: five sign, one of them twice', false, () => sign(multisigTerms(seven, 6), [...seven.slice(2), seven[2]])],
        ['1 of 1: its key signs', true, () => sign(multisigTerms(one, 1), one)],
        ['1 of 1: another key signs', false, () => sign(multisigTerms(one, 1), [other])],
        ['2 of 3: the payout split between several wallets and back to the escrow', true,
            () => {
                const terms = multisigTerms(three, 2);
                return sign(terms, [three[0], three[1]], [walletOutput(receiver, 300000), walletOutput(other, 199000), escrowOutput(escrow.getEscrowAddress(terms), 200000)]);
            }],
        ['2 of 3: terms changed (threshold 1), address no longer matches', false,
            () => {
                const terms = multisigTerms(three, 2);
                return spend({
                    terms     : {...terms, threshold: 1},
                    inputList : [escrowInput(escrow.getEscrowAddress(terms), 700000)],
                    outputList: [walletOutput(receiver, 699000)],
                    signerList: [three[0]],
                    entry     : {action: 'sign'}
                });
            }],
        ['2 of 3: escrow entry changed after the transaction was signed', false,
            () => {
                const transaction = sign(multisigTerms(three, 2), [three[0], three[2]]);
                transaction.transaction_output_attribute.transaction_output_metadata.escrow[0].terms.threshold = 1;
                return transaction;
            }],
        ['2 of 3: unknown action', false,
            () => spend({terms: multisigTerms(three, 2), outputList: [walletOutput(receiver, 699000)], signerList: three, entry: {action: 'close'}})],
        ['2 of 3: a claim (a two-key path)', false,
            () => spend({terms: multisigTerms(three, 2), outputList: [walletOutput(receiver, 699000)], signerList: three, entry: {action: 'claim'}})]
    ];

    for (const [name, expected, build] of cases) {
        test(`${expected ? 'accepts' : 'refuses'} ${name}`, () => assert.equal(isValidTransaction(build()), expected));
    }

    test('128 of 128: every listed key signs', () => {
        const signerList = newSignerList(config.ESCROW_MULTISIG_SIGNER_MAX);
        const terms      = multisigTerms(signerList, config.ESCROW_MULTISIG_SIGNER_MAX);
        assert.equal(isValidTransaction(sign(terms, signerList)), true);
        assert.equal(isValidTransaction(sign(terms, signerList.slice(1))), false);
    });

    test('a spend of a multisig escrow and a wallet output needs the wallet owner too', () => {
        const terms         = multisigTerms(three, 2);
        const escrowAddress = escrow.getEscrowAddress(terms);
        const build         = signerList => spend({
            terms,
            inputList : [escrowInput(escrowAddress, 700000, startDate - 60, 0), escrowInput(walletAddress(other), 10000, startDate - 60, 1)],
            outputList: [walletOutput(receiver, 709000)],
            signerList,
            entry     : {action: 'sign'}
        });
        assert.equal(isValidTransaction(build([three[0], three[1], other])), true);
        assert.equal(isValidTransaction(build([three[0], three[1]])), false);
    });

    test('a two-key escrow spend is unchanged', () => {
        const payer         = newKey();
        const payee         = newKey();
        const terms         = {
            version         : config.ESCROW_TERMS_VERSION,
            payer_public_key: payer.public_key,
            payee_public_key: payee.public_key,
            amount          : 200000,
            portion_bytes   : 102400,
            portion_amount  : 20000,
            unlock_date     : startDate + 600,
            nonce           : newNonce()
        };
        const escrowAddress = escrow.getEscrowAddress(terms);
        const close         = signerList => buildTransaction({
            inputList : [escrowInput(escrowAddress, 200000)],
            outputList: [walletOutput(receiver, 199000)],
            signerList,
            metadata  : {escrow: [{address_base: escrowAddress.address_base, terms, action: 'close'}]}
        });
        assert.equal(isValidTransaction(close([payer, payee])), true);
        assert.equal(isValidTransaction(close([payer])), false);
    });
});

describe('multisig escrow refund (walletUtils.isValidTransactionObject)', () => {
    const signerList    = newSignerList(3);
    const terms         = multisigTerms(signerList, 2);
    const escrowAddress = escrow.getEscrowAddress(terms);
    const funderA       = newKey();
    const funderB       = newKey();
    const funderC       = newKey();
    const fundingA      = fund(escrowAddress, funderA, 300000);
    const fundingB      = fund(escrowAddress, funderB, 200000);
    const fundingC      = fund(escrowAddress, funderC, 100000);
    const fundingA2     = fund(escrowAddress, funderA, 50000, startDate - 100);
    const fee           = config.TRANSACTION_FEE_PROXY;

    function refund({fundingList, outputList, signers, transactionDate = terms.unlock_date, entryFundingList = fundingList, inputList}) {
        return spend({
            terms,
            inputList : inputList || _.map(fundingList, fundingTransaction => fundedInput(fundingTransaction)),
            outputList,
            signerList: signers,
            transactionDate,
            entry     : entryFundingList ? {
                action                  : 'refund',
                funding_transaction_list: entryFundingList
            } : {action: 'refund'}
        });
    }

    const cases = [
        ['one funder signs at the unlock date and takes back what it put in, less the fee', true,
            () => refund({fundingList: [fundingA], outputList: [walletOutput(funderA, 300000 - fee)], signers: [funderA]})],
        ['one funder, one second before the unlock date', false,
            () => refund({fundingList: [fundingA], outputList: [walletOutput(funderA, 300000 - fee)], signers: [funderA], transactionDate: terms.unlock_date - 1})],
        ['several funders: each gets back what it put in, the one who sends it pays the fee', true,
            () => refund({
                fundingList: [fundingA, fundingB, fundingC],
                outputList : [walletOutput(funderA, 300000 - fee), walletOutput(funderB, 200000), walletOutput(funderC, 100000)],
                signers    : [funderA]
            })],
        ['several funders: a listed signer sends it', true,
            () => refund({
                fundingList: [fundingA, fundingB, fundingC],
                outputList : [walletOutput(funderA, 300000), walletOutput(funderB, 200000), walletOutput(funderC, 100000 - fee)],
                signers    : [signerList[1]]
            })],
        ['several funders: a funder that paid in twice gets both back', true,
            () => refund({
                fundingList: [fundingA, fundingA2, fundingB],
                outputList : [walletOutput(funderA, 350000 - fee), walletOutput(funderB, 200000)],
                signers    : [funderB]
            })],
        ['several funders: one funder is paid another funder\'s share', false,
            () => refund({
                fundingList: [fundingA, fundingB, fundingC],
                outputList : [walletOutput(funderA, 400000 - fee), walletOutput(funderB, 200000)],
                signers    : [funderA]
            })],
        ['several funders: a part goes to a wallet that did not fund it', false,
            () => refund({
                fundingList: [fundingA, fundingB],
                outputList : [walletOutput(funderA, 300000 - fee), walletOutput(funderB, 100000), walletOutput(other, 100000)],
                signers    : [funderA]
            })],
        ['sent by a key that is neither listed nor a funder', false,
            () => refund({fundingList: [fundingA, fundingB], outputList: [walletOutput(funderA, 300000), walletOutput(funderB, 200000 - fee)], signers: [other]})],
        ['without the funding transactions', false,
            () => refund({fundingList: [fundingA], entryFundingList: null, outputList: [walletOutput(funderA, 300000 - fee)], signers: [funderA]})],
        ['missing the funding transaction of one spent output', false,
            () => refund({fundingList: [fundingA, fundingB], entryFundingList: [fundingA], outputList: [walletOutput(funderA, 300000 - fee), walletOutput(funderB, 200000)], signers: [funderA]})],
        ['with a funding transaction that pays no spent output', false,
            () => refund({fundingList: [fundingA], entryFundingList: [fundingA, fundingB], outputList: [walletOutput(funderA, 300000 - fee)], signers: [funderA]})],
        ['with a funding transaction listed twice', false,
            () => refund({fundingList: [fundingA], entryFundingList: [fundingA, fundingA], outputList: [walletOutput(funderA, 300000 - fee)], signers: [funderA]})],
        ['with a funding transaction changed to name another funder', false,
            () => {
                const forged                                                   = _.cloneDeep(fundingB);
                forged.transaction_input_list[0].address_base           = other.address_base;
                forged.transaction_input_list[0].address_key_identifier = other.address_base;
                return refund({fundingList: [fundingB], entryFundingList: [forged], outputList: [walletOutput(other, 200000 - fee)], signers: [other]});
            }],
        ['with a funding transaction changed to a larger amount', false,
            () => {
                const forged                               = _.cloneDeep(fundingB);
                forged.transaction_output_list[1].amount = 900000;
                return refund({fundingList: [fundingB], entryFundingList: [forged], outputList: [walletOutput(funderB, 200000 - fee)], signers: [funderB]});
            }],
        ['of an output the funding transaction paid to another address', false,
            () => {
                const otherTerms = multisigTerms(signerList, 2);
                const funding    = fund(escrow.getEscrowAddress(otherTerms), funderA, 300000);
                const input      = {...fundedInput(funding), ..._.pick(escrowAddress, ['address_base', 'address_version', 'address_key_identifier'])};
                return refund({fundingList: [funding], inputList: [input], outputList: [walletOutput(funderA, 300000 - fee)], signers: [funderA]});
            }]
    ];

    for (const [name, expected, build] of cases) {
        test(`${expected ? 'accepts' : 'refuses'} a refund: ${name}`, () => assert.equal(isValidTransaction(build()), expected));
    }

    test('m signers may still spend after the unlock date, any outputs', () => {
        const transaction = spend({
            terms,
            inputList      : [fundedInput(fundingA), fundedInput(fundingB)],
            outputList     : [walletOutput(receiver, 499000)],
            signerList     : [signerList[0], signerList[2]],
            transactionDate: terms.unlock_date + 3600,
            entry          : {action: 'sign'}
        });
        assert.equal(isValidTransaction(transaction), true);
    });

    test('an output paid in from this escrow itself cannot be refunded (it has no funder outside the escrow)', () => {
        const change = buildTransaction({
            inputList      : [fundedInput(fundingA)],
            outputList     : [escrowOutput(escrowAddress, 299000)],
            signerList     : [signerList[0], signerList[1]],
            transactionDate: startDate - 30,
            metadata       : {escrow: [{address_base: escrowAddress.address_base, terms, action: 'sign'}]}
        });
        assert.equal(isValidTransaction(change), true);
        assert.equal(isValidTransaction(refund({fundingList: [change], outputList: [walletOutput(funderA, 299000 - fee)], signers: [funderA]})), false);
    });
});

describe('multisig escrow activation', () => {
    const signerList = newSignerList(3);
    const terms      = multisigTerms(signerList, 2);

    test(`a multisig spend dated before ESCROW_MULTISIG_ACTIVATION_DATE is refused, from it on accepted`, () => {
        const activationDate                   = config.ESCROW_MULTISIG_ACTIVATION_DATE;
        config.ESCROW_MULTISIG_ACTIVATION_DATE = startDate + 1;
        try {
            assert.equal(isValidTransaction(sign(terms, signerList)), false);
            config.ESCROW_MULTISIG_ACTIVATION_DATE = startDate;
            assert.equal(isValidTransaction(sign(terms, signerList)), true);
        }
        finally {
            config.ESCROW_MULTISIG_ACTIVATION_DATE = activationDate;
        }
    });

    test(`the node version is at least ESCROW_MULTISIG_NODE_VERSION_MIN, and from the activation on older nodes are refused everything`, () => {
        const activationDate = config.ESCROW_MULTISIG_ACTIVATION_DATE;
        const output         = {...walletAddress(receiver), amount: 1};
        const ws             = version => ({features: {version}});
        try {
            config.ESCROW_MULTISIG_ACTIVATION_DATE = now() + 3600;
            assert.equal(escrow.isNodeVersionAccepted(ws(config.ESCROW_NODE_VERSION_MIN), [], [output]), true);
            config.ESCROW_MULTISIG_ACTIVATION_DATE = now() - 1;
            assert.equal(escrow.isNodeVersionAccepted(ws(config.NODE_MILLIX_VERSION), [], [output]), true);
            assert.equal(escrow.isNodeVersionAccepted(ws(config.ESCROW_MULTISIG_NODE_VERSION_MIN), [], [output]), true);
            assert.equal(escrow.isNodeVersionAccepted(ws(config.ESCROW_NODE_VERSION_MIN), [], [output]), false);
            assert.equal(escrow.isNodeVersionAccepted(ws('1.26.4'), [], [output]), false);
        }
        finally {
            config.ESCROW_MULTISIG_ACTIVATION_DATE = activationDate;
        }
    });
});
