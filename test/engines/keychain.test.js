// The keychain repository's MySQL statements give the same answers, and leave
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
const KeychainSqlite        = require('../../database/repositories/keychain').default;
const KeychainMysql         = require('../../database/repositories/mysql/keychain').default;
const {equal, fixture}      = require('./equal');

// the ledger's first day: rows the tests plant carry it, not the time of the run
const PLANTED_DATE = 1735689600;
const PLANTED      = ['selfTestPlant', 'selfTestRowsAfter', 'selfTestRun'];
const KEY_TYPE     = '9MgxVxyXsM2EozHVUZgw';
const TABLES       = ['keychain', 'keychain_address', 'address_attribute'];
const WALLET       = 'keychainTestWallet0000000000000000000000000';

// an address and its key, the same on every run
function keyOf(seed) {
    const privateKey = crypto.createHash('sha256').update(`keychain.test ${seed}`).digest();
    const publicKey  = secp256k1.publicKeyCreate(privateKey, true);
    return {
        base: walletUtils.getAddressFromPublicKey(publicKey),
        key : base58.encode(publicKey)
    };
}

const first  = keyOf(1);
const second = keyOf(2);

// keychain.addAddress's arguments for an address of the test wallet
function addArgs(key, position, attributes, isChange = 0) {
    return [WALLET, isChange, position, key.base, '0a0', key.base, attributes];
}

const withoutDate = rows => rows.map(({create_date, ...row}) => row);

// an answer's dates the store took from the clock (each engine's own, which
// can be a second apart) shown as "now"
const NOW_SECONDS = 60;
function nowDates(value) {
    if (Array.isArray(value)) {
        return value.map(nowDates);
    }
    if (value && typeof value === 'object' && !Buffer.isBuffer(value)) {
        const now = Math.floor(Date.now() / 1000);
        return Object.fromEntries(Object.entries(value).map(([key, item]) => [key,
            key.endsWith('_date') && item !== null && Math.abs(Number(item) - now) <= NOW_SECONDS ? 'now' : nowDates(item)]));
    }
    return value;
}

