// What the node's code takes for granted about its database, asked of the
// engine the tests run with. On SQLite these pass by SQLite's nature; on the
// enterprise version's engine (MILLIX_DATABASE_ENGINE=mysql) they are the
// places where MySQL would quietly answer something else if
// database/mysql/dialect.js and pool.js did not see to it.
import assert from 'node:assert/strict';
import {describe, test} from 'node:test';
import mysql from 'mysql2';
import config from '../core/config/config';
import {shardDatabaseName} from '../database/engine';
import {compile, DialectError, render} from '../database/mysql/dialect';
import {Pool as MysqlPool} from '../database/mysql/pool';
import {LedgerLock} from '../database/mysql/ledger-lock';
import {isMysql, openTestDatabase} from './database';

const run = (database, sql, parameters = []) => new Promise((resolve, reject) => database.run(sql, parameters, function(error) {
    error ? reject(error) : resolve({
        changes: this.changes,
        lastID : this.lastID
    });
}));
const all = (database, sql, parameters = []) => new Promise((resolve, reject) => database.all(sql, parameters, (error, rows) => error ? reject(error) : resolve(rows)));
const get = (database, sql, parameters = []) => new Promise((resolve, reject) => database.get(sql, parameters, (error, row) => error ? reject(error) : resolve(row)));

const TABLES = `
    CREATE TABLE note (
        name TEXT NOT NULL PRIMARY KEY,
        body TEXT NULL,
        amount INTEGER NOT NULL DEFAULT 0,
        status INTEGER NOT NULL DEFAULT 1,
        create_date INTEGER NOT NULL DEFAULT (CAST(strftime('%s', 'now') AS INTEGER))
    );
    CREATE TABLE entry (
        entry_id INTEGER PRIMARY KEY AUTOINCREMENT,
        name TEXT NOT NULL
    );`;

const MYSQL_TABLES = `
    CREATE TABLE note (
        name VARCHAR(255) NOT NULL PRIMARY KEY,
        body VARCHAR(255) NULL,
        amount BIGINT NOT NULL DEFAULT 0,
        \`status\` INT NOT NULL DEFAULT 1,
        create_date BIGINT NOT NULL DEFAULT (UNIX_TIMESTAMP())
    ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;
    CREATE TABLE entry (
        entry_id BIGINT PRIMARY KEY AUTO_INCREMENT,
        name VARCHAR(255) NOT NULL
    ) ENGINE = InnoDB DEFAULT CHARSET = utf8mb4 COLLATE = utf8mb4_0900_bin;`;

const open = t => openTestDatabase(t, {
    sqlite: TABLES,
    mysql : MYSQL_TABLES
});

