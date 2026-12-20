import {createHash, createHmac, randomBytes, timingSafeEqual} from 'crypto';
import {promises as fs} from 'fs';
import path from 'path';
import {promisify} from 'util';
import sqlite3 from 'sqlite3';
import {MAX_EVIDENCE_BYTES} from '../config/validation-cache';

const VERSION = 1;
const MAX_PENDING = 32;
// The write queue also owns metadata, aliases and dependency IDs. Leave
// room for those alongside a full-size proof, independent of disk capacity.
const MAX_PENDING_BYTES = 2 * MAX_EVIDENCE_BYTES;
const MAX_INVALIDATIONS = 4096;
const NAME = 'millix_validation_proofs';

// Each alias has exactly one owner. Replacing it removes that name from
// the older group permanently, even if the newer group is later evicted.
const SCHEMA = `
    CREATE TABLE proof (key INTEGER PRIMARY KEY AUTOINCREMENT, metadata BLOB, mac BLOB);
    CREATE TABLE alias (id TEXT PRIMARY KEY, owner INTEGER NOT NULL REFERENCES proof(key)) WITHOUT ROWID;
    CREATE INDEX alias_owner ON alias(owner);
    CREATE TABLE dependency (id TEXT, owner INTEGER REFERENCES proof(key) ON DELETE CASCADE,
                             PRIMARY KEY (id, owner)) WITHOUT ROWID;
    CREATE INDEX dependency_owner ON dependency(owner);
    CREATE TABLE chunk (digest BLOB PRIMARY KEY, body BLOB NOT NULL);
    CREATE TABLE part (owner INTEGER REFERENCES proof(key) ON DELETE CASCADE,
                       position INTEGER, digest BLOB NOT NULL, PRIMARY KEY (owner, position)) WITHOUT ROWID;
    CREATE INDEX part_digest ON part(digest);
    CREATE TRIGGER release_proof AFTER DELETE ON alias
    WHEN NOT EXISTS (SELECT 1 FROM alias WHERE owner = OLD.owner)
    BEGIN DELETE FROM proof WHERE key = OLD.owner; END;
    CREATE TRIGGER release_chunk AFTER DELETE ON part
    WHEN NOT EXISTS (SELECT 1 FROM part WHERE digest = OLD.digest)
    BEGIN DELETE FROM chunk WHERE digest = OLD.digest; END;
    PRAGMA user_version = ${VERSION};
`;

function digest(buffer) {
    return createHash('sha256').update(buffer).digest();
}

// The number of fixed-width digests makes the end of the opaque metadata
// unambiguous. Bind the sequence number too, so another row cannot be replayed.
function authenticate(secret, key, metadata, hashes) {
    const mac = createHmac('sha256', secret).update(`${NAME}:${VERSION}:${key}:${hashes.length}:`).update(metadata);
    for (const hash of hashes) {
        mac.update(hash);
    }
    return mac.digest();
}

// Keep this connection outside the ledger pools. Writing a proof must not
// invalidate the ledger's quiet interval, including on MySQL installations.
export default class ValidationProofStore {
    #secret;

    constructor(folder, maxBytes) {
        this._base = path.join(folder, NAME);
        this._maxBytes = maxBytes;
        this._ids = new Set();
        this._tail = Promise.resolve();
        this._pending = this._pendingBytes = this.generation = 0;
        this._ready = false;
    }

