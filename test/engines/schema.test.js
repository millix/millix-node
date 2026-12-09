// The MySQL schema files (scripts/mysql/schema/) hold the same tables,
// columns, nullability, defaults, primary keys and unique keys as SQLite
// after all of develop's migrations. SQLite is made by the node's own code
// (database/pool/pool.js, its init scripts and the Schema repository's
// migrations) in a temporary folder of the test, never a node's; MySQL from
// the three schema files in fresh databases on the test server (run on the
// Starlink mini through ~/keel/rig/node-mysql.sh, which sets MILLIX_DATABASE_*).
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, before, after} = require('node:test');
const assert                = require('node:assert');
const fs                    = require('fs');
const os                    = require('os');
const path                  = require('path');
const config                = require('../../core/config/config').default;
const {Pool: SqlitePool}    = require('../../database/pool/pool');
const {Pool: MysqlPool}     = require('../../database/mysql/pool');
const Schema                = require('../../database/repositories/schema').default;

const ROOT       = path.join(__dirname, '..', '..');
const SCHEMA_DIR = path.join(ROOT, 'scripts', 'mysql', 'schema');
const PREFIX     = 'millix_schema_test_';
const connection = {
    HOST         : process.env.MILLIX_DATABASE_HOST || '127.0.0.1',
    PORT         : parseInt(process.env.MILLIX_DATABASE_PORT) || 3306,
    SOCKET_PATH  : process.env.MILLIX_DATABASE_SOCKET,
    USER         : process.env.MILLIX_DATABASE_USER || 'millix',
    PASSWORD_FILE: process.env.MILLIX_DATABASE_PASSWORD_FILE
};

// the type of a column, by the family both engines share: TEXT to
// VARCHAR/CHAR/TEXT, INTEGER to INT/BIGINT/TINYINT, REAL to DOUBLE
const TYPE_MAP = {
    sqlite: type => {
        const t = type.toUpperCase();
        if (t.includes('INT')) {
            return 'integer';
        }
        if (t.includes('CHAR') || t.includes('TEXT') || t.includes('CLOB')) {
            return 'text';
        }
        if (t.includes('REAL') || t.includes('FLOA') || t.includes('DOUB')) {
            return 'real';
        }
        if (t.includes('BLOB') || t === '') {
            return 'blob';
        }
        return 'numeric:' + t;
    },
    mysql : type => {
        const t = type.toLowerCase();
        if (['tinyint', 'smallint', 'mediumint', 'int', 'bigint'].includes(t)) {
            return 'integer';
        }
        if (['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext'].includes(t)) {
            return 'text';
        }
        if (['double', 'float', 'decimal'].includes(t)) {
            return 'real';
        }
        if (['blob', 'mediumblob', 'longblob', 'binary', 'varbinary'].includes(t)) {
            return 'blob';
        }
        return 'other:' + t;
    }
};

// a default, the same way on both engines: the time of the insert as 'now',
// literals without their quotes or brackets
function normalizeDefault(value) {
    if (value === null || value === undefined) {
        return null;
    }
    let v = String(value).trim();
    if (/strftime\s*\(\s*'%s'\s*,\s*'now'\s*\)|unix_timestamp\s*\(\s*\)/i.test(v)) {
        return 'now';
    }
    while (/^\(.*\)$/s.test(v)) {
        v = v.slice(1, -1).trim();
    }
    v = v.replace(/^'(.*)'$/s, '$1').replace(/^"(.*)"$/s, '$1').replace(/^_utf8mb4\\'(.*)\\'$/s, '$1');
    return v;
}

function promise(fn) {
    return new Promise((resolve, reject) => fn((err, result) => err ? reject(err instanceof Error ? err : new Error(err.message || JSON.stringify(err))) : resolve(result)));
}

/**
 * a fresh SQLite database made by the node's own pool from its init script,
 * then migrated as database.js and shard.js migrate it
 */
async function sqliteDatabase(folder, fileName, initScript, migrationDir) {
    const pool = new SqlitePool(folder, fileName, initScript, 1);
    await pool.initialize();
    if (migrationDir) {
        const schema = new Schema(pool);
        for (; ;) {
            let version;
            try {
                version = parseInt(await schema.getVersion());
            }
            catch (err) {
                if ((err.message || '').indexOf('no such table: schema_information') === -1) {
                    throw err;
                }
                version = 0;
            }
            if (version >= parseInt(config.DATABASE_CONNECTION.SCHEMA_VERSION)) {
                break;
            }
            await schema.migrate(version + 1, migrationDir);
        }
    }
    return pool;
}