describe('the database engine answers as the node expects', () => {
    test('text is told apart by case and by a space at its end', async t => {
        const database = await open(t);
        await run(database, 'INSERT INTO note (name) VALUES (?)', ['Wallet']);
        await run(database, 'INSERT INTO note (name) VALUES (?)', ['wallet']);
        await run(database, 'INSERT INTO note (name) VALUES (?)', ['wallet ']);
        assert.deepEqual((await all(database, 'SELECT name FROM note WHERE name = ?', ['wallet'])).map(row => row.name), ['wallet']);
        assert.deepEqual(await all(database, 'SELECT name FROM note WHERE name = ?', ['WALLET']), []);
        assert.deepEqual((await all(database, 'SELECT name FROM note ORDER BY name')).map(row => row.name), ['Wallet', 'wallet', 'wallet ']);
        assert.equal((await get(database, 'SELECT COUNT(DISTINCT name) AS names FROM note')).names, 3);
    });

    test('LIKE takes a letter in either case, instr does not', async t => {
        const database = await open(t);
        await run(database, 'INSERT INTO note (name, body) VALUES (?, ?)', ['one', 'the 0B0 version']);
        await run(database, 'INSERT INTO note (name, body) VALUES (?, ?)', ['two', 'the 0a0 version']);
        assert.deepEqual((await all(database, 'SELECT name FROM note WHERE body LIKE \'%0b0%\'')).map(row => row.name), ['one']);
        assert.deepEqual((await all(database, 'SELECT name FROM note WHERE body NOT LIKE "%0b0%" ORDER BY name')).map(row => row.name), ['two']);
        assert.deepEqual((await all(database, 'SELECT name FROM note WHERE body like ?', ['%VERSION'])).map(row => row.name).sort(), ['one', 'two']);
        assert.deepEqual(await all(database, 'SELECT name FROM note WHERE instr(body, ?) > 0', ['0b0']), []);
        assert.deepEqual((await all(database, 'SELECT name FROM note WHERE instr(body, ?) > 0', ['0B0'])).map(row => row.name), ['one']);
    });

    test('sums, counts and large amounts come back as exact numbers', async t => {
        const database = await open(t);
        await run(database, 'INSERT INTO note (name, amount) VALUES (?, ?)', ['a', 9007199254740000]);
        await run(database, 'INSERT INTO note (name, amount) VALUES (?, ?)', ['b', 991]);
        const row = await get(database, 'SELECT SUM(amount) AS total, COUNT(*) AS notes, MAX(amount) AS largest, COALESCE(SUM(amount), 0) AS total_or_zero FROM note');
        assert.deepEqual({...row}, {
            total        : 9007199254740991,
            notes        : 2,
            largest      : 9007199254740000,
            total_or_zero: 9007199254740991
        });
        const empty = await get(database, 'SELECT SUM(amount) AS total, COUNT(*) AS notes FROM note WHERE name = ?', ['nobody']);
        assert.equal(empty.total, null);
        assert.equal(empty.notes, 0);
        assert.equal((await get(database, 'SELECT amount FROM note WHERE name = ?', ['a'])).amount, 9007199254740000);
        assert.equal(typeof (await get(database, 'SELECT (amount > 5) AS is_large FROM note WHERE name = ?', ['a'])).is_large, 'number');
    });

    test('a column left out takes its default, the time included', async t => {
        const database = await open(t);
        const before   = Math.floor(Date.now() / 1000);
        await run(database, 'INSERT INTO note (name) VALUES (?)', ['a']);
        const row = await get(database, 'SELECT * FROM note WHERE name = ?', ['a']);
        assert.equal(row.body, null);
        assert.equal(row.amount, 0);
        assert.equal(row.status, 1);
        assert.ok(row.create_date >= before - 2 && row.create_date <= before + 60, `create_date ${row.create_date}`);
        const now = (await get(database, 'SELECT CAST(strftime(\'%s\', \'now\') AS INTEGER) AS now')).now;
        assert.ok(Number.isInteger(now) && now >= before - 2 && now <= before + 60, `now ${now}`);
    });

    test('a row is numbered in the order it was written', async t => {
        const database = await open(t);
        const first    = await run(database, 'INSERT INTO entry (name) VALUES (?)', ['a']);
        const second   = await run(database, 'INSERT INTO entry (name) VALUES (?)', ['b']);
        assert.equal(first.lastID, 1);
        assert.equal(second.lastID, 2);
        await run(database, 'DELETE FROM entry WHERE entry_id = ?', [2]);
        assert.equal((await run(database, 'INSERT INTO entry (name) VALUES (?)', ['c'])).lastID, 3);
    });

    test('an update counts the rows it met, changed or not', async t => {
        const database = await open(t);
        await run(database, 'INSERT INTO note (name, status) VALUES (?, ?)', ['a', 1]);
        assert.equal((await run(database, 'UPDATE note SET status = ? WHERE name = ?', [1, 'a'])).changes, 1);
        assert.equal((await run(database, 'UPDATE note SET status = ? WHERE name = ?', [2, 'a'])).changes, 1);
        assert.equal((await run(database, 'UPDATE note SET status = ? WHERE name = ?', [2, 'nobody'])).changes, 0);
    });

    test('a key taken is refused in SQLite\'s words, or passed over when asked', async t => {
        const database = await open(t);
        await run(database, 'INSERT INTO note (name, amount) VALUES (?, ?)', ['a', 1]);
        await assert.rejects(run(database, 'INSERT INTO note (name, amount) VALUES (?, ?)', ['a', 2]), error => {
            assert.equal(error.code, 'SQLITE_CONSTRAINT');
            assert.match(error.message, /SQLITE_CONSTRAINT: UNIQUE constraint failed/);
            return true;
        });
        await run(database, 'INSERT OR IGNORE INTO note (name, amount) VALUES (?, ?)', ['a', 3]);
        assert.equal((await get(database, 'SELECT amount FROM note WHERE name = ?', ['a'])).amount, 1);
        await run(database, 'INSERT INTO note (name, amount) VALUES (?, ?) ON CONFLICT (name) DO NOTHING', ['a', 4]);
        assert.equal((await get(database, 'SELECT amount FROM note WHERE name = ?', ['a'])).amount, 1);
        await run(database, 'INSERT OR REPLACE INTO note (name, amount) VALUES (?, ?)', ['a', 5]);
        assert.equal((await get(database, 'SELECT amount FROM note WHERE name = ?', ['a'])).amount, 5);
    });

    test('an upsert updates from the row it could not insert, and only where its condition holds', async t => {
        const database = await open(t);
        const upsert   = (name, body, amount) => run(database, `INSERT INTO note (name, body, amount) VALUES (?, ?, ?)
                                                              ON CONFLICT (name) DO UPDATE SET body = excluded.body, amount = note.amount + excluded.amount`, [name, body, amount]);
        await upsert('a', 'first', 1);
        await upsert('a', 'second', 10);
        assert.deepEqual({...await get(database, 'SELECT body, amount FROM note WHERE name = ?', ['a'])}, {
            body  : 'second',
            amount: 11
        });
        const guarded = (name, body, status) => run(database, `INSERT INTO note (name, body, status) VALUES (?, ?, ?)
                                                              ON CONFLICT (name) DO UPDATE SET body = excluded.body, status = excluded.status
                                                              WHERE note.status != 3 AND excluded.status = 3`, [name, body, status]);
        await guarded('a', 'not taken', 2);
        assert.equal((await get(database, 'SELECT body FROM note WHERE name = ?', ['a'])).body, 'second');
        await guarded('a', 'taken', 3);
        assert.deepEqual({...await get(database, 'SELECT body, status FROM note WHERE name = ?', ['a'])}, {
            body  : 'taken',
            status: 3
        });
        await guarded('a', 'not taken again', 3);
        assert.equal((await get(database, 'SELECT body FROM note WHERE name = ?', ['a'])).body, 'taken');
        await guarded('b', 'new', 1);
        assert.equal((await get(database, 'SELECT body FROM note WHERE name = ?', ['b'])).body, 'new');
    });

    test('a table that is not there is named in SQLite\'s words', async t => {
        const database = await open(t);
        await assert.rejects(all(database, 'SELECT * FROM nothing_here'), error => {
            assert.match(error.message, /no such table: nothing_here/);
            return true;
        });
    });

    test('an empty list, a numbered and a named parameter are taken', async t => {
        const database = await open(t);
        await run(database, 'INSERT INTO note (name, body, amount) VALUES (?1, ?1, ?2)', ['same', 7]);
        assert.deepEqual({...await get(database, 'SELECT name, body, amount FROM note')}, {
            name  : 'same',
            body  : 'same',
            amount: 7
        });
        assert.deepEqual(await all(database, 'SELECT name FROM note WHERE name IN ()'), []);
        assert.equal((await all(database, 'SELECT name FROM note WHERE name NOT IN ()')).length, 1);
        assert.equal((await get(database, 'SELECT amount FROM note WHERE name = $name', {$name: 'same'})).amount, 7);
        assert.equal((await get(database, 'SELECT MAX(amount, ?) AS larger, MIN(amount, ?) AS smaller FROM note', [9, 9])).larger, 9);
    });

    test('text with quotes, backslashes and other alphabets is stored as it is', async t => {
        const database = await open(t);
        const body     = 'it\'s "quoted" \\ back\\\\slash % _ ? $1 ;-- ünïcödé 🚀 \n line';
        await run(database, 'INSERT INTO note (name, body) VALUES (?, ?)', ['a', body]);
        assert.equal((await get(database, 'SELECT body FROM note WHERE body = ?', [body])).body, body);
    });
});