    async open() {
        const keyFile = this._base + '.key';
        let fresh = false;
        try {
            const info = await fs.lstat(keyFile);
            if (!info.isFile() || info.size !== 32 || (process.platform !== 'win32' && (info.mode & 0o077))) {
                throw new Error('Invalid validation proof key');
            }
            this.#secret = await fs.readFile(keyFile);
        }
        catch (error) {
            if (error.code !== 'ENOENT') {
                throw error;
            }
            this.#secret = randomBytes(32);
            await fs.writeFile(keyFile, this.#secret, {flag: 'wx', mode: 0o600});
            fresh = true;
        }
        try {
            this._db = await new Promise((resolve, reject) => {
                const db = new sqlite3.Database(this._base + '.sqlite', error => error ? reject(error) : resolve(db));
            });
            this._all = promisify(this._db.all).bind(this._db);
            const exec = promisify(this._db.exec).bind(this._db);
            await exec('PRAGMA foreign_keys=ON; PRAGMA auto_vacuum=FULL; PRAGMA synchronous=NORMAL;');
            const [{user_version: version}] = await this._all('PRAGMA user_version');
            if (!version) {
                await exec(`BEGIN; ${SCHEMA} COMMIT;`);
            }
            else if (version !== VERSION) {
                throw new Error('Unsupported validation proof store');
            }
            const [{page_size: pageSize}] = await this._all('PRAGMA page_size');
            this._pages = Math.floor(this._maxBytes / pageSize);
            await this._all('BEGIN IMMEDIATE');
            if (fresh) {
                await this._all('DELETE FROM alias');
            }
            await this._trim();
            await this._all('COMMIT');
            this._ids = new Set((await this._all('SELECT id FROM alias')).map(row => row.id));
            this._failed = false;
            this._ready = true;
            return this;
        }
        catch (error) {
            await this.close();
            throw error;
        }
    }

    // Reads and mutations share one queue. In particular no read can
    // observe a partially written group or overtake a pending invalidation.
    _queue(operation) {
        const result = this._tail.then(() => !this._failed ? operation() : undefined).catch(error => {
            this._failed = true;
            this.generation++;
            this._ids.clear();
            console.warn('[validation-proof-store] disabled after storage failure', error.code || error.name);
        });
        this._tail = result.then(() => {});
        return result;
    }

    has(id) {
        return this._ready && !this._failed && this._ids.has(id);
    }

    async get(id) {
        if (!this.has(id)) {
            return;
        }
        const generation = this.generation;
        return this._queue(async () => {
            const [row] = await this._all('SELECT p.* FROM proof p JOIN alias a ON p.key = a.owner WHERE a.id = ?', id);
            if (!row || generation !== this.generation) {
                return;
            }
            const {key, metadata, mac} = row;
            // A damaged index can reference the same large chunk many times.
            // Bound the expanded size before SQLite materializes any buffers.
            const chunks = await this._all(`SELECT c.body FROM part p LEFT JOIN chunk c ON c.digest = p.digest
                WHERE p.owner = ? AND (SELECT sum(length(c.body)) FROM part p JOIN chunk c ON c.digest = p.digest
                                       WHERE p.owner = ?) <= ? ORDER BY p.position`, [key, key, MAX_EVIDENCE_BYTES]);
            const snapshots = chunks.map(chunk => chunk.body);
            if (!Buffer.isBuffer(metadata) || !Buffer.isBuffer(mac) || mac.length !== 32 ||
                !snapshots.length || !snapshots.every(Buffer.isBuffer) ||
                !timingSafeEqual(mac, authenticate(this.#secret, key, metadata, snapshots.map(digest)))) {
                this.generation++;
                await this._remove('owner = ?', key);
                return;
            }
            const ids = (await this._all('SELECT id FROM alias WHERE owner = ?', key)).map(row => row.id);
            if (generation === this.generation) {
                return {key, ids, metadata, snapshots};
            }
        });
    }

    save({ids, dependencies, metadata, snapshots}) {
        if (!this._ready || this._failed || !ids.length || !snapshots.length || this._pending >= MAX_PENDING) {
            return;
        }
        const evidenceBytes = snapshots.reduce((n, buffer) => n + buffer.length, 0);
        if (evidenceBytes > MAX_EVIDENCE_BYTES) {
            return;
        }
        const names = JSON.stringify([...new Set(ids)]);
        const sources = JSON.stringify([...new Set(dependencies)]);
        const bytes = evidenceBytes + metadata.length + Buffer.byteLength(names) + Buffer.byteLength(sources);
        if (this._pendingBytes + bytes > Math.min(this._maxBytes, MAX_PENDING_BYTES)) {
            return;
        }
        this._pending++;
        this._pendingBytes += bytes;
        this._invalidations = null;
        const data = Buffer.from(metadata);
        const parts = snapshots.map(buffer => Buffer.from(buffer));
        this._queue(() => this._write(names, sources, data, parts)).finally(() => {
            this._pending--;
            this._pendingBytes -= bytes;
        });
    }

    async _write(names, sources, metadata, snapshots) {
        const hashes = snapshots.map(digest);
        await this._all('BEGIN IMMEDIATE');
        try {
            const [{key}] = await this._all('INSERT INTO proof DEFAULT VALUES RETURNING key');
            await this._all('UPDATE proof SET metadata = ?, mac = ? WHERE key = ?',
                [metadata, authenticate(this.#secret, key, metadata, hashes), key]);
            for (let i = 0; i < hashes.length; i += 256) {
                const batch = hashes.slice(i, i + 256);
                await this._all('INSERT OR IGNORE INTO chunk VALUES ' + batch.map(() => '(?, ?)').join(','),
                    batch.flatMap((hash, position) => [hash, snapshots[i + position]]));
                await this._all('INSERT INTO part VALUES ' + batch.map(() => '(?, ?, ?)').join(','),
                    batch.flatMap((hash, position) => [key, i + position, hash]));
            }
            await this._all('INSERT INTO dependency SELECT value, ? FROM json_each(?)', [key, sources]);
            await this._all('DELETE FROM alias WHERE id IN (SELECT value FROM json_each(?))', names);
            await this._all('INSERT INTO alias SELECT value, ? FROM json_each(?)', [key, names]);
            const removed = await this._trim(key);
            if (!removed) {
                // This proof alone would exceed the budget including indexes.
                await this._all('ROLLBACK');
                return;
            }
            await this._all('COMMIT');
            for (const {id} of removed) {
                this._ids.delete(id);
            }
            for (const id of JSON.parse(names)) {
                this._ids.add(id);
            }
        }
        catch (error) {
            await this._all('ROLLBACK').catch(() => {});
            throw error;
        }
    }

    // FULL auto-vacuum returns the freelist to the filesystem on commit.
    // Count live pages including all indexes and shared snapshots just once.
    async _trim(protectedKey) {
        const removed = [];
        while (true) {
            const [{pages}] = await this._all('SELECT page_count - freelist_count AS pages FROM pragma_page_count, pragma_freelist_count');
            if (pages <= this._pages) {
                return removed;
            }
            const [oldest] = await this._all('SELECT key FROM proof ORDER BY key LIMIT 1');
            if (!oldest) {
                throw new Error('Validation proof store budget too small');
            }
            if (oldest.key === protectedKey) {
                return;
            }
            const rows = await this._all('DELETE FROM alias WHERE owner = ? RETURNING id', oldest.key);
            if (!rows.length) {
                throw new Error('Orphan validation proof');
            }
            for (const row of rows) {
                removed.push(row);
            }
        }
    }

    async _remove(where, value) {
        for (const {id} of await this._all(`DELETE FROM alias WHERE ${where} RETURNING id`, value)) {
            this._ids.delete(id);
        }
    }

    // Keep batches small and ordered with saves. Even a large import should
    // only invalidate proofs that used the affected records.
    _invalidate(type, value) {
        this.generation++;
        if (!this._ready || this._failed || (!this._ids.size && !this._pending)) {
            return;
        }
        if (!this._invalidations) {
            const batch = this._invalidations = {ids: new Set(), keys: new Set()};
            this._queue(() => {
                if (batch === this._invalidations) {
                    this._invalidations = null;
                }
                return this._remove(`owner IN (
                    SELECT owner FROM dependency WHERE id IN (SELECT value FROM json_each(?))
                    UNION SELECT value FROM json_each(?))`,
                [JSON.stringify([...batch.ids]), JSON.stringify([...batch.keys])]);
            });
        }
        const batch = this._invalidations;
        batch[type].add(value);
        if (batch.ids.size + batch.keys.size >= MAX_INVALIDATIONS) {
            this._invalidations = null;
        }
    }

    invalidate(id) {
        this._invalidate('ids', id);
    }

    delete(key) {
        this._invalidate('keys', key);
    }

    drain() {
        return this._tail;
    }

    async close() {
        this.generation++;
        this._ready = false;
        await this.drain();
        this._ids.clear();
        this.#secret?.fill(0);
        if (this._db) {
            const db = this._db;
            this._db = null;
            await new Promise(resolve => db.close(resolve));
        }
    }
}