async function describeSqlite(pool) {
    const all    = (sql) => promise(cb => pool.all(sql, cb));
    const tables = (await all('SELECT name FROM sqlite_master WHERE type = \'table\' AND name NOT LIKE \'sqlite_%\' ORDER BY name')).map(row => row.name);
    const result = {};
    for (const table of tables) {
        const columns    = await all(`PRAGMA table_info("${table}")`);
        const primaryKey = columns.filter(c => c.pk > 0).sort((a, b) => a.pk - b.pk).map(c => c.name);
        const unique     = [];
        for (const index of await all(`PRAGMA index_list("${table}")`)) {
            if (index.unique && index.origin !== 'pk') {
                unique.push((await all(`PRAGMA index_info("${index.name}")`)).sort((a, b) => a.seqno - b.seqno).map(c => c.name).join(','));
            }
        }
        result[table] = {
            columns   : Object.fromEntries(columns.map(c => [
                c.name, {
                    type    : TYPE_MAP.sqlite(c.type),
                    not_null: !!c.notnull || c.pk > 0,
                    default : normalizeDefault(c.dflt_value)
                }
            ])),
            primaryKey: primaryKey.join(','),
            unique    : unique.sort()
        };
    }
    return result;
}

async function describeMysql(admin, database) {
    const tables  = (await admin.query('SELECT table_name AS name FROM information_schema.tables WHERE table_schema = ? ORDER BY table_name', [database])).map(row => row.name);
    const columns = await admin.query('SELECT table_name AS t, column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt, extra FROM information_schema.columns WHERE table_schema = ? ORDER BY ordinal_position', [database]);
    const keys    = await admin.query('SELECT table_name AS t, index_name AS name, non_unique AS non_unique, column_name AS col FROM information_schema.statistics WHERE table_schema = ? ORDER BY table_name, index_name, seq_in_index', [database]);
    const result  = {};
    for (const table of tables) {
        const byIndex = {};
        keys.filter(k => k.t === table && Number(k.non_unique) === 0).forEach(k => (byIndex[k.name] = byIndex[k.name] || []).push(k.col));
        result[table] = {
            columns   : Object.fromEntries(columns.filter(c => c.t === table).map(c => [
                c.name, {
                    type    : TYPE_MAP.mysql(c.type),
                    not_null: c.nullable === 'NO',
                    default : normalizeDefault(c.dflt)
                }
            ])),
            primaryKey: (byIndex.PRIMARY || []).join(','),
            unique    : Object.keys(byIndex).filter(name => name !== 'PRIMARY').map(name => byIndex[name].join(',')).sort()
        };
    }
    return result;
}

/**
 * every difference between the two descriptions, one line each
 */
function differences(sqlite, mysql) {
    const lines = [];
    for (const table of new Set([...Object.keys(sqlite), ...Object.keys(mysql)])) {
        const s = sqlite[table], m = mysql[table];
        if (!s || !m) {
            lines.push(`table ${table}: only on ${s ? 'sqlite' : 'mysql'}`);
            continue;
        }
        for (const column of new Set([...Object.keys(s.columns), ...Object.keys(m.columns)])) {
            const sc = s.columns[column], mc = m.columns[column];
            if (!sc || !mc) {
                lines.push(`${table}.${column}: only on ${sc ? 'sqlite' : 'mysql'}`);
                continue;
            }
            for (const property of ['type', 'not_null', 'default']) {
                if (sc[property] !== mc[property]) {
                    lines.push(`${table}.${column} ${property}: sqlite ${JSON.stringify(sc[property])}, mysql ${JSON.stringify(mc[property])}`);
                }
            }
        }
        if (s.primaryKey !== m.primaryKey) {
            lines.push(`${table} primary key: sqlite (${s.primaryKey}), mysql (${m.primaryKey})`);
        }
        if (JSON.stringify(s.unique) !== JSON.stringify(m.unique)) {
            lines.push(`${table} unique keys: sqlite ${JSON.stringify(s.unique)}, mysql ${JSON.stringify(m.unique)}`);
        }
    }
    return lines;
}

// a schema file's statements, one at a time (the pool sends one per query)
function statements(text) {
    return text.split('\n').filter(line => !/^\s*--/.test(line)).join('\n')
               .split(/;\s*(?:\n|$)/).map(s => s.trim()).filter(Boolean);
}