describe('the MySQL dialect', () => {
    const escape    = value => mysql.escape(value);
    const translate = (sql, parameters = []) => render(compile(sql, {shardZero: 'millix'}), parameters, escape);

    test('writes SQLite\'s statements in MySQL\'s words', () => {
        assert.equal(translate('SELECT * FROM `transaction` WHERE transaction_id == ? AND +status != 3', ['a']),
            'SELECT * FROM `transaction` WHERE transaction_id = \'a\' AND status != 3');
        assert.equal(translate('SELECT rowid AS cursor FROM transaction_output INDEXED BY idx_some WHERE rowid > ?', [5]),
            'SELECT row_id AS `cursor` FROM transaction_output FORCE INDEX (idx_some) WHERE row_id > 5');
        assert.equal(translate('SELECT * FROM shard_zero.address WHERE key = ?', ['k']),
            'SELECT * FROM `millix`.address WHERE `key` = \'k\'');
        assert.equal(translate('UPDATE `transaction` SET stable_date = CAST(strftime(\'%s\', \'now\') AS INTEGER) WHERE transaction_id = ?', ['a']),
            'UPDATE `transaction` SET stable_date = CAST(UNIX_TIMESTAMP() AS SIGNED) WHERE transaction_id = \'a\'');
        assert.equal(translate('INSERT OR IGNORE INTO note (name, amount) VALUES (?, ?)', ['a', 1]),
            'INSERT INTO note (name, amount) VALUES (\'a\', 1) ON DUPLICATE KEY UPDATE `note`.`name` = `note`.`name`');
        assert.equal(translate('SELECT * FROM `transaction` where is_parent = 0 ORDER BY RANDOM() LIMIT 2'),
            'SELECT * FROM `transaction` where is_parent = 0 ORDER BY RAND() LIMIT 2');
        // the index a hot wallet read names on MySQL (database/mysql/index-hint.js) is sent as it is
        assert.equal(translate('SELECT SUM(amount) FROM transaction_output FORCE INDEX (idx_transaction_output_aki_is_stable_is_spent_status) WHERE address_key_identifier = ?', ['k']),
            'SELECT SUM(amount) FROM transaction_output FORCE INDEX (idx_transaction_output_aki_is_stable_is_spent_status) WHERE address_key_identifier = \'k\'');
        assert.equal(translate('PRAGMA wal_checkpoint(TRUNCATE)'), '');
    });

    test('writes a parameter in where it stands, whatever it holds', () => {
        assert.equal(translate('SELECT ?2 AS b, ?1 AS a, ?2 AS c', ['x', 'y']), 'SELECT \'y\' AS b, \'x\' AS a, \'y\' AS c');
        assert.equal(translate('SELECT * FROM note WHERE name = ? AND body = \'?\'', ['it\'s; DROP TABLE note; --']),
            'SELECT * FROM note WHERE name = \'it\\\'s; DROP TABLE note; --\' AND body = \'?\'');
    });

    test('refuses a statement whose meaning would change', () => {
        // SQLite reads every column of a SET list from the row as it was;
        // MySQL from the row as the assignments before it left it
        assert.throws(() => compile('UPDATE note SET amount = amount + 1, status = amount', {shardZero: 'millix'}), DialectError);
        assert.doesNotThrow(() => compile('UPDATE note SET status = amount, amount = amount + 1', {shardZero: 'millix'}));
    });

    test('a shard\'s database name is safe on any server and tells shards apart by case', () => {
        const lower = shardDatabaseName('abc'), upper = shardDatabaseName('ABC');
        assert.notEqual(lower, upper);
        for (const name of [lower, upper, shardDatabaseName('AyAC3kjLtjM4vktAJ5Xq6mbXKjzEqXoSsmGhhgjnkXUvjtF2M'), shardDatabaseName('`; DROP DATABASE x; --')]) {
            assert.match(name, /^[a-z0-9_]{1,64}$/);
        }
    });

    test('a server that cannot be reached is reported without the password', async () => {
        const password = 'a-password-nobody-may-see';
        const pool     = new MysqlPool({
            ...config.DATABASE_CONNECTION,
            HOST       : '127.0.0.1',
            PORT       : 1,
            SOCKET_PATH: undefined,
            USER       : 'millix',
            PASSWORD   : password
        }, 'millix_unreachable', 'unused.sql');
        await assert.rejects(pool.initialize(), error => {
            assert.ok(!JSON.stringify([error.message, error.stack, {...error}]).includes(password));
            return true;
        });
    });
});

