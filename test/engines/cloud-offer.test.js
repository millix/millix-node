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
const OFFERS = [
    offer(1, 1, 'storage', 1767225600, 'Austin'),
    offer(2, 2, 'storage', 1767225600, null),
    offer(3, 2, 'vpn', 1767225600 + DAY, 'Miami')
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
    assert.deepStrictEqual(rows.cloud_offer.map(row => row.offer_id).sort(), [OFFERS[1].offer_id, offer(4).offer_id, offer(7).offer_id].sort());
});

test('hasOffer answers the same', async() => {
    assert.deepStrictEqual(await equal('cloud_offer', 'seededSteps', ['hasOffer', OFFERS[2].offer_id], ['hasOffer', offer(9).offer_id]), [true, false]);
});

test('getOfferByID answers the same', async() => {
    const [found, missing] = await equal('cloud_offer', 'seededSteps', ['getOfferByID', OFFERS[0].offer_id], ['getOfferByID', offer(9).offer_id]);
    assert.strictEqual(found.location.city, 'Austin');
    assert.strictEqual(missing, undefined);
});
