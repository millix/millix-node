// The cloud-broker repository on MySQL against the node's SQLite one, on the
// fixture: each method answers the same, or leaves the same rows, on both
// engines. The fixture holds no broker records, so a read or an update runs
// after certificates are added by the engine's own addCertificate, and
// receipts as the node stores them (seededSteps, planted on the
// cloud-broker repository by this test only).
// Run on the Starlink mini through ~/keel/rig/node-mysql.sh, which sets
// MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
require('../../database/database');
const CloudBroker           = require('../../database/repositories/cloud-broker').default;
const {equal, sameAfter}    = require('./equal');

const NOW         = 1767225600;
const DAY         = 86400;
const certID      = n => `cert${String(n).padStart(46, '0')}`;
const fundingID   = n => `fund${String(n).padStart(46, '0')}`;
const holder      = n => `holderKey${String(n).padStart(36, '0')}`;
const certificate = (n, trial) => ({
    certificate_id        : certID(n),
    funding_transaction_id: fundingID(n),
    holder_public_key     : holder(n),
    end_date              : NOW + n * DAY,
    data_bytes            : 1000000 * n,
    ...(trial ? {trial: true} : {})
});
const CERTIFICATES = [[certificate(1), 5000], [certificate(2, true), null], [certificate(3), 7000]];
const key          = n => `1Key${String(n).padStart(30, '0')}`;
// receipts as the node's own _upsertReceipt leaves them
const RECEIPTS     = [
    [certID(1), key(1), 3, 3000, 4, '{"sequence":4}', 'signature1', NOW, NOW + 60],
    [certID(1), key(2), 1, 1000, 2, '{"sequence":2}', 'signature2', NOW + 30, NOW + 30],
    [certID(2), key(1), 0, 500, 1, '{"sequence":1}', 'signature3', NOW + 10, NOW + 10]
];
const INSERT_RECEIPT = 'INSERT INTO cloud_broker_receipt (certificate_id, address_key_identifier, piece_index, total_bytes, `sequence`, `receipt`, receipt_signature, first_receipt_date, update_date) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)';

before(() => {
    // the certificates added by the engine's own addCertificate, then each
    // [method, ...args] in turn; answers each
    CloudBroker.prototype.seededSteps = async function(...steps) {
        for (const [stored, paymentAmount] of CERTIFICATES) {
            await this.addCertificate(stored, paymentAmount);
        }
        for (const receipt of RECEIPTS) {
            await (this.database.query ? this.database.query(INSERT_RECEIPT, receipt)
                                       : new Promise((resolve, reject) => this.database.run(INSERT_RECEIPT, receipt, err => err ? reject(err) : resolve())));
        }
        const answers = [];
        for (const [method, ...args] of steps) {
            answers.push(await this[method](...args));
        }
        return answers;
    };
    // a row written as the node writes it, by a statement both engines read
    // alike (for a table whose own method is not under test)
    CloudBroker.prototype.insertRow = function(sql, values) {
        return this.database.query ? this.database.query(sql, values).then(() => undefined)
                                   : new Promise((resolve, reject) => this.database.run(sql, values, err => err ? reject(err) : resolve()));
    };
    // the answers of seededSteps with each value given as its type: a sum
    // or count is a number on both engines
    CloudBroker.prototype.typedSteps = async function(...steps) {
        const typeOf = value => Array.isArray(value) ? value.map(typeOf) : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([name, item]) => [name, typeOf(item)])) : typeof value;
        return typeOf(await this.seededSteps(...steps));
    };
});

after(() => {
    delete CloudBroker.prototype.seededSteps;
    delete CloudBroker.prototype.typedSteps;
    delete CloudBroker.prototype.insertRow;
});

test('addCertificate leaves the same rows, keeping a certificate already stored by id or funding transaction', async() => {
    const rows = await sameAfter('cloud_broker', 'seededSteps', [
        ['addCertificate', certificate(4), 9000],
        ['addCertificate', {...certificate(1), end_date: NOW}, 1],
        ['addCertificate', {...certificate(5), funding_transaction_id: fundingID(3)}, 2]
    ], ['cloud_broker_certificate']);
    assert.deepStrictEqual(rows.cloud_broker_certificate.map(row => row.certificate_id).sort(), [certID(1), certID(2), certID(3), certID(4)]);
    assert.strictEqual(rows.cloud_broker_certificate.find(row => row.certificate_id === certID(1)).payment_amount, 5000);
});