describe('the ledger lock', () => {
    const order = async holders => {
        const lock = new LedgerLock(), log = [];
        await Promise.all(holders.map(([name, keys, time]) => lock.acquire(keys).then(release => {
            log.push('+' + name);
            return new Promise(resolve => setTimeout(resolve, time)).then(() => {
                log.push('-' + name);
                release();
            });
        })));
        assert.equal(lock.held.size, 0);
        assert.equal(lock.waitingCount, 0);
        return log.join(' ');
    };

    test('lets stores that have nothing to do with each other run together', async () => {
        assert.equal(await order([
            ['a', {exclusive: ['a'], shared: ['ledger', 'p']}, 20],
            ['b', {exclusive: ['b'], shared: ['ledger', 'p']}, 5]
        ]), '+a +b -b -a');
    });

    test('keeps a transaction behind the one it spends from or has as a parent', async () => {
        assert.equal(await order([
            ['parent', {exclusive: ['parent'], shared: ['ledger']}, 20],
            ['child', {exclusive: ['child'], shared: ['ledger', 'parent']}, 5],
            ['other', {exclusive: ['other'], shared: ['ledger']}, 5]
        ]), '+parent +other -other -parent +child -child');
    });

    test('gives the whole ledger to one writer in its turn', async () => {
        assert.equal(await order([
            ['a', {exclusive: ['a'], shared: ['ledger']}, 10],
            ['whole', {exclusive: ['ledger']}, 10],
            ['b', {exclusive: ['b'], shared: ['ledger']}, 5]
        ]), '+a -a +whole -whole +b -b');
    });
});

