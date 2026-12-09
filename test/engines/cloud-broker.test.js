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
});

after(() => {
    delete CloudBroker.prototype.seededSteps;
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
