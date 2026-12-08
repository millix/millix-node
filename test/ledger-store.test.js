// What storing a transaction and making it stable leave in the ledger, asked
// through the repository on the engine the tests run with. On SQLite the
// repository does it a statement at a time; on the enterprise version's
// engine one stored procedure does it (scripts/mysql/procedure.sql). The same
// rows are expected of both.
import assert from 'node:assert/strict';
import crypto from 'crypto';
import {describe, test} from 'node:test';
import base58 from 'bs58';
import secp256k1 from 'secp256k1';
import walletUtils from '../core/wallet/wallet-utils';
import database from '../database/database';
import Address from '../database/repositories/address';
import Normalization from '../database/repositories/normalization';
import Transaction from '../database/repositories/transaction';
import {isMysql, openTestDatabase} from './database';

const hash = text => crypto.createHash('sha256').update(text).digest();
const id   = (kind, name) => {
    const digest = hash(`ledger-store-test:${kind}:${name}`);
    return base58.encode(Buffer.concat([digest, digest.subarray(0, 4)])).padEnd(48, '1').substring(0, 48);
};

const SHARD_ID = id('shard', 'one');
const NOW      = Math.floor(Date.now() / 1000);

const all = (connection, sql, parameters = []) => new Promise((resolve, reject) => connection.all(sql, parameters, (error, rows) => error ? reject(error) : resolve(rows.map(row => ({...row})))));
const run = (connection, sql, parameters = []) => new Promise((resolve, reject) => connection.run(sql, parameters, error => error ? reject(error) : resolve()));

async function openLedger(t, {withShard = false} = {}) {
    const mainDB   = await openTestDatabase(t, 'main');
    mainDB.shardID = `main-${t.name}`;
    const addresses     = new Address(mainDB);
    const normalization = new Normalization(mainDB);
    addresses.setNormalizationRepository(normalization);
    await Promise.all([normalization.load(), addresses.loadAddressVersion()]);
    const version = addresses.getDefaultAddressVersion().version;

    const repositories   = new Map();
    const makeRepository = connection => {
        const repository = new Transaction(connection);
        repository.setAddressRepository(addresses);
        repository.setNormalizationRepository(normalization);
        repositories.set(connection.shardID, repository);
        return repository;
    };
    const main           = makeRepository(mainDB);
    let shard;
    if (withShard) {
        const shardDB   = await openTestDatabase(t, 'shard', {shardZero: mainDB});
        shardDB.shardID = `shard-${t.name}`;
        shard           = makeRepository(shardDB);
    }
    t.mock.method(database, 'getRepository', (name, shardID) => ({
        address    : addresses,
        transaction: repositories.get(shardID) || main
    })[name]);
    t.mock.method(database, 'applyShards', callback => Promise.all([...repositories.keys()].map(shardID => callback(shardID).catch(() => []))).then(results => results.flat()));
    t.mock.method(database, 'firstShards', async callback => {
        for (const shardID of repositories.keys()) {
            const result = await Promise.resolve().then(() => callback(shardID)).catch(() => undefined);
            if (result) {
                return result;
            }
        }
    });

    const wallets = new Map();
    const wallet  = name => {
        if (!wallets.has(name)) {
            const publicKey = Buffer.from(secp256k1.publicKeyCreate(hash(`ledger-store-test:key:${name}`)));
            const base      = walletUtils.getAddressFromPublicKey(publicKey);
            wallets.set(name, {
                base,
                address   : base + version + base,
                key_public: base58.encode(publicKey)
            });
        }
        return wallets.get(name);
    };

    /**
     * a transaction as the node receives it. inputs: [[name of the
     * transaction spent from, output position]]
     */
    const transaction = (name, {
        date = NOW - 1000,
        from = 'sender',
        to = 'receiver',
        inputs = [],
        parents = [],
        signer = undefined,
        attribute = undefined
    } = {}) => {
        const sender = wallet(from), receiver = wallet(to);
        const stored = {
            transaction_id            : id('transaction', name),
            shard_id                  : SHARD_ID,
            payload_hash              : id('payload', name),
            transaction_date          : new Date(date * 1000).toISOString(),
            node_id_origin            : wallet('node').base,
            node_id_proxy             : wallet('proxy').base,
            version                   : '0a0',
            transaction_parent_list   : parents.map(parent => id('transaction', parent)),
            transaction_input_list    : inputs.map(([source, position], inputPosition) => ({
                input_position         : inputPosition,
                output_transaction_id  : id('transaction', source),
                output_position        : position,
                output_shard_id        : SHARD_ID,
                output_transaction_date: date - 500,
                address_base           : sender.base,
                address_version        : version,
                address_key_identifier : sender.base
            })),
            transaction_output_list   : [
                {
                    output_position       : 0,
                    address_base          : receiver.base,
                    address_version       : version,
                    address_key_identifier: receiver.base,
                    amount                : 7000
                },
                {
                    output_position       : 1,
                    address_base          : sender.base,
                    address_version       : version,
                    address_key_identifier: sender.base,
                    amount                : 2000
                },
                {
                    output_position       : -1,
                    address_base          : wallet('proxy').base,
                    address_version       : version,
                    address_key_identifier: wallet('proxy').base,
                    amount                : 1000
                }
            ],
            transaction_signature_list: [
                signer || {
                    address_base     : sender.base,
                    signature        : id('signature', name).padEnd(88, '2'),
                    address_attribute: {key_public: sender.key_public}
                }
            ]
        };
        if (attribute) {
            stored.transaction_output_attribute = attribute;
        }
        return stored;
    };

    const forget = (...names) => names.forEach(name => repositories.forEach(repository => repository.clearTransactionObjectCache(id('transaction', name))));
    t.after(() => forget(...['a', 'b', 'c', 'd', 'e', 'parent', 'source', 'child', 'spender', 'grand']));

    const header  = (repository, name) => all(repository.database, 'SELECT transaction_id, shard_id, version, payload_hash, transaction_date, node_id_origin, node_id_proxy, parent_date, is_parent, stable_date, is_stable, timeout_date, is_timeout, status FROM `transaction` WHERE transaction_id = ?', [id('transaction', name)]).then(rows => rows[0]);
    const outputs = (repository, name) => all(repository.database, 'SELECT output_position, address, address_key_identifier, amount, spent_date, is_spent, is_stable, is_double_spend, status FROM transaction_output WHERE transaction_id = ? ORDER BY output_position', [id('transaction', name)]);
    return {
        main,
        shard,
        mainDB,
        addresses,
        version,
        wallet,
        transaction,
        header,
        outputs
    };
}