describe('the MySQL pool', {skip: !isMysql && 'the tests run on SQLite'}, () => {
    test('a reader that asks for the database at rest waits for the writes on their way and holds new ones back', async t => {
        const database = await open(t);
        const log      = [];
        const slow     = new Promise((resolve, reject) => database.all('SELECT SLEEP(0.3) AS slept', [], error => error ? reject(error) : resolve()));
        const write1   = database.runTransaction([
            {
                sql       : 'INSERT INTO entry (name) VALUES (?)',
                parameters: ['first']
            },
            {
                sql       : 'UPDATE entry SET name = ? WHERE name = ? AND SLEEP(0.2) = 0',
                parameters: ['first written', 'first']
            }
        ]).then(() => log.push('write 1'));
        const rest     = database.atRest(() => all(database, 'SELECT name FROM entry ORDER BY entry_id').then(rows => {
            log.push('rest');
            return rows.map(row => row.name);
        }));
        const write2   = run(database, 'INSERT INTO entry (name) VALUES (?)', ['second']).then(() => log.push('write 2'));
        assert.deepEqual(await rest, ['first written']);
        await Promise.all([slow, write1, write2]);
        assert.deepEqual(log, ['write 1', 'rest', 'write 2']);
    });

    test('an insert that passes over a taken key still refuses a row that breaks the table\'s rules', async t => {
        // SQLite's INSERT OR IGNORE drops such a row without a word. MySQL's
        // INSERT IGNORE would store it cut short or emptied, so the dialect
        // does not use it: the row is refused and the caller is told.
        const database = await open(t);
        await assert.rejects(run(database, 'INSERT OR IGNORE INTO note (name, amount) VALUES (?, ?)', [null, 6]));
        await assert.rejects(run(database, 'INSERT OR IGNORE INTO note (name, body) VALUES (?, ?)', ['long', 'x'.repeat(300)]));
        assert.deepEqual(await all(database, 'SELECT name FROM note'), []);
    });

    test('reads marked as able to lag go to the replica when one is named', async t => {
        const database = await open(t);
        assert.equal(database.reader, null);
        await run(database, 'INSERT INTO note (name) VALUES (?)', ['a']);
        // the test server stands in for its own replica: what is checked is that the reads go where READ_HOST says
        const replicated = new MysqlPool({
            ...config.DATABASE_CONNECTION,
            PASSWORD : config.DATABASE_CONNECTION.PASSWORD,
            READ_HOST: config.DATABASE_CONNECTION.HOST,
            READ_PORT: config.DATABASE_CONNECTION.PORT
        }, database.databaseName, 'never-read.sql', {versionTable: 'note'}); // the database is made: note holds a row, so no script is read
        await replicated.initialize();
        t.after(() => new Promise(resolve => replicated.close(resolve)));
        assert.notEqual(replicated.readPool, replicated.pool);
        const rows = await new Promise((resolve, reject) => replicated.reader.all('SELECT name FROM note WHERE name = ?', ['a'], (error, result) => error ? reject(error) : resolve(result)));
        assert.deepEqual(rows.map(row => row.name), ['a']);
        const row = await new Promise((resolve, reject) => replicated.reader.get('SELECT COUNT(*) AS notes FROM note', (error, result) => error ? reject(error) : resolve(result)));
        assert.equal(row.notes, 1);
    });

    test('a transaction is all of its statements or none', async t => {
        const database = await open(t);
        await run(database, 'INSERT INTO note (name) VALUES (?)', ['taken']);
        await assert.rejects(database.runTransaction([
            {
                sql       : 'INSERT INTO note (name) VALUES (?)',
                parameters: ['new']
            },
            {
                sql       : 'INSERT INTO note (name) VALUES (?)',
                parameters: ['taken']
            }
        ]));
        assert.deepEqual((await all(database, 'SELECT name FROM note')).map(row => row.name), ['taken']);
        assert.deepEqual(await database.runTransaction([
            {
                sql       : 'INSERT INTO note (name) VALUES (?)',
                parameters: ['new']
            },
            {
                sql       : 'UPDATE note SET status = 2',
                parameters: []
            }
        ]), [1, 2]);
    });
});