test('listCertificate answers the same', async() => {
    const [all] = await equal('cloud_broker', 'seededSteps', ['listCertificate']);
    assert.deepStrictEqual(all.map(row => [row.certificate_id, row.is_trial]).sort(), [[certID(1), 0], [certID(2), 1], [certID(3), 0]]);
});

test('getCertificate answers the same', async() => {
    const [found, missing] = await equal('cloud_broker', 'seededSteps', ['getCertificate', certID(2)], ['getCertificate', certID(9)]);
    assert.deepStrictEqual([found.certificate.trial, found.is_trial], [true, 1]);
    assert.strictEqual(missing, undefined);
});

test('getCertificateByFundingTransaction answers the same', async() => {
    const [found, missing] = await equal('cloud_broker', 'seededSteps', ['getCertificateByFundingTransaction', fundingID(3)], ['getCertificateByFundingTransaction', fundingID(9)]);
    assert.strictEqual(found.certificate_id, certID(3));
    assert.strictEqual(missing, undefined);
});

test('updatePieceIssuedCount moves the count forward only', async() => {
    const rows = await sameAfter('cloud_broker', 'seededSteps', [
        ['updatePieceIssuedCount', certID(1), 5],
        ['updatePieceIssuedCount', certID(1), 3],
        ['updatePieceIssuedCount', certID(9), 1]
    ], ['cloud_broker_certificate']);
    assert.strictEqual(rows.cloud_broker_certificate.find(row => row.certificate_id === certID(1)).piece_issued_count, 5);
});

test('getReceipt answers the same', async() => {
    const [found, missing] = await equal('cloud_broker', 'seededSteps', ['getReceipt', certID(1), key(2)], ['getReceipt', certID(2), key(2)]);
    assert.deepStrictEqual([found.sequence, found.total_bytes], [2, 1000]);
    assert.strictEqual(missing, undefined);
});

const receipt = (sequence, totalBytes, pieceIndex) => ({sequence, total_bytes: totalBytes, piece_index: pieceIndex});

test('_upsertReceipt stores a receipt or moves the stored one forward only', async() => {
    const rows = await sameAfter('cloud_broker', 'seededSteps', [
        ['_upsertReceipt', certID(3), key(1), receipt(1, 100, 0), 'signatureA', NOW + 100],
        ['_upsertReceipt', certID(1), key(1), receipt(5, 3500, 4), 'signatureB', NOW + 200],
        ['_upsertReceipt', certID(1), key(2), receipt(3, 900, 2), 'signatureC', NOW + 300],
        ['_upsertReceipt', certID(1), key(2), receipt(2, 5000, 2), 'signatureD', NOW + 400],
        ['_upsertReceipt', certID(2), key(1), receipt(1, 600, 0), 'signatureE', NOW + 500]
    ], ['cloud_broker_receipt']);
    const stored = (certificateID, wallet) => rows.cloud_broker_receipt.find(row => row.certificate_id === certificateID && row.address_key_identifier === wallet);
    assert.deepStrictEqual([stored(certID(1), key(1)).sequence, stored(certID(1), key(1)).receipt_signature, stored(certID(1), key(1)).first_receipt_date], [5, 'signatureB', NOW]);
    assert.deepStrictEqual([stored(certID(1), key(2)).sequence, stored(certID(1), key(2)).update_date], [2, NOW + 30]);
    assert.strictEqual(stored(certID(3), key(1)).update_date, NOW + 100);
});

test('upsertReceipt answers the same', async() => {
    const answers = await equal('cloud_broker', 'seededSteps',
        ['upsertReceipt', certID(1), key(1), receipt(5, 3500, 4), 'signatureB', NOW + 200],
        ['upsertReceipt', certID(1), key(1), receipt(5, 3600, 4), 'signatureC', NOW + 300],
        ['upsertReceipt', certID(3), key(3), receipt(1, 10, 0), 'signatureD', NOW + 400]);
    assert.deepStrictEqual(answers, [true, false, true]);
});