describe('storing a transaction', () => {
    test('writes every row of it', async t => {
        const {main, mainDB, wallet, version, transaction, header, outputs} = await openLedger(t);
        const stored   = transaction('a', {
            inputs   : [['source', 0], ['source', 3]],
            parents  : ['parent', 'grand'],
            attribute: {transaction_output_metadata: {note: 'it\'s a "note" \\ with 🚀'}}
        });
        const expected = JSON.parse(JSON.stringify(stored));
        const answered = await main.addTransactionFromObject(stored, true);
        assert.equal(answered, stored);
        // the object given is given back as it was
        assert.deepEqual(JSON.parse(JSON.stringify(stored)), expected);

        const transactionID = id('transaction', 'a');
        const sender = wallet('sender'), receiver = wallet('receiver'), proxy = wallet('proxy');
        assert.deepEqual(await header(main, 'a'), {
            transaction_id  : transactionID,
            shard_id        : SHARD_ID,
            version         : '0a0',
            payload_hash    : id('payload', 'a'),
            transaction_date: NOW - 1000,
            node_id_origin  : wallet('node').base,
            node_id_proxy   : proxy.base,
            parent_date     : null,
            is_parent       : 0,
            stable_date     : null,
            is_stable       : 0,
            timeout_date    : null,
            is_timeout      : 0,
            status          : 1
        });
        assert.deepEqual(await outputs(main, 'a'), [[-1, proxy, 1000], [0, receiver, 7000], [1, sender, 2000]].map(([position, owner, amount]) => ({
            output_position       : position,
            address               : owner.address,
            address_key_identifier: owner.base,
            amount,
            spent_date            : null,
            is_spent              : 0,
            is_stable             : 0,
            is_double_spend       : 0,
            status                : 1
        })));
        assert.deepEqual(await all(mainDB, 'SELECT shard_id, input_position, address, address_key_identifier, output_transaction_id, output_position, output_transaction_date, output_shard_id, double_spend_date, is_double_spend, status FROM transaction_input WHERE transaction_id = ? ORDER BY input_position', [transactionID]),
            [[0, 0], [1, 3]].map(([position, outputPosition]) => ({
                shard_id               : SHARD_ID,
                input_position         : position,
                address                : sender.address,
                address_key_identifier : sender.base,
                output_transaction_id  : id('transaction', 'source'),
                output_position        : outputPosition,
                output_transaction_date: NOW - 1500,
                output_shard_id        : SHARD_ID,
                double_spend_date      : null,
                is_double_spend        : 0,
                status                 : 1
            })));
        assert.deepEqual((await all(mainDB, 'SELECT transaction_id_parent, shard_id FROM transaction_parent WHERE transaction_id_child = ?', [transactionID])).map(row => row.transaction_id_parent).sort(),
            [id('transaction', 'parent'), id('transaction', 'grand')].sort());
        assert.deepEqual(await all(mainDB, 'SELECT shard_id, address_base, signature, status, signer_data FROM transaction_signature WHERE transaction_id = ?', [transactionID]), [
            {
                shard_id    : SHARD_ID,
                address_base: sender.base,
                signature   : id('signature', 'a').padEnd(88, '2'),
                status      : 1,
                signer_data : JSON.stringify({address_attribute: {key_public: sender.key_public}})
            }
        ]);
        const attributes = await all(mainDB, 'SELECT shard_id, value FROM transaction_output_attribute WHERE transaction_id = ?', [transactionID]);
        assert.deepEqual(attributes, [
            {
                shard_id: SHARD_ID,
                value   : JSON.stringify({note: 'it\'s a "note" \\ with 🚀'})
            }
        ]);
        // the addresses it names, and its signer's key
        assert.deepEqual((await all(mainDB, 'SELECT address, address_base, address_version, address_key_identifier FROM address ORDER BY address')), [sender, receiver, proxy].map(owner => ({
            address               : owner.address,
            address_base          : owner.base,
            address_version       : version,
            address_key_identifier: owner.base
        })).sort((a, b) => a.address < b.address ? -1 : 1));
        assert.deepEqual(await all(mainDB, 'SELECT address_base, value FROM address_attribute'), [
            {
                address_base: sender.base,
                value       : sender.key_public
            }
        ]);
        // and it reads back as the node reads a transaction
        const read = await main.getTransactionObjectFromDB(transactionID);
        assert.deepEqual(main.normalizeTransactionObject(read).transaction_output_list.map(output => output.amount).sort(), [1000, 2000, 7000]);
        assert.equal(read.transaction_signature_list[0].address_attribute.key_public, sender.key_public);
    });

    test('marks the outputs it spends and its parents, wherever they are', async t => {
        const {main, shard, transaction, header, outputs} = await openLedger(t, {withShard: true});
        // the parent and the transaction spent from are in the shard, the new transaction goes to the main database
        await shard.addTransactionFromObject(transaction('parent', {date: NOW - 3000}), true);
        await shard.addTransactionFromObject(transaction('source', {date: NOW - 2500}), true);
        await main.addTransactionFromObject(transaction('a', {
            date   : NOW - 1000,
            inputs : [['source', 1]],
            parents: ['parent', 'grand']
        }), true);

        const marked = await header(shard, 'parent');
        assert.equal(marked.is_parent, 1);
        assert.equal(marked.parent_date, NOW - 1000);
        const spent = await outputs(shard, 'source');
        assert.deepEqual(spent.map(output => [output.output_position, output.is_spent]), [[-1, 0], [0, 0], [1, 1]]);
        assert.ok(Math.abs(spent[2].spent_date - NOW) < 120, `spent date ${spent[2].spent_date}`);
        assert.equal((await header(main, 'a')).is_parent, 0);
    });

    test('a transaction stored after the one that spends it, and after its child, is marked at once', async t => {
        const {main, shard, transaction, header, outputs} = await openLedger(t, {withShard: true});
        await shard.addTransactionFromObject(transaction('spender', {
            date   : NOW - 800,
            inputs : [['a', 0]],
            parents: ['a']
        }), true);
        await shard.addTransactionFromObject(transaction('child', {
            date   : NOW - 900,
            parents: ['a']
        }), true);
        await main.addTransactionFromObject(transaction('a', {date: NOW - 1000}), true);

        const stored = await header(main, 'a');
        assert.equal(stored.is_parent, 1);
        assert.ok([NOW - 900, NOW - 800].includes(stored.parent_date), `parent date ${stored.parent_date}`);
        assert.deepEqual((await outputs(main, 'a')).map(output => [output.output_position, output.is_spent, output.spent_date]), [[-1, 0, null], [0, 1, NOW - 800], [1, 0, null]]);
    });

    test('a transaction with a signer bound to no key is kept, marks nothing and counts for nothing', async t => {
        const {main, mainDB, wallet, transaction, header, outputs} = await openLedger(t);
        const sender = wallet('sender'), stranger = wallet('stranger');
        await main.addTransactionFromObject(transaction('parent', {date: NOW - 3000}), true);
        await main.addTransactionFromObject(transaction('source', {date: NOW - 2500}), true);
        await main.addTransactionFromObject(transaction('a', {
            inputs : [['source', 0]],
            parents: ['parent'],
            signer : {
                address_base     : sender.base,
                signature        : id('signature', 'unbound').padEnd(88, '2'),
                address_attribute: {key_public: stranger.key_public}
            }
        }), true);
        assert.equal((await header(main, 'parent')).is_parent, 0);
        assert.deepEqual((await outputs(main, 'source')).map(output => output.is_spent), [0, 0, 0]);
        assert.deepEqual(await all(mainDB, 'SELECT status FROM transaction_signature WHERE transaction_id = ?', [id('transaction', 'a')]), [{status: 3}]);
        // a transaction it spends from, stored later, does not take it for a spender
        await main.addTransactionFromObject(transaction('b', {
            inputs : [['c', 0]],
            parents: ['c'],
            signer : {
                address_base     : sender.base,
                signature        : id('signature', 'unbound b').padEnd(88, '2'),
                address_attribute: {key_public: stranger.key_public}
            }
        }), true);
        await main.addTransactionFromObject(transaction('c'), true);
        assert.equal((await header(main, 'c')).is_parent, 0);
        assert.deepEqual((await outputs(main, 'c')).map(output => output.is_spent), [0, 0, 0]);
    });

    test('a transaction stored a second time is left as it is', async t => {
        const {main, mainDB, transaction, header, outputs} = await openLedger(t);
        await main.addTransactionFromObject(transaction('a', {attribute: {transaction_output_metadata: {note: 'first'}}}), true);
        await main.updateTransactionAsStable(id('transaction', 'a'));
        const before = [await header(main, 'a'), await outputs(main, 'a'), await all(mainDB, 'SELECT * FROM transaction_signature'), await all(mainDB, 'SELECT * FROM transaction_output_attribute'), await all(mainDB, 'SELECT * FROM address ORDER BY address')];
        main.clearTransactionObjectCache(id('transaction', 'a'));
        await main.addTransactionFromObject({
            ...transaction('a', {attribute: {transaction_output_metadata: {note: 'second'}}}),
            payload_hash: id('payload', 'another')
        }, true);
        assert.deepEqual([await header(main, 'a'), await outputs(main, 'a'), await all(mainDB, 'SELECT * FROM transaction_signature'), await all(mainDB, 'SELECT * FROM transaction_output_attribute'), await all(mainDB, 'SELECT * FROM address ORDER BY address')], before);
    });

    test('status follows the age of a transaction that is not the wallet\'s own', async t => {
        const {main, transaction, header} = await openLedger(t);
        await main.addTransactionFromObject(transaction('a', {date: NOW - 60}), false);
        await main.addTransactionFromObject(transaction('b', {date: NOW - 400 * 86400}), false);
        await main.addTransactionFromObject(transaction('c', {date: NOW - 400 * 86400}), true);
        assert.deepEqual([(await header(main, 'a')).status, (await header(main, 'b')).status, (await header(main, 'c')).status], [1, 2, 1]);
    });
});

