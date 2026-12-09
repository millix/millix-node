// The wallet repository's MySQL statements give the same answers, and leave
// the same rows, as its SQLite ones, on the fixture. Run on the Starlink mini
// through ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
require('../../database/database');
const WalletSqlite          = require('../../database/repositories/wallet').default;
const WalletMysql           = require('../../database/repositories/mysql/wallet').default;
const {equal, fixture}      = require('./equal');

const PLANTED = ['selfTestRun', 'selfTestPlant'];
// the ledger's first day: rows the tests plant carry it, not the time of the run
const PLANTED_DATE = 1735689600;
const WALLET  = 'walletTestWallet00000000000000000000000000';
const OTHER   = 'walletTestWallet11111111111111111111111111';

before(async() => {
    await fixture();
    // methods called in turn ([method, args] each): each one's answer, and
    // the wallets after, without their create_date (a new row's is the time
    // of the run on each engine)
    WalletSqlite.prototype.selfTestRun = async function(calls) {
        const answers = [];
        for (const [method, args] of calls) {
            answers.push(await this[method](...args));
        }
        const wallets = await this.selfTestWallets();
        return {
            answers,
            wallets: wallets.map(({create_date, ...row}) => row)
        };
    };
    WalletSqlite.prototype.selfTestWallets = function() {
        return new Promise((resolve, reject) => this.database.all('SELECT * FROM wallet WHERE wallet_id IN (?, ?)', [WALLET, OTHER], (err, rows) => err ? reject(err) : resolve(rows)));
    };
    WalletMysql.prototype.selfTestWallets = function() {
        return this.database.query('SELECT * FROM wallet WHERE wallet_id IN (?, ?)', [WALLET, OTHER]);
    };
    PLANTED.push('selfTestWallets');
    // a wallet planted with its own date
    WalletSqlite.prototype.selfTestPlant = function(walletID, account) {
        return new Promise((resolve, reject) => this.database.run('INSERT INTO wallet (wallet_id, wallet_name, account, create_date) VALUES (?, ?, ?, ?)',
            [walletID, 'planted', account, PLANTED_DATE], err => err ? reject(err) : resolve()));
    };
    WalletMysql.prototype.selfTestPlant = function(walletID, account) {
        return this.database.query('INSERT INTO wallet (wallet_id, wallet_name, account, create_date) VALUES (?, ?, ?, ?)', [walletID, 'planted', account, PLANTED_DATE])
                   .then(() => undefined);
    };
});

after(() => {
    for (const method of PLANTED) {
        delete WalletSqlite.prototype[method];
        delete WalletMysql.prototype[method];
    }
});

test('hasWallets and walletExists answer the same before and after addWallet, a wallet added twice kept once', async() => {
    const after = await equal('wallet', 'selfTestRun', [
        ['hasWallets', []],
        ['walletExists', [WALLET]],
        ['addWallet', [WALLET, 0]],
        ['addWallet', [WALLET, 3]],
        ['addWallet', [OTHER, 1]],
        ['hasWallets', []],
        ['walletExists', [WALLET]],
        ['walletExists', ['noSuchWallet']]
    ]);
    assert.deepStrictEqual(after.answers.slice(5), [true, true, false]);
    assert.deepStrictEqual(after.wallets.map(wallet => [wallet.wallet_id, wallet.account]), [[WALLET, 0], [OTHER, 1]]);
});

test('getWallet reads a wallet, and nothing for a wallet not there', async() => {
    const after = await equal('wallet', 'selfTestRun', [
        ['selfTestPlant', [WALLET, 2]],
        ['getWallet', [WALLET]],
        ['getWallet', ['noSuchWallet']]
    ]);
    assert.deepStrictEqual(after.answers[1], {wallet_id: WALLET, wallet_name: 'planted', account: 2, status: 1, create_date: PLANTED_DATE});
    assert.strictEqual(after.answers[2], undefined);
});
