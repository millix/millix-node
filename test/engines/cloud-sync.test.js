// Cloud sync (ticket node-143) on the Starlink mini's test MySQL through
// ~/keel/rig/node-mysql.sh: a host on MySQL serves the hibernated
// transactions of its shard, and a node on SQLite and a node on MySQL each buy
// the sync and copy them, every transaction checked by the node's own
// verifyTransaction before it is stored. Test fixtures only: the host's
// ledger is a copy of the run's fixture with signed transactions planted and
// hibernated, and the payment is not made: the host's payment check and the
// node's payment are stubbed here, so no MLX moves. Nothing about keys moves:
// the keys here are made for the test.
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const fs                    = require('fs');
const os                    = require('os');
const path                  = require('path');
const _                     = require('lodash');
const config                = require('../../core/config/config').default;
const database              = require('../../database/database').default;
const {Database}            = require('../../database/database');
const network               = require('../../net/network').default;
const cache                 = require('../../core/cache').default;
const server                = require('../../api/server').default;
const walletUtils           = require('../../core/wallet/wallet-utils').default;
const cloudOfferModule      = require('../../net/cloud-offer');
const cloudPass             = require('../../net/broker/cloud-pass').default;
const objectHash            = require('../../core/crypto/object-hash').default;
const cloudSyncModule       = require('../../net/cloud-sync');
const serveEndpoint         = require('../../api/sRjHuYc0lWsx3Gq5/index').default;
const startEndpoint         = require('../../api/ABA90YMtLp9LRKir/index').default;
const helper                = require('../helper');
const {fixture, dropDatabases} = require('./fixture');
const {equal, withEngine, copySqlite, copyMysql, closeDatabase} = require('./equal');

const cloudSync = cloudSyncModule.default;
const {MESSAGE, isSyncPayment} = cloudSyncModule;

const HOST         = helper.newKey();          // the host's node key
const HOST_WALLET  = helper.newKey();          // the host's wallet key
const BROKER       = helper.newKey();
const CLIENT       = helper.newKey();          // the buying node's node key
const SENDER       = helper.newKey();          // the planted transactions' signer
const PLANTED      = 7;
const FAKE         = 2;

let made, host, clients = {}, folders = [], mysqlNames = [], planted = [], fakes = [], offer;
let saved;
const payments = {};

// ---- two node databases open at once: the global database object answers
// as the side the call runs on ----

async function start(engine) {
    return withEngine(engine, async() => {
        const side = {engine};
        if (engine === 'sqlite') {
            const folder                      = await copySqlite(made);
            folders.push(folder);
            config.DATABASE_CONNECTION.FOLDER = folder + '/';
        }
        else {
            side.mysqlName                      = await copyMysql(made);
            mysqlNames.push(side.mysqlName);
            const folder                        = fs.mkdtempSync(path.join(os.tmpdir(), 'millix-sync-'));
            folders.push(folder);
            config.DATABASE_CONNECTION.FOLDER   = folder + '/';
            config.DATABASE_CONNECTION.DATABASE = side.mysqlName;
        }
        side.db = new Database();
        await side.db.initialize();
        return side;
    });
}

// fn runs with the engine and the global database of side; nested calls
// (the host answering inside the node's sync) put the outer side back
async function as(side, fn) {
    const outer = {
        getRepository: database.getRepository,
        firstShards  : database.firstShards,
        applyShards  : database.applyShards,
        getShard     : database.getShard,
        shards       : database.shards
    };
    database.getRepository = (name, shardID) => side.db.getRepository(name, shardID);
    database.firstShards   = func => side.db.firstShards(func);
    database.applyShards   = (...args) => side.db.applyShards(...args);
    database.getShard      = shardID => side.db.getShard(shardID);
    database.shards        = side.db.shards;
    try {
        return await withEngine(side.engine, () => {
            if (side.mysqlName) {
                config.DATABASE_CONNECTION.DATABASE = side.mysqlName;
            }
            return fn();
        });
    }
    finally {
        Object.assign(database, outer);
    }
}

const shardID = () => made.ledger.shardID;