describe('making a transaction stable', () => {
    test('marks it and the transactions it spends from stable, and their outputs spent or not', async t => {
        const {main, mainDB, transaction, header, outputs} = await openLedger(t);
        await main.addTransactionFromObject(transaction('source', {date: NOW - 2500}), true);
        await main.addTransactionFromObject(transaction('a', {
            date  : NOW - 1000,
            inputs: [['source', 0]]
        }), true);
        await main.addTransactionFromObject(transaction('spender', {
            date  : NOW - 500,
            inputs: [['a', 1]]
        }), true);
        // marks that went wrong on the way are put right
        await run(mainDB, 'UPDATE transaction_output SET is_spent = 0, spent_date = NULL, is_double_spend = 1, double_spend_date = 5 WHERE transaction_id IN (?, ?)', [id('transaction', 'a'), id('transaction', 'source')]);
        await run(mainDB, 'UPDATE transaction_input SET is_double_spend = 1, double_spend_date = 5 WHERE transaction_id = ?', [id('transaction', 'a')]);

        await main.updateTransactionAsStable(id('transaction', 'a'));

        for (const name of ['a', 'source']) {
            const stored = await header(main, name);
            assert.equal(stored.is_stable, 1, name);
            assert.ok(Math.abs(stored.stable_date - NOW) < 120, `${name} stable date ${stored.stable_date}`);
        }
        assert.equal((await header(main, 'spender')).is_stable, 0);
        assert.deepEqual((await outputs(main, 'a')).map(output => [output.output_position, output.is_stable, output.is_double_spend, output.is_spent, output.spent_date]),
            [[-1, 1, 0, 0, null], [0, 1, 0, 0, null], [1, 1, 0, 1, NOW - 500]]);
        assert.deepEqual((await outputs(main, 'source')).map(output => [output.output_position, output.is_stable, output.is_double_spend, output.is_spent, output.spent_date]),
            [[-1, 1, 0, 0, null], [0, 1, 0, 1, NOW - 1000], [1, 1, 0, 0, null]]);
        assert.deepEqual((await outputs(main, 'spender')).map(output => output.is_stable), [0, 0, 0]);
        assert.deepEqual(await all(mainDB, 'SELECT is_double_spend, double_spend_date FROM transaction_input WHERE transaction_id = ?', [id('transaction', 'a')]), [
            {
                is_double_spend  : 0,
                double_spend_date: null
            }
        ]);
    });

    test('an output whose only spender is invalid or a double spend is not spent', async t => {
        const {main, mainDB, transaction, outputs} = await openLedger(t);
        await main.addTransactionFromObject(transaction('a'), true);
        await main.addTransactionFromObject(transaction('spender', {
            date  : NOW - 500,
            inputs: [['a', 0]]
        }), true);
        await main.addTransactionFromObject(transaction('b', {
            date  : NOW - 400,
            inputs: [['a', 1]]
        }), true);
        await run(mainDB, 'UPDATE transaction_output SET status = 3 WHERE transaction_id = ?', [id('transaction', 'spender')]);
        await run(mainDB, 'UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = ?', [id('transaction', 'b')]);
        await main.updateTransactionAsStable(id('transaction', 'a'));
        assert.deepEqual((await outputs(main, 'a')).map(output => [output.is_spent, output.spent_date]), [[0, null], [0, null], [0, null]]);
    });

    test('the whole path its inputs lead back to becomes stable', async t => {
        const {main, transaction, header, outputs} = await openLedger(t);
        await main.addTransactionFromObject(transaction('grand', {date: NOW - 3000}), true);
        await main.addTransactionFromObject(transaction('source', {
            date  : NOW - 2500,
            inputs: [['grand', 0]]
        }), true);
        await main.addTransactionFromObject(transaction('a', {
            date  : NOW - 1000,
            inputs: [['source', 0], ['source', 1]]
        }), true);
        await main.addTransactionFromObject(transaction('b', {date: NOW - 900}), true);

        await main.setPathAsStableFrom(id('transaction', 'a'));

        assert.deepEqual(await Promise.all(['a', 'source', 'grand', 'b'].map(name => header(main, name).then(stored => stored.is_stable))), [1, 1, 1, 0]);
        assert.deepEqual((await outputs(main, 'grand')).map(output => [output.output_position, output.is_stable, output.is_spent, output.spent_date]), [[-1, 1, 0, null], [0, 1, 1, NOW - 2500], [1, 1, 0, null]]);
        assert.deepEqual((await outputs(main, 'source')).map(output => [output.output_position, output.is_stable, output.is_spent, output.spent_date]), [[-1, 1, 0, null], [0, 1, 1, NOW - 1000], [1, 1, 1, NOW - 1000]]);
        assert.deepEqual((await outputs(main, 'a')).map(output => [output.is_stable, output.is_spent]), [[1, 0], [1, 0], [1, 0]]);
    });
});