test('listReceiptWithCertificate answers the same', async() => {
    const [list] = await equal('cloud_broker', 'seededSteps', ['listReceiptWithCertificate']);
    assert.deepStrictEqual(list.map(row => [row.certificate_id, row.address_key_identifier, row.data_bytes, row.is_trial]), [
        [certID(1), key(1), 1000000, 0], [certID(1), key(2), 1000000, 0], [certID(2), key(1), 2000000, 1]
    ]);
});

test('upsertHost leaves the same rows', async() => {
    const payout = n => `1Pay${String(n).padStart(30, '0')}0a01Pay${String(n).padStart(30, '0')}`;
    const rows   = await sameAfter('cloud_broker', 'seededSteps', [
        ['upsertHost', key(1), payout(1), NOW],
        ['upsertHost', key(2), payout(2), NOW + 10],
        ['upsertHost', key(1), payout(3), NOW + 20]
    ], ['cloud_broker_host']);
    assert.deepStrictEqual(rows.cloud_broker_host.map(row => [row.address_key_identifier, row.payout_address, row.update_date]).sort(), [
        [key(1), payout(3), NOW + 20], [key(2), payout(2), NOW + 10]
    ]);
});

test('listHost answers the same', async() => {
    const payout  = n => `1Pay${String(n).padStart(30, '0')}0a01Pay${String(n).padStart(30, '0')}`;
    const answers = await equal('cloud_broker', 'seededSteps',
        ['upsertHost', key(1), payout(1), NOW],
        ['upsertHost', key(2), payout(2), NOW + 10],
        ['listHost'],
        ['listHost', {address_key_identifier: key(2)}]);
    assert.deepStrictEqual([answers[2].length, answers[3].map(row => row.payout_address)], [2, [payout(2)]]);
});

test('addPayout leaves the same rows', async() => {
    const payout = n => `1Pay${String(n).padStart(30, '0')}0a01Pay${String(n).padStart(30, '0')}`;
    const txID   = n => `payoutTransaction${String(n).padStart(33, '0')}`;
    const rows   = await sameAfter('cloud_broker', 'seededSteps', [
        ['upsertHost', key(1), payout(1), NOW],
        ['upsertHost', key(2), payout(2), NOW],
        ['addPayout', txID(1), [{address_key_identifier: key(1), amount: 1000, amount_trial: 200}, {address_key_identifier: key(2), amount: 500}], NOW + 100],
        ['addPayout', txID(2), [{address_key_identifier: key(1), amount: 300, amount_trial: null}, {address_key_identifier: key(3), amount: 50, amount_trial: 50}], NOW + 200]
    ], ['cloud_broker_payout', 'cloud_broker_host']);
    assert.strictEqual(rows.cloud_broker_payout.length, 4);
    const host = rows.cloud_broker_host.find(row => row.address_key_identifier === key(1));
    assert.deepStrictEqual([host.amount_paid, host.amount_paid_trial, host.update_date], [1300, 200, NOW + 200]);
});

const PAYOUT_STEPS = (() => {
    const payout = n => `1Pay${String(n).padStart(30, '0')}0a01Pay${String(n).padStart(30, '0')}`;
    const txID   = n => `payoutTransaction${String(n).padStart(33, '0')}`;
    return [
        ['upsertHost', key(1), payout(1), NOW],
        ['upsertHost', key(2), payout(2), NOW],
        ['addPayout', txID(1), [{address_key_identifier: key(1), amount: 1000, amount_trial: 200}, {address_key_identifier: key(2), amount: 500}], NOW + 100],
        ['addPayout', txID(2), [{address_key_identifier: key(1), amount: 300, amount_trial: 50}], NOW + 200]
    ];
})();

test('listPayoutSummaryByHost answers the same', async() => {
    const answers = await equal('cloud_broker', 'seededSteps', ['listPayoutSummaryByHost'], ...PAYOUT_STEPS, ['listPayoutSummaryByHost']);
    assert.deepStrictEqual(answers[0], []);
    assert.deepStrictEqual(answers[5].map(row => [row.address_key_identifier, row.amount, row.amount_trial, row.payout_count, row.last_payout_date]).sort(), [
        [key(1), 1300, 250, 2, NOW + 200], [key(2), 500, 0, 1, NOW + 100]
    ]);
    const types = await equal('cloud_broker', 'typedSteps', ...PAYOUT_STEPS, ['listPayoutSummaryByHost']);
    assert.strictEqual(types[4][0].amount, 'number');
});

