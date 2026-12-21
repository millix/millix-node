import {test} from 'node:test';
import assert from 'node:assert/strict';
import {promisify} from 'node:util';
import {Database} from '../database/database';
import {countBacklog} from '../database/repositories/eligible-backlog';
import {isMysql, openTestDatabase} from './database';
import {settleDelay} from '../core/wallet/spend-rules';

test('eligible backlog matches selection across wallet keys and the global fallback', async t => {
    const db = await openTestDatabase(t, 'shard');
    const repository = new (Database.repositoryClass('Transaction'))(db);
    const write = isMysql ? db.query.bind(db) : promisify(db.run).bind(db);
    const now = Math.floor(Date.now() / 1000);
    t.mock.method(Date, 'now', () => now * 1000);
    const insert = async (id, keys, {status = 1, date = now, age = settleDelay() + 1, stable = 0, outputStable = stable} = {}) => {
        await write('INSERT INTO \`transaction\` (transaction_id, shard_id, transaction_date, node_id_origin, payload_hash, status, create_date, is_stable)' +
            " VALUES (?, 's', ?, 'n', 'h', ?, ?, ?)", [id, date, status, now - age, stable]);
        for (const [position, key] of keys.entries()) {
            await write('INSERT INTO transaction_output (transaction_id, shard_id, output_position, address, address_key_identifier, amount, is_stable)' +
                " VALUES (?, 's', ?, 'a', ?, 1, ?)", [id, position, key, outputStable]);
        }
    };
    await insert('general', ['other']);
    await insert('both', ['local', 'local', 'external']);
    await insert('too-new', ['other'], {age: settleDelay()});
    await insert('new-wallet', ['local', 'external', 'external'], {age: 1});
    await insert('invalid', ['other'], {status: 3});
    await insert('invalid-wallet', ['external'], {status: 3});
    await insert('missing-outputs', []);
    await insert('stable', ['local'], {stable: 1});
    await insert('unstable-output', ['local'], {stable: 1, outputStable: 0});
    await insert('expired', ['other'], {date: 1});
    await insert('unbound', ['other'], {date: 1});
    await write("INSERT INTO transaction_signature (transaction_id, shard_id, address_base, signature, status) VALUES ('unbound', 's', 'a', 'sig', 3)");

    // Enumerate the actual selectors as a reference. A candidate may have
    // several wallet outputs and also qualify for the global fallback.
    const keys = ['local', 'external'];
    const excluded = ['both', 'invalid-wallet', 'general'];
    for (const full of [false, true]) {
        for (const skip of [[], excluded]) {
            const seen = [...skip];
            const selectors = keys.map(key => () => repository.getWalletUnstableTransactions(key, seen));
            selectors.push(() => repository.findUnstableTransaction(seen, full));
            for (const select of selectors) {
                for (let [row] = await select(); row; [row] = await select()) {
                    assert.ok(!seen.includes(row.transaction_id));
                    seen.push(row.transaction_id);
                }
            }
            const expected = seen.length - skip.length;
            assert.equal(expected, 6 + Number(full) - skip.length);
            assert.deepEqual(await countBacklog(repository, [...keys, undefined, 'local'], skip, full), {eligible: expected, unstable: 9});
        }
    }

    assert.equal((await countBacklog(repository, [undefined], [], false)).eligible, 3);
    assert.equal((await countBacklog(repository, [undefined, 'external'], excluded, false)).eligible, 2);

    // The preference applies to wallet and general selection. A missing
    // output, even on just one input, leaves the candidate in the ordinary queue.
    const link = (id, index, position) => write('INSERT INTO transaction_input ' +
        '(transaction_id, shard_id, input_position, output_transaction_id, output_position) ' +
        "VALUES (?, 's', ?, 'stable', ?)", [id, index, position]);
    await link('both', 0, 0);
    await link('both', 1, 1);
    await link('general', 0, 0);
    await link('new-wallet', 0, 0);
    assert.equal((await repository.getWalletUnstableTransactions('local', [], true))[0].transaction_id, 'new-wallet');
    assert.equal((await repository.findUnstableTransaction([], true, true))[0].transaction_id, 'general');
    assert.deepEqual(await repository.findUnstableTransaction(['general'], true, true), []);
    await write("UPDATE transaction_output SET is_double_spend = 1 WHERE transaction_id = 'stable'");
    assert.deepEqual(await repository.getWalletUnstableTransactions('local', [], true), []);
    assert.deepEqual(await repository.findUnstableTransaction([], true, true), []);
    assert.equal((await countBacklog(repository, keys, [], true)).eligible, 7);

    await write("UPDATE \`transaction\` SET is_stable = 1 WHERE transaction_id = 'unbound'");
    assert.deepEqual(await countBacklog(repository, [], [], false), {eligible: 2, unstable: 8});
});

test('SQLite can count a large retry list without scanning stable wallet history', {skip: isMysql}, async t => {
    const db = await openTestDatabase(t, 'main');
    const repository = new (Database.repositoryClass('Transaction'))(db);
    const query = t.mock.method(repository, '_allRows');
    const excluded = Array.from({length: 33000}, (_, i) => String(i));
    assert.deepEqual(await countBacklog(repository, ['local'], excluded), {eligible: 0, unstable: 0});
    assert.equal(query.mock.callCount(), 1);
    const [sql, parameters] = query.mock.calls[0].arguments;
    const plan = await repository._allRows('EXPLAIN QUERY PLAN ' + sql, parameters);
    assert.ok(plan.some(row => /SEARCH t .*\(is_stable=\?( AND create_date<\?)?\)/.test(row.detail)));
    assert.ok(plan.some(row => /SEARCH o .*\(address_key_identifier=\? AND is_stable=\?\)/.test(row.detail)));
});

test('eligible backlog propagates database failures', async () => {
    const repository = {_allRows: async () => { throw new Error('backlog read failed'); }};
    await assert.rejects(countBacklog(repository, ['local']), /backlog read failed/);
});
