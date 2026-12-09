// The cloud-pass repository on MySQL against the node's SQLite one, on the
// fixture: each method answers the same, or leaves the same rows, on both
// engines. The fixture holds no pass, so a read or an update runs after
// passes are added by the engine's own addPass (seededSteps, planted on the
// cloud-pass repository by this test only). Run on the Starlink mini through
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

before(() => {
    // the passes added by the engine's own addPass, then each
    // [method, ...args] in turn; answers each
    CloudPass.prototype.seededSteps = async function(...steps) {
        for (const pass of PASSES) {
            await this.addPass(...pass);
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