// a statement on the side's shard database, on its engine
function shardQuery(side, sql, parameters = []) {
    const pool = side.db.getShard(shardID()).database;
    if (side.engine === 'mysql') {
        return pool.query(sql, parameters);
    }
    return new Promise((resolve, reject) => pool.all(sql, parameters, (err, rows) => err ? reject(err) : resolve(rows)));
}

// the node's request to the host, as requestPage makes it, answered by the
// host's serve_cloud_sync endpoint and sent back as text, as the network does
function requestThroughHost(offerUsed, parameters) {
    return as(host, () => new Promise(resolve => {
        const res = {
            code  : 200,
            status: code => (res.code = code, res),
            send  : body => resolve(JSON.parse(JSON.stringify(body)))
        };
        serveEndpoint.handler(null, {
            method: 'GET',
            params: {
                nodeID       : CLIENT.address_base,
                nodeSignature: walletUtils.signMessage(CLIENT.node_private_key, offerUsed.node_id)
            },
            query : _.omitBy({
                p0: parameters.paymentID,
                p1: parameters.shardID,
                p2: parameters.cursor,
                p3: String(parameters.limit),
                p4: CLIENT.public_key
            }, _.isNil)
        }, res);
    }));
}

function syncOffer() {
    const createDate = helper.now();
    const body       = {
        version               : cloudOfferModule.CLOUD_OFFER_VERSION,
        address_key_identifier: HOST_WALLET.address_base,
        address_public_key    : HOST_WALLET.public_key,
        node_id               : HOST.address_base,
        node_public_key       : HOST.public_key,
        service               : 'ledger_sync',
        location              : {country: 'US'},
        upload_speed_kbps     : 100000,
        endpoint              : {
            node_prefix  : 'wss://',
            node_address : '203.0.113.9',
            node_port    : config.NODE_PORT,
            node_port_api: config.NODE_PORT_API
        },
        broker_list           : [{address: helper.fullAddress(BROKER), public_key: BROKER.public_key}],
        create_date           : createDate,
        end_date              : createDate + 24 * 3600,
        sync                  : {address: helper.fullAddress(HOST_WALLET), price: config.CLOUD_SYNC_PRICE}
    };
    return {
        ...body,
        offer_id         : objectHash.getCHash288(body),
        signature        : walletUtils.signMessage(HOST.node_private_key, body),
        address_signature: cloudPass.signKeyIdentityMessage(body, HOST_WALLET.private_key)
    };
}

