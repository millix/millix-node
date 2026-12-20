import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm, stat, unlink, writeFile} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import sqlite3 from 'sqlite3';
import config from '../core/config/config';
import ValidationProofStore from '../core/wallet/validation-proof-store';

const MiB = 1024 * 1024;
const proof = (ids, dependencies = ids, snapshots = [Buffer.from('shared')]) => ({
    ids, dependencies, metadata: Buffer.from(JSON.stringify(ids)), snapshots
});

async function setup(t) {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'millix-validation-proofs-'));
    const file = path.join(folder, 'millix_validation_proofs.sqlite');
    const keyFile = path.join(folder, 'millix_validation_proofs.key');
    let active;
    t.after(async () => {
        await active?.close();
        await rm(folder, {recursive: true, force: true});
    });
    const open = async (bytes = MiB) => {
        await active?.close();
        active = await new ValidationProofStore(folder, bytes).open();
        return active;
    };
    const sql = async statement => {
        const db = new sqlite3.Database(file);
        try {
            return await promisify(db.all).call(db, statement);
        }
        finally {
            await promisify(db.close).call(db);
        }
    };
    return {open, file, keyFile, sql};
}

test('a restart preserves private authenticated proof groups and their remaining aliases', async t => {
    const {open, keyFile} = await setup(t);
    const store = await open();
    const keyInfo = await stat(keyFile);
    assert.equal(keyInfo.size, 32);
    if (process.platform !== 'win32') {
        assert.equal(keyInfo.mode & 0o777, 0o600);
    }
    const first = proof(['child', 'parent'], ['ancestor']);
    store.save(first);
    first.metadata.fill(0);
    first.snapshots[0].fill(0);
    first.ids.push('other');
    await store.drain();
    assert.equal(store.has('other'), false);
    const original = await store.get('parent');
    assert.deepEqual(original.metadata, proof(['child', 'parent']).metadata);
    assert.deepEqual(original.snapshots, proof([]).snapshots);
    store.save(proof(['parent'], ['winner']));
    const restarted = await open();
    assert.equal(store.has('child'), false);
    assert.deepEqual(await restarted.get('child'), {...original, ids: ['child']});
    const replacement = await restarted.get('parent');
    assert.notEqual(replacement.key, original.key);
    restarted.delete(replacement.key);
    assert.equal(await restarted.get('parent'), undefined);
    const again = await open();
    assert.equal(again.has('parent'), false);
    assert.equal(again.has('child'), true);
    again.delete(replacement.key);
    assert.deepEqual(await again.get('child'), {...original, ids: ['child']});
});

test('the 5 GiB default persists a full 64 MiB proof plus metadata and rejects larger snapshots', async t => {
    const {open, file} = await setup(t);
    const budget = config.CONSENSUS_VALIDATION_PROOF_CACHE_MIB * MiB;
    assert.equal(budget, 5 * 1024 * MiB);
    const store = await open(budget);
    assert.ok((await stat(file)).size < MiB);
    const snapshot = Buffer.alloc(64 * MiB, 42);
    store.save(proof(['large'], ['source'], [snapshot]));
    await store.drain();
    assert.ok((await stat(file)).size > 64 * MiB);
    store.save(proof(['too-large'], ['source'], [snapshot, Buffer.from('x')]));
    const restarted = await open(budget);
    assert.equal(restarted.has('too-large'), false);
    const row = await restarted.get('large');
    assert.equal(row.snapshots.length, 1);
    assert.ok(row.snapshots[0].equals(snapshot));
    restarted.invalidate('source');
    await restarted.drain();
    assert.equal(restarted.has('large'), false);
});

test('shared snapshots survive supersession and invalidation until their final owner is removed', async t => {
    const {open, sql} = await setup(t);
    const store = await open();
    const shared = Buffer.alloc(512 * 1024, 12);
    store.save(proof(['p', 'p2'], ['x'], [shared, Buffer.from('old')]));
    await store.drain();
    store.save(proof(['q'], ['x', 'y'], [shared]));
    await store.drain();
    store.save(proof(['r'], ['y'], [Buffer.from('child'), shared]));
    await store.drain();
    store.save(proof(['p', 'p2'], ['x'], [shared]));
    await store.drain();
    assert.deepEqual(await sql('SELECT count(*) AS n FROM chunk'), [{n: 2}]);
    assert.deepEqual(await sql('SELECT count(*) AS n FROM proof'), [{n: 3}]);
    const before = store.generation;
    const pending = store.get('q');
    store.invalidate('x');
    assert.ok(store.generation > before);
    assert.equal(await pending, undefined);
    assert.equal(await store.get('p'), undefined);
    assert.equal(store.has('p2'), false);
    assert.equal(store.has('q'), false);
    const remaining = await store.get('r');
    assert.deepEqual(remaining.snapshots, [Buffer.from('child'), shared]);
    store.delete(remaining.key);
    await store.drain();
    for (const table of ['alias', 'proof', 'dependency', 'part', 'chunk']) {
        assert.deepEqual(await sql(`SELECT count(*) AS n FROM ${table}`), [{n: 0}]);
    }
});

