// The address repository's MySQL statements give the same answers, and leave
// the same rows, as its SQLite ones, on the fixture. Run on the Starlink mini
// through ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const crypto                = require('crypto');
const base58                = require('bs58');
const secp256k1             = require('secp256k1');
require('../../database/database');
const walletUtils           = require('../../core/wallet/wallet-utils').default;
const addressSqlite         = require('../../database/repositories/address');
const addressMysql          = require('../../database/repositories/mysql/address');
const {equal, sameAfter, fixture} = require('./equal');

const AddressSqlite = addressSqlite.default;
const AddressMysql  = addressMysql.default;

// the ledger's first day: rows the tests plant carry it, not the time of the run
const PLANTED_DATE = 1735689600;
const PLANTED      = ['selfTestLoadAddressVersion', 'selfTestSaveKey', 'selfTestSaveKeyRow', 'selfTestAddAddressVersion'];
// a version of the main network added by the tests
const NEW_VERSION  = ['zz', true, '(?<address>.*)(?<version>zz)(?<identifier>.*)', true];

// an address and its key, the same on every run
function keyOf(seed) {
    const privateKey = crypto.createHash('sha256').update(`address.test ${seed}`).digest();
    const publicKey  = secp256k1.publicKeyCreate(privateKey, true);
    return {
        base: walletUtils.getAddressFromPublicKey(publicKey),
        key : base58.encode(publicKey)
    };
}

const first  = keyOf(1);
const second = keyOf(2);

before(async() => {
    await fixture();
    // the address versions as loadAddressVersion loads them on a fresh repository
    AddressSqlite.prototype.selfTestLoadAddressVersion = async function() {
        this.addressVersionList  = [];
        this.supportedVersionSet = new Set();
        await this.loadAddressVersion();
        return {
            list: this.addressVersionList,
            set : this.supportedVersionSet
        };
    };
    // a version added: the versions after it (each new row's create_date is
    // the time of the run on each engine: compared without it) and the
    // versions the repository keeps. SQLite keeps the new one after it
    // answers: a moment is given to it.
    AddressSqlite.prototype.selfTestAddAddressVersion = async function(...args) {
        this.addressVersionList  = [];
        this.supportedVersionSet = new Set();
        await this.addAddressVersion(...args);
        await new Promise(resolve => setTimeout(resolve, 100));
        const withoutDate = rows => rows.map(({create_date, ...row}) => row);
        return {
            rows: withoutDate(await this.listAddressVersion()),
            list: withoutDate(this.addressVersionList),
            set : this.supportedVersionSet
        };
    };
    // a key saved on an address whose row is planted first (planted: its value and status)
    AddressSqlite.prototype.selfTestSaveKey = async function(addressBase, publicKey, planted) {
        const typeID = this.normalizationRepository.get('key_public');
        if (planted) {
            await new Promise((resolve, reject) => this.database.run('INSERT INTO address_attribute (address_base, address_attribute_type_id, value, status, create_date) VALUES (?, ?, ?, ?, ?)',
                [addressBase, typeID, planted.value, planted.status, PLANTED_DATE], err => err ? reject(err) : resolve()));
        }
        await addressSqlite.saveVerifiedAddressPublicKey(this.database, typeID, addressBase, publicKey);
    };
    AddressMysql.prototype.selfTestSaveKey = async function(addressBase, publicKey, planted) {
        const typeID = this.normalizationRepository.get('key_public');
        if (planted) {
            await this.database.query('INSERT INTO address_attribute (address_base, address_attribute_type_id, value, status, create_date) VALUES (?, ?, ?, ?, ?)',
                [addressBase, typeID, planted.value, planted.status, PLANTED_DATE]);
        }
        await addressMysql.saveVerifiedAddressPublicKey(this.database, typeID, addressBase, publicKey);
    };
    // a new row's create_date is the time of the run on each engine: a new
    // key is compared by its row without it
    AddressSqlite.prototype.selfTestSaveKeyRow = async function(addressBase, publicKey) {
        await this.selfTestSaveKey(addressBase, publicKey);
        return new Promise((resolve, reject) => this.database.all('SELECT address_base, address_attribute_type_id, value, status FROM address_attribute WHERE address_base = ?',
            [addressBase], (err, rows) => err ? reject(err) : resolve(rows)));
    };
    AddressMysql.prototype.selfTestSaveKeyRow = async function(addressBase, publicKey) {
        await this.selfTestSaveKey(addressBase, publicKey);
        return this.database.query('SELECT address_base, address_attribute_type_id, value, status FROM address_attribute WHERE address_base = ?', [addressBase]);
    };
});

after(() => {
    for (const method of PLANTED) {
        delete AddressSqlite.prototype[method];
        delete AddressMysql.prototype[method];
    }
});

test('loadAddressVersion loads the same address versions', async() => {
    const answer = await equal('address', 'selfTestLoadAddressVersion');
    assert.ok(answer.list.length > 0);
});

test('listAddressVersion lists the same address versions', async() => {
    const rows = await equal('address', 'listAddressVersion');
    assert.ok(rows.length > 0);
});

test('addAddressVersion adds a default version the same way', async() => {
    const answer = await equal('address', 'selfTestAddAddressVersion', ...NEW_VERSION);
    assert.deepStrictEqual(answer.rows.filter(row => row.is_default === 1).map(row => row.version), ['zz']);
    assert.deepStrictEqual(answer.list.map(row => row.version), ['zz']);
});

test('addAddressVersion adds a version that is not the default the same way', async() => {
    const answer = await equal('address', 'selfTestAddAddressVersion', 'zy', false, '(?<address>.*)(?<version>zy)(?<identifier>.*)', false);
    assert.ok(answer.rows.some(row => row.version === 'zy' && row.is_default === 0));
});

test('saveVerifiedAddressPublicKey saves a new key', async() => {
    const rows = await equal('address', 'selfTestSaveKeyRow', first.base, first.key);
    assert.deepStrictEqual(rows.map(row => [row.value, row.status]), [[first.key, 1]]);
});

test('saveVerifiedAddressPublicKey saves nothing for a key not the address\'s', async() => {
    const rows = await equal('address', 'selfTestSaveKeyRow', first.base, second.key);
    assert.strictEqual(rows.length, 0);
});

test('saveVerifiedAddressPublicKey binds an unbound key again', async() => {
    const rows = await sameAfter('address', 'selfTestSaveKey', [first.base, first.key, {value: first.key, status: 3}], ['address_attribute']);
    assert.strictEqual(rows.address_attribute.find(row => row.address_base === first.base).status, 1);
});

test('saveVerifiedAddressPublicKey replaces a key not the address\'s', async() => {
    const rows = await sameAfter('address', 'selfTestSaveKey', [first.base, first.key, {value: second.key, status: 1}], ['address_attribute']);
    assert.strictEqual(rows.address_attribute.find(row => row.address_base === first.base).value, first.key);
});

test('saveVerifiedAddressPublicKey keeps a bound key', async() => {
    const rows = await sameAfter('address', 'selfTestSaveKey', [first.base, first.key, {value: first.key, status: 2}], ['address_attribute']);
    assert.strictEqual(rows.address_attribute.find(row => row.address_base === first.base).status, 2);
});
