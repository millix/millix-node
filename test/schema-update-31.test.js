// schema-update-31: a database that ran a first version of migrations 24 to 28
// (its escrow and tangled cloud tables naming parties by node_id) is moved to
// the columns the node uses; a database that ran the rewritten versions is
// left as it is.
import {describe, test} from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import path from 'node:path';
import sqlite3 from 'sqlite3';
import {DATABASE_CONNECTION} from '../core/config/config';
import Schema from '../database/repositories/schema';
import CloudOffer from '../database/repositories/cloud-offer';
import {RENAME_LIST} from '../scripts/migration/schema-update-31';

const MIGRATION_DIR = path.join(__dirname, '..', 'scripts', 'migration');
const KEY           = '1KeyIdentifierOfAWalletxxxxxxxxxx';
const NODE_ID       = '1NodeIdOfAnOldOfferxxxxxxxxxxxxxx';
const NOW           = Math.floor(Date.now() / 1000);

function run(connection, sql, parameters = []) {
    return new Promise((resolve, reject) => connection.run(sql, parameters, error => error ? reject(error) : resolve()));
}

function all(connection, sql, parameters = []) {
    return new Promise((resolve, reject) => connection.all(sql, parameters, (error, rows) => error ? reject(error) : resolve(rows)));
}

// a database as a fresh install makes it today, at version 30
async function openDatabase(t) {
    const schema     = await readFile(path.join(__dirname, '..', 'scripts', 'initialize-millix-sqlite3.sql'), 'utf8');
    const connection = new sqlite3.Database(':memory:');
    t.after(() => new Promise((resolve, reject) => connection.close(error => error ? reject(error) : resolve())));
    await new Promise((resolve, reject) => connection.exec(schema, error => error ? reject(error) : resolve()));
    await run(connection, 'UPDATE schema_information SET value = ? WHERE key = ?', ['30', 'version']);
    return connection;
}

// the tables named as the first versions of migrations 24 to 28 named them
// (git show 0da9434: only the party column and its index differ)
async function makeFirstVersion(connection, tableList) {
    for (const {table, column, index} of RENAME_LIST.filter(rename => tableList.includes(rename.table))) {
        if (index) {
            const [, , newIndex, onColumns] = /^CREATE (UNIQUE )?INDEX IF NOT EXISTS (\w+) ON (.*);$/.exec(index.create);
            await run(connection, `DROP INDEX ${newIndex}`);
            await run(connection, `ALTER TABLE ${table} RENAME COLUMN ${column} TO node_id`);
            await run(connection, `CREATE ${index.create.includes('UNIQUE') ? 'UNIQUE ' : ''}INDEX ${index.drop} ON ${onColumns.replace(column, 'node_id')}`);
        }
        else {
            await run(connection, `ALTER TABLE ${table} RENAME COLUMN ${column} TO node_id`);
        }
    }
}

async function columns(connection, table) {
    return (await all(connection, `PRAGMA table_info(${table})`)).map(row => row.name);
}

async function indexes(connection, table) {
    return (await all(connection, `PRAGMA index_list(${table})`)).map(row => row.name).filter(name => !name.startsWith('sqlite_autoindex')).sort();
}

function offer(offerID, keyIdentifier, publishDate) {
    return {
        offer_id              : offerID,
        address_key_identifier: keyIdentifier,
        service               : 'storage',
        location              : {country: 'US', city: 'Miami'},
        create_date           : publishDate,
        end_date              : NOW + 86400
    };
}

const ALL_TABLES = RENAME_LIST.map(rename => rename.table);

