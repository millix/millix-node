// The cloud-broker repository on MySQL against the node's SQLite one, on the
// fixture: each method answers the same, or leaves the same rows, on both
// engines. The fixture holds no broker records, so a read or an update runs
// after certificates are added by the engine's own addCertificate
// (seededSteps, planted on the cloud-broker repository by this test only).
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

before(() => {
    // the certificates added by the engine's own addCertificate, then each
    // [method, ...args] in turn; answers each
    CloudBroker.prototype.seededSteps = async function(...steps) {
        for (const [stored, paymentAmount] of CERTIFICATES) {
            await this.addCertificate(stored, paymentAmount);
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
