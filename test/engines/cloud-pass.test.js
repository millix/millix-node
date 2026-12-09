// The cloud-pass repository on MySQL against the node's SQLite one, on the
// fixture: each method answers the same, or leaves the same rows, on both
// engines. The fixture holds no pass and no VPN certificate, so a read or an
// update runs after some are added by the engine's own addPass and
// addVPNCertificate (seededSteps, planted on the cloud-pass repository by
// this test only). Run on the Starlink mini through
// ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
require('../../database/database');
const CloudPass             = require('../../database/repositories/cloud-pass').default;
const {equal, sameAfter}    = require('./equal');

const NOW         = 1767225600;
const DAY         = 86400;
const passID      = n => `pass${String(n).padStart(28, '0')}`;
const certID      = n => `cert${String(n).padStart(46, '0')}`;
const BROKER      = `1Brk${'0'.repeat(30)}0a01Brk${'0'.repeat(30)}`;
const holder      = n => `holderKey${String(n).padStart(36, '0')}`;
const certificate = (n, endDate) => ({certificate_id: certID(n), broker_address: BROKER, end_date: endDate, piece_count: 10 * n});
const PASSES      = [
    [passID(1), BROKER, holder(1), 'paying'],
    [passID(2), BROKER, holder(2), 'requesting'],
    [passID(3), BROKER, holder(3), 'active']
];
const CERTIFICATES = [certificate(1, NOW + DAY), certificate(2, NOW + 2 * DAY), certificate(3, NOW - DAY)];

before(() => {
    // the passes and certificates added by the engine's own methods, then
    // each [method, ...args] in turn; answers each
    CloudPass.prototype.seededSteps = async function(...steps) {
        for (const pass of PASSES) {
            await this.addPass(...pass);
        }
        for (const stored of CERTIFICATES) {
            await this.addVPNCertificate(stored);
        }
        const answers = [];
        for (const [method, ...args] of steps) {
            answers.push(await this[method](...args));
        }
        return answers;
    };
});

after(() => {
    delete CloudPass.prototype.seededSteps;
});

test('addPass leaves the same pass row', async() => {
    const rows = await sameAfter('cloud_pass', 'addPass', PASSES[0], ['cloud_pass']);
    assert.strictEqual(rows.cloud_pass.length, 1);
});

test('updatePass leaves the same rows', async() => {
    const rows = await sameAfter('cloud_pass', 'seededSteps', [
        ['updatePass', passID(1), {status: 'requesting', funding_transaction_id: `fund${'0'.repeat(46)}`}],
        ['updatePass', passID(2), {status: 'active', certificate_id: certID(2), certificate: certificate(2, NOW), piece_list: [1, 2, 3]}],
        ['updatePass', passID(9), {status: 'failed'}]
    ], ['cloud_pass']);
    const updated = rows.cloud_pass.find(row => row.pass_id === passID(2));
    assert.deepStrictEqual([updated.status, updated.piece_list], ['active', '[1,2,3]']);
});

test('getPass answers the same', async() => {
    const [found, missing] = await equal('cloud_pass', 'seededSteps',
        ['updatePass', passID(3), {certificate_id: certID(3), certificate: certificate(3, NOW), piece_list: [7]}],
        ['getPass', passID(3)],
        ['getPass', passID(9)]).then(answers => answers.slice(1));
    assert.deepStrictEqual([found.certificate.certificate_id, found.piece_list], [certID(3), [7]]);
    assert.strictEqual(missing, undefined);
});

test('getPassByCertificate answers the same', async() => {
    const [found, missing] = await equal('cloud_pass', 'seededSteps',
        ['updatePass', passID(2), {certificate_id: certID(2), certificate: certificate(2, NOW)}],
        ['getPassByCertificate', certID(2)],
        ['getPassByCertificate', certID(9)]).then(answers => answers.slice(1));
    assert.strictEqual(found.pass_id, passID(2));
    assert.strictEqual(missing, undefined);
});

