// The cloud-offer repository on MySQL against the node's SQLite one, on the
// fixture: each method answers the same, or leaves the same rows, on both
// engines. The fixture holds no offer, so a read runs after offers are added
// by the engine's own addOffer (seededSteps, planted on the cloud-offer
// repository by this test only). Run on the Starlink mini through
// ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
require('../../database/database');
const CloudOffer            = require('../../database/repositories/cloud-offer').default;
const {equal, sameAfter}    = require('./equal');

const DAY   = 86400;
// the offers end far ahead, so none is expired whenever the test runs
const END   = 4102444800;
const key   = n => `1Key${String(n).padStart(30, '0')}`;
const offer = (n, wallet, service, publishDate, city) => ({
    offer_id              : `offer${String(n).padStart(45, '0')}`,
    address_key_identifier: key(wallet),
    service,
    location              : {country: 'US', city},
    create_date           : publishDate,
    end_date              : END,
    price                 : 100 * n
});
// an offer that ended long before the test runs
const ended = (n, wallet, service) => ({...offer(n, wallet, service, 1700000000, null), end_date: 1700000000 + DAY});
const OFFERS = [
    offer(1, 1, 'storage', 1767225600, 'Austin'),
    offer(2, 2, 'storage', 1767225600, null),
    offer(3, 2, 'vpn', 1767225600 + DAY, 'Miami'),
    {...offer(8, 3, 'storage', 1767225600, 'Boston'), location: {country: 'CA', city: 'Toronto'}},
    ended(10, 4, 'storage'),
    ended(11, 5, 'vpn')
];

before(() => {
    // the three offers added by the engine's own addOffer, then each
    // [method, ...args] in turn; answers each
    CloudOffer.prototype.seededSteps = async function(...steps) {
        for (const stored of OFFERS) {
            await this.addOffer(stored);
        }
        const answers = [];
        for (const [method, ...args] of steps) {
            answers.push(await this[method](...args));
        }
        return answers;
    };
});

after(() => {
    delete CloudOffer.prototype.seededSteps;
});

test('addOffer stores a new offer', async() => {
    assert.strictEqual(await equal('cloud_offer', 'addOffer', OFFERS[0]), true);
    const rows = await sameAfter('cloud_offer', 'addOffer', [OFFERS[0]], ['cloud_offer']);
    assert.strictEqual(rows.cloud_offer.length, 1);
});

test('addOffer replaces an older offer of the wallet for the service and refuses one not newer', async() => {
    const steps = [
        ['addOffer', offer(4, 1, 'storage', 1767225600 + DAY, 'Dallas')],
        ['addOffer', offer(5, 1, 'storage', 1767225600, 'Houston')],
        ['addOffer', offer(6, 1, 'storage', 1767225600 + DAY, 'Denver')],
        ['addOffer', offer(7, 2, 'vpn', 1767225600 + 2 * DAY, null)]
    ];
    assert.deepStrictEqual(await equal('cloud_offer', 'seededSteps', ...steps), [true, false, false, true]);
    const rows = await sameAfter('cloud_offer', 'seededSteps', steps, ['cloud_offer']);
    assert.deepStrictEqual(rows.cloud_offer.map(row => row.offer_id).sort(), [OFFERS[1].offer_id, offer(4).offer_id, offer(7).offer_id, OFFERS[3].offer_id, offer(10).offer_id, offer(11).offer_id].sort());
});

test('hasOffer answers the same', async() => {
    assert.deepStrictEqual(await equal('cloud_offer', 'seededSteps', ['hasOffer', OFFERS[2].offer_id], ['hasOffer', offer(9).offer_id]), [true, false]);
});

test('getOfferByID answers the same', async() => {
    const [found, missing] = await equal('cloud_offer', 'seededSteps', ['getOfferByID', OFFERS[0].offer_id], ['getOfferByID', offer(9).offer_id]);
    assert.strictEqual(found.location.city, 'Austin');
    assert.strictEqual(missing, undefined);
});

test('getOffer answers the same', async() => {
    const [found, missing] = await equal('cloud_offer', 'seededSteps', ['getOffer', key(2), 'vpn'], ['getOffer', key(1), 'vpn']);
    assert.strictEqual(found.location.city, 'Miami');
    assert.strictEqual(missing, undefined);
});

test('listOffers answers the same', async() => {
    const [all, storage, storageUS, wallet] = await equal('cloud_offer', 'seededSteps',
        ['listOffers', undefined, 'create_date desc', 1000],
        ['listOffers', {service: 'storage'}, 'create_date desc', 1000],
        ['listOffers', {service: 'storage', country: 'US'}, 'create_date desc', 1000],
        ['listOffers', {address_key_identifier: key(2)}]);
    assert.deepStrictEqual([all.length, storage.length, storageUS.length, wallet.length], [4, 3, 2, 2]);
});

test('removeExpiredOffers leaves the same rows', async() => {
    const rows = await sameAfter('cloud_offer', 'seededSteps', [['removeExpiredOffers']], ['cloud_offer']);
    assert.strictEqual(rows.cloud_offer.length, 4);
});