describe('schema-update-31', () => {
    test('a database that ran every first version: each party column renamed, the network copies dropped, the node\'s own records kept', async t => {
        const connection = await openDatabase(t);
        const expected   = {};
        for (const table of ALL_TABLES) {
            expected[table] = {columns: await columns(connection, table), indexes: await indexes(connection, table)};
        }
        await makeFirstVersion(connection, ALL_TABLES);
        assert.ok((await columns(connection, 'cloud_offer')).includes('node_id'));
        assert.deepEqual(await indexes(connection, 'cloud_offer'), ['idx_cloud_offer_create_date', 'idx_cloud_offer_end_date', 'idx_cloud_offer_node_id_service', 'idx_cloud_offer_service_country']);

        await run(connection, 'INSERT INTO cloud_offer (offer_id, node_id, service, country, publish_date, end_date, offer) VALUES (?,?,?,?,?,?,?)',
            ['offer-old', NODE_ID, 'storage', 'US', NOW, NOW + 86400, JSON.stringify({offer_id: 'offer-old', node_id: NODE_ID})]);
        await run(connection, 'INSERT INTO cloud_notice (notice_id, notice_type, node_id, subject, notice, anchor_transaction_id, end_date) VALUES (?,?,?,?,?,?,?)',
            ['notice-old', 'user', NODE_ID, 'subject', '{}', 'anchor', NOW + 86400]);
        await run(connection, 'INSERT INTO cloud_host (node_id, first_offer_date, last_offer_date) VALUES (?,?,?)', [NODE_ID, NOW, NOW]);
        await run(connection, 'INSERT INTO escrow (escrow_address, address_base, role, node_id, terms, unlock_date) VALUES (?,?,?,?,?,?)',
            ['escrow-address', 'address-base', 'payer', NODE_ID, '{"terms":1}', NOW + 3600]);
        await run(connection, 'INSERT INTO cloud_broker_host (node_id, payout_address, update_date) VALUES (?,?,?)', [NODE_ID, 'payout-address', NOW]);
        await run(connection, 'INSERT INTO cloud_broker_payout (transaction_id, node_id, amount) VALUES (?,?,?)', ['transaction', NODE_ID, 1000]);
        await run(connection, 'INSERT INTO cloud_broker_trial_block (node_id) VALUES (?)', [NODE_ID]);

        const schema = new Schema(connection);
        await schema.migrate(31, MIGRATION_DIR);
        assert.equal(await schema.getVersion(), '31');

        for (const table of ALL_TABLES) {
            assert.deepEqual(await columns(connection, table), expected[table].columns, table);
            assert.deepEqual(await indexes(connection, table), expected[table].indexes, table);
        }
        assert.deepEqual(await all(connection, 'SELECT offer_id FROM cloud_offer'), []);
        assert.deepEqual(await all(connection, 'SELECT notice_id FROM cloud_notice'), []);
        assert.deepEqual(await all(connection, 'SELECT address_key_identifier FROM cloud_host'), []);
        assert.deepEqual(await all(connection, 'SELECT escrow_address, payee_key_identifier, terms FROM escrow'),
            [{escrow_address: 'escrow-address', payee_key_identifier: NODE_ID, terms: '{"terms":1}'}]);
        assert.deepEqual(await all(connection, 'SELECT address_key_identifier, payout_address FROM cloud_broker_host'),
            [{address_key_identifier: NODE_ID, payout_address: 'payout-address'}]);
        assert.deepEqual(await all(connection, 'SELECT address_key_identifier, amount FROM cloud_broker_payout'),
            [{address_key_identifier: NODE_ID, amount: 1000}]);
        assert.deepEqual(await all(connection, 'SELECT address_key_identifier FROM cloud_broker_trial_block'),
            [{address_key_identifier: NODE_ID}]);
    });

    test('after it, a storage offer is published and read (the fault: no such column: address_key_identifier)', async t => {
        const connection = await openDatabase(t);
        await makeFirstVersion(connection, ['cloud_offer']);
        const offers = new CloudOffer(connection);
        await assert.rejects(offers.getOffer(KEY, 'storage'), /no such column: address_key_identifier/);
        await assert.rejects(offers.addOffer(offer('offer-1', KEY, NOW)), /no column named address_key_identifier/);

        await new Schema(connection).migrate(31, MIGRATION_DIR);
        assert.equal(await offers.addOffer(offer('offer-1', KEY, NOW)), true);
        assert.deepEqual((await offers.listOffers({service: 'storage'})).map(stored => stored.offer_id), ['offer-1']);
        assert.equal((await offers.getOffer(KEY, 'storage')).offer_id, 'offer-1');
        // one offer per wallet and service: a newer one replaces it
        assert.equal(await offers.addOffer(offer('offer-2', KEY, NOW + 1)), true);
        assert.deepEqual((await offers.listOffers({service: 'storage'})).map(stored => stored.offer_id), ['offer-2']);
    });

    test('a database that ran only the first version of 24 (cloud_offer) and the rewritten 25 to 28', async t => {
        const connection = await openDatabase(t);
        await makeFirstVersion(connection, ['cloud_offer']);
        await run(connection, 'INSERT INTO escrow (escrow_address, address_base, role, payee_key_identifier, terms, unlock_date) VALUES (?,?,?,?,?,?)',
            ['escrow-address', 'address-base', 'payee', KEY, '{}', NOW]);
        await new Schema(connection).migrate(31, MIGRATION_DIR);
        assert.ok((await columns(connection, 'cloud_offer')).includes('address_key_identifier'));
        assert.ok(!(await columns(connection, 'cloud_offer')).includes('node_id'));
        assert.deepEqual(await all(connection, 'SELECT payee_key_identifier FROM escrow'), [{payee_key_identifier: KEY}]);
    });

    test('a database that ran the rewritten versions: nothing changes, its offers kept', async t => {
        const connection = await openDatabase(t);
        const before     = {};
        for (const table of ALL_TABLES) {
            before[table] = {columns: await columns(connection, table), indexes: await indexes(connection, table)};
        }
        const offers = new CloudOffer(connection);
        await offers.addOffer(offer('offer-1', KEY, NOW));
        await run(connection, 'INSERT INTO cloud_host (address_key_identifier, first_offer_date, last_offer_date) VALUES (?,?,?)', [KEY, NOW, NOW]);

        const schema = new Schema(connection);
        await schema.migrate(31, MIGRATION_DIR);
        assert.equal(await schema.getVersion(), '31');
        for (const table of ALL_TABLES) {
            assert.deepEqual({columns: await columns(connection, table), indexes: await indexes(connection, table)}, before[table], table);
        }
        assert.deepEqual((await offers.listOffers({service: 'storage'})).map(stored => stored.offer_id), ['offer-1']);
        assert.deepEqual(await all(connection, 'SELECT address_key_identifier FROM cloud_host'), [{address_key_identifier: KEY}]);
    });

    // includes, not match: a failed match on a whole schema file stalls the test reporter
    test('a fresh install is at the current version and the shard migration 31 is a version step', async () => {
        const version = `VALUES ("version", "${DATABASE_CONNECTION.SCHEMA_VERSION}")`;
        for (const file of ['initialize-millix-sqlite3.sql', 'initialize-millix-shard-sqlite3.sql']) {
            const sql = await readFile(path.join(__dirname, '..', 'scripts', file), 'utf8');
            assert.ok(sql.includes(version), `${file} does not create ${version}`);
        }
        assert.match(await readFile(path.join(MIGRATION_DIR, 'shard', 'schema-update-31.sql'), 'utf8'), /SET value = "31"/);
    });
});