test('listPass answers the same', async() => {
    const [all, active, none] = await equal('cloud_pass', 'seededSteps',
        ['listPass', undefined, 'create_date desc', 100],
        ['listPass', {status: 'active'}, 'create_date desc', 100],
        ['listPass', {status: 'paid'}, 'create_date desc', 100]);
    assert.deepStrictEqual([all.length, active.length, none.length], [3, 1, 0]);
});

test('addVPNCertificate leaves the same rows, keeping a certificate already stored', async() => {
    const rows = await sameAfter('cloud_pass', 'seededSteps', [
        ['addVPNCertificate', certificate(4, NOW + DAY)],
        ['addVPNCertificate', {...certificate(1, NOW + 9 * DAY), piece_count: 99}]
    ], ['cloud_vpn_certificate']);
    assert.strictEqual(rows.cloud_vpn_certificate.length, 4);
    assert.strictEqual(rows.cloud_vpn_certificate.find(row => row.certificate_id === certID(1)).end_date, NOW + DAY);
});

const receipt = (sequence, totalBytes) => ({sequence, total_bytes: totalBytes, certificate_id: certID(1)});

test('getVPNCertificate answers the same', async() => {
    const [found, missing] = await equal('cloud_pass', 'seededSteps',
        ['updateVPNCertificateReceipt', certID(2), receipt(1, 100), 'signature1'],
        ['getVPNCertificate', certID(2)],
        ['getVPNCertificate', certID(9)]).then(answers => answers.slice(1));
    assert.deepStrictEqual([found.receipt.sequence, found.piece_index_list], [1, []]);
    assert.strictEqual(missing, undefined);
});

test('updateVPNCertificatePieceList leaves the same rows', async() => {
    const rows = await sameAfter('cloud_pass', 'seededSteps', [
        ['updateVPNCertificatePieceList', certID(1), [0, 4, 9]],
        ['updateVPNCertificatePieceList', certID(9), [1]]
    ], ['cloud_vpn_certificate']);
    assert.strictEqual(rows.cloud_vpn_certificate.find(row => row.certificate_id === certID(1)).piece_index_list, '[0,4,9]');
});

test('updateVPNCertificateReceipt keeps a receipt that moves forward only', async() => {
    const rows = await sameAfter('cloud_pass', 'seededSteps', [
        ['updateVPNCertificateReceipt', certID(1), receipt(2, 500), 'signature2'],
        ['updateVPNCertificateReceipt', certID(1), receipt(1, 900), 'signature1'],
        ['updateVPNCertificateReceipt', certID(1), receipt(2, 700), 'signature2b'],
        ['updateVPNCertificateReceipt', certID(9), receipt(1, 100), 'signature9']
    ], ['cloud_vpn_certificate']);
    const row = rows.cloud_vpn_certificate.find(stored => stored.certificate_id === certID(1));
    assert.deepStrictEqual([row.receipt_sequence, row.receipt_total_bytes, row.receipt_signature], [2, 500, 'signature2']);
});

test('listUnreportedVPNCertificate answers the same', async() => {
    const answers = await equal('cloud_pass', 'seededSteps',
        ['listUnreportedVPNCertificate'],
        ['updateVPNCertificateReceipt', certID(1), receipt(3, 300), 'signature3'],
        ['updateVPNCertificateReceipt', certID(2), receipt(2, 200), 'signature2'],
        ['updateVPNCertificateReported', certID(2), 2],
        ['listUnreportedVPNCertificate']);
    assert.deepStrictEqual([answers[0], answers[4].map(row => row.certificate_id)], [[], [certID(1)]]);
});

test('updateVPNCertificateReported moves the reported sequence forward only', async() => {
    const rows = await sameAfter('cloud_pass', 'seededSteps', [
        ['updateVPNCertificateReceipt', certID(1), receipt(5, 500), 'signature5'],
        ['updateVPNCertificateReported', certID(1), 4],
        ['updateVPNCertificateReported', certID(1), 2],
        ['updateVPNCertificateReported', certID(9), 1]
    ], ['cloud_vpn_certificate']);
    assert.strictEqual(rows.cloud_vpn_certificate.find(row => row.certificate_id === certID(1)).reported_sequence, 4);
});
