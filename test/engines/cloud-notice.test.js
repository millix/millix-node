// The cloud-notice repository on MySQL against the node's SQLite one, on the
// fixture: each method answers the same, or leaves the same rows, on both
// engines. The fixture holds no notice, so a read or an update runs after
// notices are added by the engine's own _insertNotice (seededSteps, planted
// on the cloud-notice repository by this test only). Run on the Starlink
// mini through ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
require('../../database/database');
const CloudNotice           = require('../../database/repositories/cloud-notice').default;
const {equal, sameAfter}    = require('./equal');

const DAY    = 86400;
const NOW    = 1767225600;
const key    = n => `1Key${String(n).padStart(30, '0')}`;
const id     = n => `notice${String(n).padStart(44, '0')}`;
const notice = (n, reporter, endDate) => ({
    notice_id             : id(n),
    notice_type           : 'domain',
    address_key_identifier: key(reporter),
    anchor_transaction_id : `anchor${String(n).padStart(44, '0')}`,
    end_date              : endDate,
    reason                : `reason ${n}`
});
const NOTICES = [
    [notice(1, 1, NOW + DAY), 'domain:a.example'],
    [notice(2, 2, NOW + DAY), 'domain:a.example'],
    [notice(3, 1, NOW - DAY), 'domain:b.example'],
    [notice(5, 3, NOW - DAY), 'domain:a.example']
];
// what cloud_host holds when a notice is listed with its host, as the
// node's own recordHost leaves it (wallets 1 and 3 seen, wallet 2 never)
const HOSTS = [[key(1), NOW - 30 * DAY, NOW], [key(3), NOW - DAY, NOW - DAY]];

before(() => {
    // the notices added by the engine's own _insertNotice, then each
    // [method, ...args] in turn; answers each
    CloudNotice.prototype.seededSteps = async function(...steps) {
        for (const [stored, subject] of NOTICES) {
            await this._insertNotice(stored, subject);
        }
        for (const host of HOSTS) {
            await (this.database.query ? this.database.query('INSERT INTO cloud_host (address_key_identifier, first_offer_date, last_offer_date) VALUES (?, ?, ?)', host)
                                       : new Promise((resolve, reject) => this.database.run('INSERT INTO cloud_host (address_key_identifier, first_offer_date, last_offer_date) VALUES (?, ?, ?)', host, err => err ? reject(err) : resolve())));
        }
        const answers = [];
        for (const [method, ...args] of steps) {
            answers.push(await this[method](...args));
        }
        return answers;
    };
});

after(() => {
    delete CloudNotice.prototype.seededSteps;
});

test('_insertNotice leaves the same notice row', async() => {
    const rows = await sameAfter('cloud_notice', '_insertNotice', NOTICES[0], ['cloud_notice']);
    assert.strictEqual(rows.cloud_notice.length, 1);
});

test('_insertNotice keeps a notice already stored under its id', async() => {
    const again = [{...NOTICES[1][0], reason: 'other'}, 'domain:c.example'];
    const rows  = await sameAfter('cloud_notice', 'seededSteps', [['_insertNotice', ...again]], ['cloud_notice']);
    assert.strictEqual(rows.cloud_notice.find(row => row.notice_id === id(2)).subject, 'domain:a.example');
});

test('getNotice answers the same', async() => {
    const [found, missing, added, addedAgain] = await equal('cloud_notice', 'seededSteps', ['getNotice', id(2)], ['getNotice', id(9)], ['addNotice', notice(4, 3, NOW), 'domain:a.example'], ['addNotice', notice(4, 3, NOW), 'domain:a.example']);
    assert.strictEqual(found.notice.reason, 'reason 2');
    assert.strictEqual(missing, undefined);
    assert.deepStrictEqual([added, addedAgain], [true, false]);
});

test('setNoticeAnchored leaves the same rows', async() => {
    const rows = await sameAfter('cloud_notice', 'seededSteps', [['setNoticeAnchored', id(1), NOW + 60], ['setNoticeAnchored', id(9), NOW]], ['cloud_notice']);
    const row  = rows.cloud_notice.find(stored => stored.notice_id === id(1));
    assert.deepStrictEqual([row.status, row.anchor_date], [1, NOW + 60]);
});

test('listNotice answers the same', async() => {
    const [pending, anchored, bySubject, all] = await equal('cloud_notice', 'seededSteps',
        ['listNotice', {status: 0}, 'create_date asc', 1000],
        ['setNoticeAnchored', id(2), NOW], ['listNotice', {status: 1}, 'create_date asc', 1000],
        ['listNotice', {notice_type: 'domain', subject: 'domain:a.example', status: 1}, 'create_date desc', 1000],
        ['listNotice', {}, 'create_date desc', 1000]
    ).then(answers => answers.filter((answer, index) => index !== 1));
    assert.deepStrictEqual([pending.length, anchored.length, bySubject.length, all.length], [4, 1, 1, 4]);
});

test('listNoticeWithHost answers the same', async() => {
    const answers = await equal('cloud_notice', 'seededSteps',
        ['setNoticeAnchored', id(1), NOW], ['setNoticeAnchored', id(2), NOW + 60], ['setNoticeAnchored', id(5), NOW], ['setNoticeAnchored', id(3), NOW],
        ['listNoticeWithHost', 'domain:a.example', NOW],
        ['listNoticeWithHost', 'domain:b.example', NOW]);
    const [withHost, expired] = answers.slice(4);
    assert.deepStrictEqual(withHost.map(row => [row.notice_id, row.first_offer_date]).sort(), [[id(1), NOW - 30 * DAY], [id(2), null]]);
    assert.deepStrictEqual(expired, []);
});

test('removeNotice leaves the same rows', async() => {
    const rows = await sameAfter('cloud_notice', 'seededSteps', [['removeNotice', id(2)], ['removeNotice', id(9)]], ['cloud_notice']);
    assert.deepStrictEqual(rows.cloud_notice.map(row => row.notice_id).sort(), [id(1), id(3), id(5)]);
});

test('removeExpiredNotice leaves the same rows', async() => {
    const rows = await sameAfter('cloud_notice', 'seededSteps', [['removeExpiredNotice', NOW]], ['cloud_notice']);
    assert.deepStrictEqual(rows.cloud_notice.map(row => row.notice_id).sort(), [id(1), id(2)]);
});

test('recordHost leaves the same rows', async() => {
    const rows = await sameAfter('cloud_notice', 'seededSteps', [
        ['recordHost', key(2), NOW],
        ['recordHost', key(1), NOW + DAY],
        ['recordHost', key(3), NOW - 2 * DAY],
        ['recordHost', key(2), NOW + 60]
    ], ['cloud_host']);
    assert.deepStrictEqual(rows.cloud_host.map(row => [row.address_key_identifier, row.first_offer_date, row.last_offer_date]).sort(), [
        [key(1), NOW - 30 * DAY, NOW + DAY],
        [key(2), NOW, NOW + 60],
        [key(3), NOW - DAY, NOW - DAY]
    ]);
});