describe('many stores at once (the enterprise version)', {skip: !isMysql && 'the tests run on SQLite'}, () => {
    const PAIRS = 60;

    // a transaction, the one that spends it and its child are sent to the
    // server at the same moment, on connections of their own, without the
    // node's own lock in between: the server alone has to keep the marks
    test('the server loses no spent mark and no parent mark, whichever of two transactions is stored first', {timeout: 120000}, async t => {
        const {main, mainDB, transaction} = await openLedger(t);
        const ledger   = JSON.stringify([mainDB.databaseName]);
        const calls    = [];
        const original = main.database.call.bind(main.database);
        // the repository builds what the procedure is given; the calls are held back and sent together
        t.mock.method(main.database, 'call', (name, parameters) => name === 'transaction_store' ? new Promise((resolve, reject) => calls.push({
            parameters,
            resolve,
            reject
        })) : original(name, parameters));
        const stores = [];
        for (let i = 0; i < PAIRS; i++) {
            stores.push(main.addTransactionFromObject(transaction(`source ${i}`, {
                date: NOW - 2000,
                from: `wallet ${i}`,
                to  : `wallet ${i + 1}`
            }), true));
        }
        // the stores of the spenders would wait in the node for the sources: sent by hand instead
        const spenders = [];
        for (let i = 0; i < PAIRS; i++) {
            const stored = transaction(`spender ${i}`, {
                date   : NOW - 1000 + i,
                from   : `wallet ${i + 1}`,
                to     : `wallet ${i + 2}`,
                inputs : [[`source ${i}`, 0]],
                parents: [`source ${i}`]
            });
            const sender = stored.transaction_input_list[0];
            spenders.push(JSON.stringify({
                transaction_id  : stored.transaction_id,
                shard_id        : stored.shard_id,
                version         : stored.version,
                payload_hash    : stored.payload_hash,
                transaction_date: NOW - 1000 + i,
                node_id_origin  : stored.node_id_origin,
                node_id_proxy   : stored.node_id_proxy,
                status          : 1,
                create_date     : NOW,
                row_create_date : NOW,
                spent_date      : NOW,
                mark            : 1,
                parent          : stored.transaction_parent_list,
                input           : stored.transaction_input_list.map(input => ({
                    input_position         : input.input_position,
                    address                : input.address_base + input.address_version + input.address_key_identifier,
                    address_key_identifier : input.address_key_identifier,
                    output_transaction_id  : input.output_transaction_id,
                    output_position        : input.output_position,
                    output_transaction_date: input.output_transaction_date,
                    output_shard_id        : input.output_shard_id
                })),
                output          : stored.transaction_output_list.map(output => ({
                    output_position       : output.output_position,
                    address               : output.address_base + output.address_version + output.address_key_identifier,
                    address_key_identifier: output.address_key_identifier,
                    amount                : output.amount
                })),
                attribute       : [],
                signature       : [
                    {
                        address_base: sender.address_base,
                        signature   : stored.transaction_signature_list[0].signature,
                        status      : 1,
                        create_date : NOW,
                        signer_data : '{}'
                    }
                ],
                address         : []
            }));
        }
        while (calls.length < PAIRS) {
            await new Promise(resolve => setTimeout(resolve, 5));
        }
        // every source and every spender at the same moment, the spenders first for half of them
        await Promise.all(calls.map((held, i) => {
            const source  = () => original('transaction_store', held.parameters).then(held.resolve, held.reject);
            const spender = () => original('transaction_store', [spenders[i], ledger]);
            return i % 2 === 0 ? Promise.all([source(), spender()]) : Promise.all([spender(), source()]);
        }));
        await Promise.all(stores);

        const unmarked = await all(mainDB, `SELECT o.transaction_id, o.output_position FROM transaction_input i
                                            JOIN transaction_output o ON o.transaction_id = i.output_transaction_id AND o.output_position = i.output_position
                                            WHERE o.is_spent = 0 OR o.spent_date IS NULL`);
        assert.deepEqual(unmarked, []);
        assert.equal((await all(mainDB, 'SELECT COUNT(*) AS spent FROM transaction_output WHERE is_spent = 1'))[0].spent, PAIRS);
        const parents = await all(mainDB, `SELECT t.transaction_id FROM transaction_parent p JOIN \`transaction\` t ON t.transaction_id = p.transaction_id_parent
                                           WHERE t.is_parent = 0 OR t.parent_date IS NULL`);
        assert.deepEqual(parents, []);
        assert.equal((await all(mainDB, 'SELECT COUNT(*) AS transactions FROM `transaction`'))[0].transactions, PAIRS * 2);
    });

    test('the node stores a chain and its branches at once and every mark is there', {timeout: 120000}, async t => {
        const {main, mainDB, transaction} = await openLedger(t);
        const stores = [];
        // a chain in which each spends the one before, sent all at once and
        // out of order, and transactions of their own beside it
        const COUNT  = 80;
        const order  = Array.from({length: COUNT}, (_, i) => i).sort((a, b) => (a * 37 % COUNT) - (b * 37 % COUNT));
        for (const i of order) {
            stores.push(main.addTransactionFromObject(transaction(`chain ${i}`, {
                date   : NOW - 5000 + i,
                from   : `wallet ${i}`,
                to     : `wallet ${i + 1}`,
                inputs : i === 0 ? [] : [[`chain ${i - 1}`, 0]],
                parents: i === 0 ? [] : [`chain ${i - 1}`, 'chain 0']
            }), true));
            stores.push(main.addTransactionFromObject(transaction(`beside ${i}`, {
                date   : NOW - 4000 + i,
                from   : `other ${i}`,
                to     : `other ${i + 1}`,
                parents: ['chain 0']
            }), true));
        }
        await Promise.all(stores);
        t.after(() => Array.from({length: COUNT}, (_, i) => [`chain ${i}`, `beside ${i}`]).flat().forEach(name => main.clearTransactionObjectCache(id('transaction', name))));

        assert.equal((await all(mainDB, 'SELECT COUNT(*) AS transactions FROM `transaction`'))[0].transactions, COUNT * 2);
        assert.deepEqual(await all(mainDB, `SELECT o.transaction_id FROM transaction_input i
                                            JOIN transaction_output o ON o.transaction_id = i.output_transaction_id AND o.output_position = i.output_position
                                            WHERE o.is_spent = 0`), []);
        assert.equal((await all(mainDB, 'SELECT COUNT(*) AS spent FROM transaction_output WHERE is_spent = 1'))[0].spent, COUNT - 1);
        assert.equal((await all(mainDB, 'SELECT COUNT(*) AS parents FROM `transaction` WHERE is_parent = 1'))[0].parents, COUNT - 1);
        // the first of the chain became a parent at the date of its earliest child
        assert.equal((await all(mainDB, 'SELECT parent_date FROM `transaction` WHERE transaction_id = ?', [id('transaction', 'chain 0')]))[0].parent_date, NOW - 5000 + 1);
        assert.equal((await all(mainDB, 'SELECT COUNT(*) AS addresses FROM address'))[0].addresses, new Set((await all(mainDB, 'SELECT address FROM transaction_output')).map(row => row.address)).size);
    });
});