before(async() => {
    await fixture();
    // rows planted first ({table: [row]}), each carrying the ledger's first day
    KeychainSqlite.prototype.selfTestPlant = async function(planted) {
        for (const [table, rows] of Object.entries(planted || {})) {
            for (const row of rows) {
                const columns = [...Object.keys(row), 'create_date'];
                await new Promise((resolve, reject) => this.database.run(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
                    [...Object.values(row), PLANTED_DATE], err => err ? reject(err) : resolve()));
            }
        }
    };
    KeychainMysql.prototype.selfTestPlant = async function(planted) {
        for (const [table, rows] of Object.entries(planted || {})) {
            for (const row of rows) {
                const columns = [...Object.keys(row), 'create_date'];
                await this.database.query(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`, [...Object.values(row), PLANTED_DATE]);
            }
        }
    };
    // methods called in turn ([method, args] each) after the planted rows:
    // each one's answer ({failed} when it fails)
    KeychainSqlite.prototype.selfTestRun = async function(planted, calls) {
        await this.selfTestPlant(planted);
        const answers = [];
        for (const [method, args] of calls) {
            answers.push(await this[method](...args).catch(err => ({failed: String(err && (err.message || err)).replace(/^Error: /, '').substring(0, 30)})));
        }
        return answers;
    };
    // the same, with the rows of the written tables of these addresses after
    // (without their create_date: a new row's is the time of the run on each engine)
    KeychainSqlite.prototype.selfTestRowsAfter = async function(addressBaseList, planted, calls) {
        const answers = await this.selfTestRun(planted, calls);
        // SQLite's addAddress can answer a refusal before its writes land: a
        // moment is given to them
        await new Promise(resolve => setTimeout(resolve, 100));
        const rows    = {};
        for (const table of TABLES) {
            rows[table] = withoutDate(await this.selfTestRows(table, addressBaseList));
        }
        return {
            answers: answers.map(answer => answer && answer.failed ? {failed: true} : nowDates(answer)),
            rows
        };
    };
    KeychainSqlite.prototype.selfTestRows = function(table, addressBaseList) {
        return new Promise((resolve, reject) => this.database.all(`SELECT * FROM ${table} WHERE address_base IN (${addressBaseList.map(() => '?').join(', ')})`,
            addressBaseList, (err, rows) => err ? reject(err) : resolve(rows)));
    };
    KeychainMysql.prototype.selfTestRows = function(table, addressBaseList) {
        return this.database.query(`SELECT * FROM ${table} WHERE address_base IN (${addressBaseList.map(() => '?').join(', ')})`, addressBaseList);
    };
    PLANTED.push('selfTestRows');
});

after(() => {
    for (const method of PLANTED) {
        delete KeychainSqlite.prototype[method];
        delete KeychainMysql.prototype[method];
    }
});

test('addAddress adds an address, its key and its attributes', async() => {
    const after = await equal('keychain', 'selfTestRowsAfter', [first.base], null, [
        ['addAddress', addArgs(first, 0, {key_public: first.key, node_host: 'first.example'})]
    ]);
    assert.strictEqual(after.rows.keychain.length, 1);
    assert.strictEqual(after.rows.keychain_address.length, 1);
    assert.strictEqual(after.rows.address_attribute.length, 2);
});

test('addAddress refuses an address already in the keychain', async() => {
    const after = await equal('keychain', 'selfTestRowsAfter', [first.base], null, [
        ['addAddress', addArgs(first, 0, {key_public: first.key})],
        ['addAddress', addArgs(first, 0, {key_public: first.key, node_host: 'second.example'})]
    ]);
    assert.deepStrictEqual(after.answers[1], {failed: true});
});

test('addAddress adds the keychain address of a keychain row already there', async() => {
    const after = await equal('keychain', 'selfTestRowsAfter', [first.base], {
        keychain: [{wallet_id: WALLET, is_change: 0, address_position: 0, address_base: first.base, status: 1}]
    }, [
        ['addAddress', addArgs(first, 0, {key_public: first.key})]
    ]);
    assert.ok(!after.answers[0].failed);
    assert.strictEqual(after.rows.keychain_address.length, 1);
});

test('addAddress binds an unbound key again, replaces a key not the address\'s, keeps another attribute', async() => {
    const after = await equal('keychain', 'selfTestRowsAfter', [first.base, second.base], {
        address_attribute: [
            {address_base: first.base, address_attribute_type_id: KEY_TYPE, value: first.key, status: 3},
            {address_base: second.base, address_attribute_type_id: KEY_TYPE, value: first.key, status: 1},
            {address_base: second.base, address_attribute_type_id: 'yIarmjiV0B7KgefJI5Kr', value: 'kept.example', status: 1}
        ]
    }, [
        ['addAddress', addArgs(first, 0, {key_public: first.key})],
        ['addAddress', addArgs(second, 1, {key_public: second.key, node_host: 'second.example'})]
    ]);
    const attributes = Object.fromEntries(after.rows.address_attribute.map(row => [`${row.address_base === first.base ? 'first' : 'second'} ${row.address_attribute_type_id}`, [row.value, row.status]]));
    assert.deepStrictEqual(attributes[`first ${KEY_TYPE}`], [first.key, 1]);
    assert.deepStrictEqual(attributes[`second ${KEY_TYPE}`], [second.key, 1]);
    assert.deepStrictEqual(attributes['second yIarmjiV0B7KgefJI5Kr'], ['kept.example', 1]);
});

test('addAddress saves no key that is not the address\'s, and keeps a bound key', async() => {
    const after = await equal('keychain', 'selfTestRowsAfter', [first.base, second.base], {
        address_attribute: [{address_base: second.base, address_attribute_type_id: KEY_TYPE, value: second.key, status: 2}]
    }, [
        ['addAddress', addArgs(first, 0, {key_public: second.key})],
        ['addAddress', addArgs(second, 1, {key_public: second.key})]
    ]);
    assert.deepStrictEqual(after.rows.address_attribute.map(row => [row.address_base, row.status]), [[second.base, 2]]);
});

test('addAddress refuses an attribute it has no type for, after writing the rest', async() => {
    const after = await equal('keychain', 'selfTestRowsAfter', [first.base], null, [
        ['addAddress', addArgs(first, 0, {node_host: 'first.example', no_such_attribute: 'x'})]
    ]);
    assert.deepStrictEqual(after.answers[0], {failed: true});
});

// two addresses of the test wallet, the second a change address
const TWO_ADDRESSES = [
    ['addAddress', addArgs(first, 0, {key_public: first.key, node_host: 'first.example'})],
    ['addAddress', addArgs(second, 4, {key_public: second.key}, 1)]
];

test('getNextAddressPosition answers the position after the wallet\'s last, and for a wallet with none', async() => {
    const answers = await equal('keychain', 'selfTestRun', null, [
        ['getNextAddressPosition', [WALLET]],
        ...TWO_ADDRESSES,
        ['getNextAddressPosition', [WALLET]]
    ]);
    assert.strictEqual(answers[3], 5);
});

test('getAddresses reads addresses with their attributes', async() => {
    const answers = await equal('keychain', 'selfTestRun', null, [
        ...TWO_ADDRESSES,
        ['getAddresses', [[`${first.base}0a0${first.base}`, `${second.base}0a0${second.base}`, 'noSuchAddress']]]
    ]);
    assert.strictEqual(answers[2].length, 2);
    // node_host has no address_attribute_type: only the key is named
    assert.deepStrictEqual(answers[2].find(address => address.address_base === first.base).address_attribute, {key_public: first.key});
});

test('getAddressesByAddressBase reads addresses with their attributes, an unbound key left out', async() => {
    const answers = await equal('keychain', 'selfTestRun', {
        address_attribute: [{address_base: second.base, address_attribute_type_id: KEY_TYPE, value: second.key, status: 3}]
    }, [
        ['addAddress', addArgs(second, 4, {}, 1)],
        ...TWO_ADDRESSES.slice(0, 1),
        ['getAddressesByAddressBase', [[first.base, second.base]]]
    ]);
    const second_ = answers[2].find(address => address.address_base === second.base);
    assert.ok(!second_.address_attribute);
});

test('getAddress reads an address with every attribute, and none for an address not there', async() => {
    const answers = await equal('keychain', 'selfTestRun', {
        address_attribute: [{address_base: second.base, address_attribute_type_id: KEY_TYPE, value: second.key, status: 3}]
    }, [
        ['addAddress', addArgs(second, 4, {}, 1)],
        ['getAddress', [`${second.base}0a0${second.base}`]],
        ['getAddress', ['noSuchAddress']]
    ]);
    // getAddress names an unbound key too
    assert.deepStrictEqual(answers[1].address_attribute, {key_public: second.key});
    assert.strictEqual(answers[2], undefined);
});

test('activateAndGetNextAddress makes the wallet\'s first inactive address active, and refuses when none is left', async() => {
    const after = await equal('keychain', 'selfTestRowsAfter', [first.base, second.base], null, [
        ['addAddress', [...addArgs(second, 4, {key_public: second.key}, 1), 0]],
        ['addAddress', [...addArgs(first, 2, {key_public: first.key}), 0]],
        ['activateAndGetNextAddress', [WALLET]],
        ['activateAndGetNextAddress', [WALLET]],
        ['activateAndGetNextAddress', [WALLET]]
    ]);
    assert.deepStrictEqual(after.answers.slice(2).map(answer => answer.failed || answer.address_base), [first.base, second.base, true]);
    assert.deepStrictEqual(after.rows.keychain.map(row => row.status), [1, 1]);
    assert.deepStrictEqual(after.rows.keychain_address.map(row => row.status), [1, 1]);
});

const OTHER_WALLET = 'keychainTestWallet1111111111111111111111111';

test('getWalletDefaultKeyIdentifier and getWalletKnownKeyIdentifier name each wallet\'s first address', async() => {
    const answers = await equal('keychain', 'selfTestRun', null, [
        ['getWalletDefaultKeyIdentifier', [WALLET]],
        ['getWalletKnownKeyIdentifier', []],
        ...TWO_ADDRESSES,
        ['addAddress', [OTHER_WALLET, 0, 0, second.base, '0b0', second.base, {}]],
        ['getWalletDefaultKeyIdentifier', [WALLET]],
        ['getWalletDefaultKeyIdentifier', [OTHER_WALLET]],
        ['getWalletKnownKeyIdentifier', []]
    ]);
    assert.strictEqual(answers[0], null);
    assert.deepStrictEqual([...answers[1]], []);
    // the other wallet's address is refused its keychain row (its base is the test wallet's)
    assert.deepStrictEqual(answers.slice(5, 7), [first.base, null]);
    assert.deepStrictEqual([...answers[7]], [first.base]);
});

test('getWalletAddresses reads a wallet\'s addresses with their attributes', async() => {
    const answers = await equal('keychain', 'selfTestRun', null, [
        ...TWO_ADDRESSES,
        ['getWalletAddresses', [WALLET]],
        ['getWalletAddresses', [OTHER_WALLET]]
    ]);
    assert.strictEqual(answers[2].length, 2);
    assert.deepStrictEqual(answers[3], []);
});

// two addresses of the test wallet, planted with their own dates
const TWO_PLANTED = {
    keychain        : [
        {wallet_id: WALLET, is_change: 0, address_position: 0, address_base: first.base, status: 1},
        {wallet_id: WALLET, is_change: 1, address_position: 4, address_base: second.base, status: 0}
    ],
    keychain_address: [
        {address: `${first.base}0a0${first.base}`, address_base: first.base, address_version: '0a0', address_key_identifier: first.base, status: 1},
        {address: `${second.base}0a0${second.base}`, address_base: second.base, address_version: '0a0', address_key_identifier: second.base, status: 0}
    ],
    address_attribute: [{address_base: first.base, address_attribute_type_id: KEY_TYPE, value: first.key, status: 1}]
};

test('listWalletAddresses lists a wallet\'s active addresses as the api asks', async() => {
    const answers = await equal('keychain', 'selfTestRun', TWO_PLANTED, [
        ['listWalletAddresses', [{address_key_identifier: undefined, wallet_id: WALLET, is_change: undefined, 'ka.status': 1}, 'create_date desc', 1000]],
        ['listWalletAddresses', [{address_key_identifier: second.base, wallet_id: undefined, is_change: 1, 'ka.status': 1}, 'create_date desc', 1000]],
        ['listWalletAddresses', [{wallet_id: WALLET}, 'address_base', 1]]
    ]);
    assert.deepStrictEqual(answers[0].map(address => [address.address_base, address.address_attribute]), [[first.base, {key_public: first.key}]]);
    assert.deepStrictEqual(answers[1], []);
    assert.strictEqual(answers[2].length, 1);
});