async function loadMysql(admin, database, text) {
    await admin.query(`DROP DATABASE IF EXISTS \`${database}\``);
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin`);
    const pool = new MysqlPool(connection, database, undefined, {size: 1});
    try {
        for (const statement of statements(text)) {
            await pool.query(statement);
        }
    }
    finally {
        await pool.close();
    }
}

const SCHEMAS = {
    main        : {sqliteFile: 'millix.sqlite', init: 'SCRIPT_INIT_MILLIX', migrations: 'SCRIPT_MIGRATION_DIR'},
    shard       : {sqliteFile: 'shard.sqlite', init: 'SCRIPT_INIT_MILLIX_SHARD', migrations: 'SCRIPT_MIGRATION_SHARD_DIR'},
    'job-engine': {sqliteFile: 'millix_job_engine.sqlite', init: 'SCRIPT_INIT_MILLIX_JOB_ENGINE'}
};

let admin, folder, folderBefore;
const sqlitePools = [], described = {};

before(async() => {
    folder                            = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-test-'));
    // the migrations that copy the main file (schema-update-4.js) read the folder from the configuration
    folderBefore                      = config.DATABASE_CONNECTION.FOLDER;
    config.DATABASE_CONNECTION.FOLDER = folder + '/';
    admin                             = new MysqlPool(connection, undefined, undefined, {size: 1});
    for (const [name, schema] of Object.entries(SCHEMAS)) {
        const pool = await sqliteDatabase(folder, schema.sqliteFile, config.DATABASE_CONNECTION[schema.init], schema.migrations && config.DATABASE_CONNECTION[schema.migrations]);
        sqlitePools.push(pool);
        const database = PREFIX + name.replace('-', '_');
        await loadMysql(admin, database, fs.readFileSync(path.join(SCHEMA_DIR, `${name}.sql`), 'utf8'));
        described[name] = {
            sqlite: await describeSqlite(pool),
            mysql : await describeMysql(admin, database)
        };
    }
});

after(async() => {
    config.DATABASE_CONNECTION.FOLDER = folderBefore;
    for (const pool of sqlitePools) {
        await promise(cb => pool.close(cb)).catch(() => undefined);
    }
    for (const name of [...Object.keys(SCHEMAS), 'planted']) {
        await admin.query(`DROP DATABASE IF EXISTS \`${PREFIX}${name.replace('-', '_')}\``);
    }
    await admin.close();
    fs.rmSync(folder, {recursive: true, force: true});
});

for (const name of Object.keys(SCHEMAS)) {
    test(`scripts/mysql/schema/${name}.sql has SQLite's tables, columns and keys`, () => {
        const {sqlite, mysql} = described[name];
        assert.ok(Object.keys(sqlite).length > 0, 'sqlite has tables');
        assert.deepStrictEqual(differences(sqlite, mysql), []);
    });
}

test('a column planted in one schema file only is found', async() => {
    const text    = fs.readFileSync(path.join(SCHEMA_DIR, 'shard.sql'), 'utf8')
                      .replace(/(CREATE TABLE IF NOT EXISTS `transaction_input`\s*\(\s*\n)/, '$1    planted_column INT NULL,\n');
    const planted = PREFIX + 'planted';
    await loadMysql(admin, planted, text);
    assert.deepStrictEqual(differences(described.shard.sqlite, await describeMysql(admin, planted)), ['transaction_input.planted_column: only on mysql']);
});

// ---- the schema repository's MySQL statements (database/repositories/mysql/schema.js)
// give the same answer as its SQLite ones, on the fixture ----

const {equal}       = require('./equal');
const {Database}    = require('../../database/database');
const getRepository = Database.prototype.getRepository;

// the node keeps a schema repository on the main database once it has
// migrated it (Database._migrateTables, SQLite's start only): here each
// copy's is made on its main database when the start left none
before(() => {
    Database.prototype.getRepository = function(name, shardID) {
        const found = getRepository.call(this, name, shardID);
        if (found || name !== 'schema' || !this.databaseMillix) {
            return found;
        }
        return new (Database.repositoryClass('Schema'))(this.databaseMillix);
    };
});

after(() => {
    Database.prototype.getRepository = getRepository;
});

test('getVersion answers the schema\'s version', async(t) => {
    const version = await equal('schema', 'getVersion');
    t.diagnostic(`version ${version}`);
    assert.ok(version);
});

test('get answers a schema_information row by the columns given', async() => {
    assert.strictEqual((await equal('schema', 'get', {key: 'version'})).key, 'version');
    assert.strictEqual(await equal('schema', 'get', {key: 'no-such-key'}), undefined);
    await equal('schema', 'get', {key: 'version', status: 1});
});