test('countReceiptedCertificate answers the same', async() => {
    const answers = await equal('cloud_broker', 'seededSteps', ['countReceiptedCertificate'], ['_upsertReceipt', certID(3), key(3), receipt(1, 10, 0), 'signature', NOW]);
    assert.deepStrictEqual(answers[0], {trial: 1, pass: 1});
    await equal('cloud_broker', 'seededSteps', ['_upsertReceipt', certID(3), key(3), receipt(1, 10, 0), 'signature', NOW], ['countReceiptedCertificate']);
    await equal('cloud_broker', 'typedSteps', ['countReceiptedCertificate']);
});

test('countPayoutTransaction answers the same', async() => {
    const answers = await equal('cloud_broker', 'seededSteps', ['countPayoutTransaction'], ...PAYOUT_STEPS, ['countPayoutTransaction']);
    assert.deepStrictEqual([answers[0], answers[5]], [0, 2]);
    await equal('cloud_broker', 'typedSteps', ...PAYOUT_STEPS, ['countPayoutTransaction']);
});

const BLOCK = 'INSERT INTO cloud_broker_trial_block (address_key_identifier, create_date) VALUES (?, ?)';

test('listTrialBlock answers the same', async() => {
    const answers = await equal('cloud_broker', 'seededSteps',
        ['listTrialBlock'],
        ['insertRow', BLOCK, [key(3), NOW]], ['insertRow', BLOCK, [key(1), NOW]], ['insertRow', BLOCK, [key(2), NOW - 60]],
        ['listTrialBlock']);
    assert.deepStrictEqual([answers[0], answers[4].map(row => row.address_key_identifier)], [[], [key(2), key(1), key(3)]]);
});

test('isTrialBlocked answers the same', async() => {
    const answers = await equal('cloud_broker', 'seededSteps', ['insertRow', BLOCK, [key(1), NOW]], ['isTrialBlocked', key(1)], ['isTrialBlocked', key(2)]);
    assert.deepStrictEqual(answers.slice(1), [true, false]);
});

test('setTrialBlockList leaves the same rows', async() => {
    const rows = await sameAfter('cloud_broker', 'seededSteps', [
        ['setTrialBlockList', [key(1), key(2), key(3)], NOW],
        ['setTrialBlockList', [key(2), key(4)], NOW + 60],
        ['setTrialBlockList', [key(4), key(5), key(2)], NOW + 120]
    ], ['cloud_broker_trial_block']);
    assert.deepStrictEqual(rows.cloud_broker_trial_block.map(row => [row.address_key_identifier, row.create_date]).sort(), [
        [key(2), NOW], [key(4), NOW + 60], [key(5), NOW + 120]
    ]);
    const emptied = await sameAfter('cloud_broker', 'seededSteps', [
        ['insertRow', BLOCK, [key(6), NOW]],
        ['setTrialBlockList', [], NOW + 180]
    ], ['cloud_broker_trial_block']);
    assert.deepStrictEqual(emptied.cloud_broker_trial_block, []);
    const replaced = await sameAfter('cloud_broker', 'seededSteps', [
        ['insertRow', BLOCK, [key(6), NOW]],
        ['setTrialBlockList', [key(7)], NOW + 240]
    ], ['cloud_broker_trial_block']);
    assert.deepStrictEqual(replaced.cloud_broker_trial_block.map(row => row.address_key_identifier), [key(7)]);
});

test('listPayout answers the same', async() => {
    const answers = await equal('cloud_broker', 'seededSteps', ['listPayout', undefined, 'create_date desc', 1000], ...PAYOUT_STEPS,
        ['listPayout', undefined, 'create_date desc', 1000],
        ['listPayout', {address_key_identifier: key(1)}, 'create_date desc', 1]);
    assert.deepStrictEqual([answers[0], answers[5].length, answers[6].map(row => row.create_date)], [[], 3, [NOW + 200]]);
});