before(async() => {
    made  = await fixture();
    saved = {
        nodeID      : network.nodeID,
        serverNodeID: server.nodeID,
        checkPayment: cloudSync.checkPayment,
        pay         : cloudSync.pay,
        requestPage : cloudSync.requestPage,
        getCacheItem: cache.getCacheItem
    };
    // three nodes' databases in one process: the attribute type ids the node
    // repository caches are each database's own
    cache.getCacheItem = function(store, key) {
        return store === 'node_repository' ? null : saved.getCacheItem.call(this, store, key);
    };
    host            = await start('mysql');
    clients.sqlite  = await start('sqlite');
    clients.mysql   = await start('mysql');
    network.nodeID  = CLIENT.address_base;
    server.nodeID   = HOST.address_base;

    // the host's ledger: signed transactions planted in its shard, then
    // hibernated as the node hibernates them (status 2, stable); and fixture
    // transactions hibernated, whose made-up signatures fail the check
    const date = helper.now() - 2 * 24 * 3600;
    await as(host, async() => {
        const repository = host.db.getRepository('transaction', shardID());
        for (let i = 0; i < PLANTED; i++) {
            const transaction = helper.buildTransaction({
                inputList      : [{
                    output_transaction_id  : helper.newNonce().padEnd(50, 'x').substring(0, 50),
                    output_position        : 0,
                    output_transaction_date: date + i - 60,
                    output_shard_id        : shardID(),
                    address_base           : SENDER.address_base,
                    address_version        : helper.VERSION.address_wallet,
                    address_key_identifier : SENDER.address_base
                }],
                outputList     : [{...helper.walletAddress(HOST_WALLET), amount: 1000 + i}],
                signerList     : [SENDER],
                transactionDate: date + i,
                shardID        : shardID()
            });
            assert.ok(helper.isValidTransaction(transaction), 'a planted transaction is signed');
            transaction.transaction_date = new Date(transaction.transaction_date * 1000).toISOString();
            await repository.addTransactionFromObject(_.cloneDeep(transaction), false);
            planted.push(transaction.transaction_id);
        }
        fakes = (await shardQuery(host, 'SELECT transaction_id FROM `transaction` WHERE status = 1 ORDER BY transaction_id LIMIT ?', [FAKE])).map(r => r.transaction_id);
        const ids = [...planted, ...fakes];
        const in_ = ids.map(() => '?').join(',');
        await shardQuery(host, `UPDATE \`transaction\` SET status = 2, is_stable = 1, stable_date = transaction_date + 60 WHERE transaction_id IN (${in_})`, ids);
        await shardQuery(host, `UPDATE transaction_output SET status = 2, is_stable = 1, stable_date = ? WHERE transaction_id IN (${in_})`, [date + 60, ...ids]);
        await shardQuery(host, `UPDATE transaction_input SET status = 2 WHERE transaction_id IN (${in_})`, ids);
        // the node keeps the transaction objects it stored in its cache
        ids.forEach(id => repository.clearTransactionObjectCache(id));
    });

    // the payment check (host) and the payment (node), stubbed: no MLX
    cloudSync.checkPayment = async(nodeID, paymentID) => nodeID === CLIENT.address_base && Object.values(payments).includes(paymentID) ? null : MESSAGE.noPayment();
    cloudSync.requestPage  = requestThroughHost;

    // the host's offer, signed by the host's keys, as each node holds it
    offer = syncOffer();
    for (const side of Object.values(clients)) {
        await as(side, () => side.db.getRepository('cloud_offer').addOffer(offer));
    }
});

after(async() => {
    network.nodeID         = saved.nodeID;
    server.nodeID          = saved.serverNodeID;
    cloudSync.checkPayment = saved.checkPayment;
    cloudSync.pay          = saved.pay;
    cloudSync.requestPage  = saved.requestPage;
    cache.getCacheItem     = saved.getCacheItem;
    for (const side of [host, ...Object.values(clients)].filter(Boolean)) {
        await withEngine(side.engine, () => closeDatabase(side.db));
    }
    if (mysqlNames.length) {
        await withEngine('mysql', () => dropDatabases(mysqlNames));
    }
    folders.forEach(folder => fs.rmSync(folder, {recursive: true, force: true}));
});

test('listHibernatedTransactionID answers the same on SQLite and MySQL', async() => {
    await equal('transaction', 'listHibernatedTransactionID', '', 50);
    await equal('transaction', 'listHibernatedTransactionID', 'M', 10);
});

test('the ledger_sync offer carries its sync terms and verifies; other terms or another price do not', async() => {
    await as(clients.sqlite, async() => {
        assert.deepStrictEqual(cloudOfferModule.default.verifyOffer(offer), {valid: true});
        const body = _.omit(offer, ['offer_id', 'signature', 'address_signature']);
        for (const sync of [undefined, {...offer.sync, price: config.CLOUD_SYNC_PRICE - 1}, {address: offer.sync.address}]) {
            const other = {...body, sync};
            if (sync === undefined) {
                delete other.sync;
            }
            const signed = {
                ...other,
                offer_id         : objectHash.getCHash288(other),
                signature        : walletUtils.signMessage(HOST.node_private_key, other),
                address_signature: cloudPass.signKeyIdentityMessage(other, HOST_WALLET.private_key)
            };
            assert.strictEqual(cloudOfferModule.default.verifyOffer(signed).reason, 'offer_invalid_sync');
        }
    });
});

