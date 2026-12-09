// The escrow repository on MySQL against the node's SQLite one, on the
// fixture: each method answers the same, or leaves the same rows, on both
// engines. The fixture holds no escrow, so a read or an update runs after
// three escrows are added by the engine's own addEscrow (seededThen and
// seededSteps, planted on the escrow repository by this test only). Run
// on the Starlink mini through ~/keel/rig/node-mysql.sh, which sets
// MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
require('../../database/database');
const Escrow                = require('../../database/repositories/escrow').default;
const {equal, sameAfter}    = require('./equal');

const base     = n => `1Esc${String(n).padStart(30, '0')}`;
const address  = (n, version) => `${base(n)}${version}1Pay${String(n).padStart(30, '0')}`;
const terms    = n => ({unlock_date: 1767225600 + n, price: 1000 * n, payee_public_key: `key${n}`});
const ESCROWS  = [
    [address(1, '0a0'), base(1), 'payer', '1Payee0000000000000000000000000001', terms(1), null],
    [address(2, '0a0'), base(2), 'payee', '1Payee0000000000000000000000000002', terms(2), 'fundingTransaction000000000000000000000000000002'],
    [address(3, 'lel'), base(3), 'payer', '1Payee0000000000000000000000000003', terms(3), null]
];

before(() => {
    // the three escrows added by the engine's own addEscrow, then the method
    Escrow.prototype.seededThen = async function(method, ...args) {
        for (const escrow of ESCROWS) {
            await this.addEscrow(...escrow);
        }
        return this[method](...args);
    };
    // the three escrows, then each [method, ...args] in turn; answers each
    Escrow.prototype.seededSteps = async function(...steps) {
        for (const escrow of ESCROWS) {
            await this.addEscrow(...escrow);
        }
        const answers = [];
        for (const [method, ...args] of steps) {
            answers.push(await this[method](...args));
        }
        return answers;
    };
});

after(() => {
    delete Escrow.prototype.seededThen;
    delete Escrow.prototype.seededSteps;
});

test('addEscrow leaves the same escrow row', async() => {
    const rows = await sameAfter('escrow', 'addEscrow', ESCROWS[1], ['escrow']);
    assert.strictEqual(rows.escrow.length, 1);
});

test('addEscrow keeps an escrow already stored under its address', async() => {
    const again = [...ESCROWS[0].slice(0, 4), terms(9), 'otherFunding'];
    const rows  = await sameAfter('escrow', 'seededThen', ['addEscrow', ...again], ['escrow']);
    assert.strictEqual(rows.escrow.length, 3);
});

test('getEscrow answers the same', async() => {
    const answer = await equal('escrow', 'seededThen', 'getEscrow', base(2));
    assert.strictEqual(answer.terms.price, 2000);
    assert.strictEqual(await equal('escrow', 'seededThen', 'getEscrow', base(9)), undefined);
});

test('listEscrow answers the same', async() => {
    const active = await equal('escrow', 'seededThen', 'listEscrow', {status: 1});
    assert.strictEqual(active.length, 3);
    const payers = await equal('escrow', 'seededThen', 'listEscrow', {role: 'payer'}, 'unlock_date DESC', 1);
    assert.strictEqual(payers.length, 1);
});

const receipt = (sequence, totalBytes) => ({sequence, total_bytes: totalBytes, host: 'host1'});

test('updateReceipt keeps a receipt that moves forward and refuses one that goes back', async() => {
    const steps = [
        ['updateReceipt', base(1), receipt(2, 500), 'signature2'],
        ['updateReceipt', base(1), receipt(1, 600), 'signature1'],
        ['updateReceipt', base(1), receipt(3, 400), 'signature3'],
        ['updateReceipt', base(9), receipt(1, 100), 'signature9']
    ];
    assert.deepStrictEqual(await equal('escrow', 'seededSteps', ...steps), [true, false, false, false]);
    const rows = await sameAfter('escrow', 'seededSteps', steps, ['escrow']);
    const row  = rows.escrow.find(escrow => escrow.address_base === base(1));
    assert.strictEqual(row.receipt_sequence, 2);
    assert.strictEqual(row.receipt_signature, 'signature2');
});

test('updateFundingTransaction leaves the same rows', async() => {
    const rows = await sameAfter('escrow', 'seededThen', ['updateFundingTransaction', base(1), 'fundingTransaction000000000000000000000000000001'], ['escrow']);
    assert.strictEqual(rows.escrow.find(escrow => escrow.address_base === base(1)).funding_transaction_id, 'fundingTransaction000000000000000000000000000001');
});

test('updateStatus leaves the same rows', async() => {
    const rows = await sameAfter('escrow', 'seededThen', ['updateStatus', base(3), 2], ['escrow']);
    assert.strictEqual(rows.escrow.find(escrow => escrow.address_base === base(3)).status, 2);
});