test('a burst of invalidations only removes affected proofs and respects later saves', async t => {
    const {open} = await setup(t);
    const store = await open();
    store.save(proof(['unrelated']));
    store.save(proof(['old'], ['input-4500']));
    for (let i = 0; i < 5000; i++) {
        store.invalidate('input-' + i);
    }
    store.save(proof(['new'], ['input-4500']));
    const restart = await open();
    assert.ok(restart.has('unrelated'));
    assert.ok(restart.has('new'));
    assert.equal(restart.has('old'), false);
});

test('the file budget includes indexes and eviction removes the oldest whole group', async t => {
    const {open, file} = await setup(t);
    const store = await open();
    const large = value => [Buffer.alloc(400 * 1024, value)];
    for (const id of ['one', 'two', 'three']) {
        store.save(proof([id, id + 'child'], [id], large(id)));
        await store.drain();
        assert.ok((await stat(file)).size <= MiB);
    }
    assert.equal(store.has('one'), false);
    assert.equal(store.has('onechild'), false);
    assert.ok(store.has('two'));
    assert.ok(store.has('three'));
    const dependencies = Array.from({length: 6000}, (_, i) => String(i).padStart(100, 'a'));
    store.save(proof(['two'], dependencies, [Buffer.alloc(256 * 1024)]));
    await store.drain();
    // Its raw payload fits, but its indexes do not. Keep both existing proofs.
    assert.deepEqual((await store.get('two')).snapshots, large('two'));
    assert.ok(store.has('three'));
    assert.ok((await stat(file)).size <= MiB);
    const reduced = await open(600 * 1024);
    assert.equal(reduced.has('two'), false);
    assert.ok(reduced.has('three'));
    assert.ok((await stat(file)).size <= 600 * 1024);
});

for (const [name, change] of [
    ['metadata', "UPDATE proof SET metadata = X'00' WHERE key = 1"],
    ['authentication tag', "UPDATE proof SET mac = X'00' WHERE key = 1"],
    ['chunk bytes', "UPDATE chunk SET body = X'00' WHERE body = X'41'"],
    ['snapshot order', 'UPDATE part SET position = 2 WHERE owner = 1 AND position = 0'],
    ['snapshot count', 'DELETE FROM part WHERE owner = 1 AND position = 0']
]) {
    test(`tampering with ${name} never exposes an unauthenticated proof`, async t => {
        const {open, sql} = await setup(t);
        const store = await open();
        store.save(proof(['a', 'b'], ['x'], [Buffer.from('A'), Buffer.from('B')]));
        store.save(proof(['other']));
        await store.close();
        await sql(change);
        const restarted = await open();
        const before = restarted.generation;
        assert.equal(await restarted.get('b'), undefined);
        assert.ok(restarted.generation > before);
        assert.equal(restarted.has('a'), false);
        assert.ok(await restarted.get('other'));
    });
}

test('losing the local key discards all entries and malformed keys prevent startup', async t => {
    const {open, keyFile} = await setup(t);
    const store = await open();
    store.save(proof(['old']));
    await store.close();
    await unlink(keyFile);
    const restarted = await open();
    assert.equal(restarted.has('old'), false);
    await restarted.close();
    await writeFile(keyFile, 'invalid');
    await assert.rejects(open(), /Invalid validation proof key/);
});

test('a failed queued write rolls back and disables the store without rejecting later reads', async t => {
    const {open, sql} = await setup(t);
    const store = await open();
    store.save(proof(['old']));
    await store.drain();
    await sql("CREATE TRIGGER fail BEFORE INSERT ON alias BEGIN SELECT RAISE(ABORT, 'failed insert'); END");
    const before = store.generation;
    store.save(proof(['old', 'new']));
    assert.equal(await store.get('old'), undefined);
    await store.drain();
    assert.ok(store.generation > before);
    assert.equal(store.has('old'), false);
    const restarted = await open();
    assert.deepEqual((await restarted.get('old')).metadata, proof(['old']).metadata);
    assert.equal(restarted.has('new'), false);
});

test('the queue is bounded and close drains accepted saves while cancelling reads', async t => {
    const {open} = await setup(t);
    const store = await open();
    store.save(proof(['initial']));
    await store.drain();
    for (let i = 0; i < 80; i++) {
        store.save(proof([String(i)]));
    }
    await store.drain();
    assert.equal(store.has('79'), false);
    const body = Buffer.alloc(600 * 1024);
    store.save(proof(['accepted'], ['x'], [body]));
    store.save(proof(['overflow'], ['y'], [body]));
    const pending = store.get('initial');
    const closing = store.close();
    assert.equal(await pending, undefined);
    await closing;
    const restarted = await open();
    assert.ok(restarted.has('accepted'));
    assert.equal(restarted.has('overflow'), false);

    const initial = await restarted.get('initial');
    restarted.invalidate('x');
    restarted.save(proof(['same'], ['x']));
    restarted.save(proof(['keep'], ['z']));
    restarted.delete(initial.key);
    restarted.invalidate('x');
    await restarted.drain();
    assert.equal(restarted.has('accepted'), false);
    assert.equal(restarted.has('same'), false);
    assert.equal(restarted.has('initial'), false);
    assert.ok(restarted.has('keep'));
});