test('isSyncPayment: a stable payment of the price from the node to the address, nothing less', async() => {
    await as(clients.sqlite, () => {
        const address = helper.fullAddress(HOST_WALLET);
        const payment = (overrides = {}, amount = config.CLOUD_SYNC_PRICE) => ({
            status                 : 1,
            is_stable              : 1,
            node_id_origin         : CLIENT.address_base,
            transaction_output_list: [
                {...helper.walletAddress(HOST_WALLET), amount},
                {...helper.walletAddress(SENDER), amount: 5}
            ],
            ...overrides
        });
        assert.strictEqual(isSyncPayment(payment(), CLIENT.address_base, address), true);
        assert.strictEqual(isSyncPayment(payment({}, config.CLOUD_SYNC_PRICE - 1), CLIENT.address_base, address), false);
        assert.strictEqual(isSyncPayment(payment({node_id_origin: SENDER.address_base}), CLIENT.address_base, address), false);
        assert.strictEqual(isSyncPayment(payment({is_stable: 0}), CLIENT.address_base, address), false);
        assert.strictEqual(isSyncPayment(payment({status: 3}), CLIENT.address_base, address), false);
        assert.strictEqual(isSyncPayment(undefined, CLIENT.address_base, address), false);
    });
});

test('the host refuses a node it cannot identify, and a payment it has not seen, in one sentence', async() => {
    const answer = await as(host, () => new Promise(resolve => {
        const res = {code: 200, status: code => (res.code = code, res), send: body => resolve({code: res.code, body})};
        serveEndpoint.handler(null, {
            method: 'GET',
            params: {nodeID: CLIENT.address_base, nodeSignature: walletUtils.signMessage(SENDER.node_private_key, HOST.address_base)},
            query : {p0: 'x', p1: shardID(), p4: CLIENT.public_key}
        }, res);
    }));
    assert.strictEqual(answer.code, 401);
    const unpaid = await requestThroughHost(offer, {paymentID: 'not-paid', shardID: shardID(), cursor: '', limit: 5});
    assert.deepStrictEqual(_.pick(unpaid, ['api_status', 'api_message']), {api_status: 'fail', api_message: MESSAGE.noPayment()});
});

for (const engine of ['sqlite', 'mysql']) {
    test(`a node on ${engine === 'sqlite' ? 'SQLite' : 'MySQL'} buys the sync from the host on MySQL, stops, resumes and copies every hibernated transaction it can check`, async(t) => {
        const side    = clients[engine];
        let payCount  = 0;
        cloudSync.pay = async address => {
            assert.strictEqual(address, offer.sync.address);
            payCount++;
            payments[`${engine}${payCount}`] = `PAYMENT_${engine}_${payCount}`.padEnd(50, '0');
            return payments[`${engine}${payCount}`];
        };
        const hibernated = (await shardQuery(host, 'SELECT transaction_id FROM `transaction` WHERE status = 2 ORDER BY transaction_id')).map(r => r.transaction_id);
        const before     = await as(side, async() => {
            const rows = await shardQuery(side, `SELECT transaction_id, status FROM \`transaction\` WHERE transaction_id IN (${fakes.map(() => '?').join(',')})`, fakes);
            return _.fromPairs(rows.map(r => [r.transaction_id, r.status]));
        });

        // the first call: pays once and stops after one page of 3
        const first = await as(side, () => cloudSync.sync(offer.offer_id, {shardID: shardID(), limit: 3, pageMax: 1}));
        assert.strictEqual(first.refused, undefined, first.refused);
        assert.strictEqual(payCount, 1);
        assert.strictEqual(first.page_count, 1);
        assert.strictEqual(first.done, false);
        assert.strictEqual(first.cursor, hibernated[2]);

        // asked again, it resumes: one more page, from the cursor, without paying again
        const second = await as(side, () => cloudSync.sync(offer.offer_id, {shardID: shardID(), limit: 3, pageMax: 1}));
        assert.strictEqual(payCount, 1);
        assert.strictEqual(second.page_count, 2);
        assert.strictEqual(second.cursor, hibernated[5]);

        // the host keeps its place: a page before the last one asked is refused, with where it resumes
        const earlier = await requestThroughHost(offer, {paymentID: first.payment_transaction_id, shardID: shardID(), cursor: '', limit: 3});
        assert.strictEqual(earlier.api_status, 'fail');
        assert.strictEqual(earlier.api_message, MESSAGE.behind(first.cursor));

        // asked again, it resumes from the cursor without paying again, to the end
        const last = await as(side, () => cloudSync.sync(offer.offer_id, {shardID: shardID(), limit: 3, pageMax: 100}));
        assert.strictEqual(last.refused, undefined, last.refused);
        assert.strictEqual(payCount, 1);
        assert.strictEqual(last.done, true);
        assert.strictEqual(last.payment_transaction_id, first.payment_transaction_id);
        assert.strictEqual(last.page_count, Math.ceil(hibernated.length / 3) + 1);
        t.diagnostic(`${engine}: ${last.transaction_count} stored, ${last.transaction_invalid_list.length} refused by the check, ${last.page_count} pages; ${JSON.stringify(last.transaction_invalid_list.map(r => r.reason))}`);

        // every planted transaction stored as the host had it: hibernated, stable, the same object
        assert.strictEqual(last.transaction_count, PLANTED);
        for (const transactionID of planted) {
            const [copy, original] = [
                await as(side, () => side.db.getRepository('transaction', shardID()).getTransactionObject(transactionID)),
                await as(host, () => host.db.getRepository('transaction', shardID()).getTransactionObject(transactionID))
            ];
            assert.ok(copy, `${transactionID} stored`);
            const [row] = await as(side, () => shardQuery(side, 'SELECT status, is_stable, stable_date FROM `transaction` WHERE transaction_id = ?', [transactionID]));
            assert.strictEqual(row.status, 2);
            assert.strictEqual(copy.status, 2);
            assert.ok(copy.is_stable || copy.stable_date);
            const normalized = await as(side, () => side.db.getRepository('transaction', shardID()).normalizeTransactionObject(copy, {includeUnboundSigners: true}));
            assert.ok(walletUtils.isValidTransactionHash(normalized), `${transactionID} keeps its hash`);
            assert.strictEqual(copy.transaction_signature_list[0].signature, original.transaction_signature_list[0].signature);
        }

        // a transaction that fails the check: not stored, named in the answer
        assert.deepStrictEqual(last.transaction_invalid_list.map(r => r.transaction_id).sort(), hibernated.filter(id => !planted.includes(id)).sort());
        last.transaction_invalid_list.forEach(r => assert.ok(r.reason, `${r.transaction_id} names its reason`));
        const afterRows = await as(side, () => shardQuery(side, `SELECT transaction_id, status FROM \`transaction\` WHERE transaction_id IN (${fakes.map(() => '?').join(',')})`, fakes));
        assert.deepStrictEqual(_.fromPairs(afterRows.map(r => [r.transaction_id, r.status])), before);

        // one payment, one sync: the host refuses that payment now
        const again = await requestThroughHost(offer, {paymentID: first.payment_transaction_id, shardID: shardID(), cursor: last.cursor, limit: 3});
        assert.deepStrictEqual(_.pick(again, ['api_status', 'api_message']), {api_status: 'fail', api_message: MESSAGE.finished});

        // a new sync pays again; a payment the host has not seen stops it with the host's sentence
        cloudSync.pay = async() => 'UNSEEN'.padEnd(50, '0');
        const unseen  = await as(side, () => cloudSync.sync(offer.offer_id, {shardID: shardID(), limit: 3, pageMax: 1}));
        assert.strictEqual(unseen.refused, MESSAGE.noPayment());
        assert.strictEqual(unseen.page_count, 0);
    });
}

test('start_cloud_sync answers a refusal in one sentence and checks its parameters', async() => {
    const ask = (endpoint, query) => as(clients.sqlite, () => new Promise(resolve => {
        const res = {code: 200, status: code => (res.code = code, res), send: body => resolve({code: res.code, body})};
        endpoint.handler(null, {method: 'GET', query, params: {}}, res);
    }));
    assert.strictEqual((await ask(startEndpoint, {})).code, 400);
    assert.strictEqual((await ask(startEndpoint, {p0: offer.offer_id, p2: '0'})).code, 400);
    const unknown = await ask(startEndpoint, {p0: 'no-such-offer'});
    assert.deepStrictEqual(unknown, {code: 200, body: {api_status: 'fail', refused: MESSAGE.noOffer}});
});
