// node scripts/mysql/explain-check.js <repository> [--log sql.log] [--rows <rows.json>] [--indexes <dir>]
//
// Fails when a statement a repository's test sent reads a big table without
// an index. It reads the statements MILLIX_SQL_LOG gathered while that
// repository's test ran (test/engines/equal.js logs only the repository's own
// statements on MySQL), and runs EXPLAIN FORMAT=JSON on each SELECT, UPDATE
// and DELETE, with its logged values, against the explain ledger: the
// millix_explain* databases on the test server, a ledger the size of a busy
// node (200,000 transactions, 2,000 wallets). A table read whole (access
// type ALL or index) fails when rows.json gives it more than 1,000 rows;
// the small tables (config, api, schema_information, the *_type tables) pass
// as they are, and so does a whole-table aggregate read (COUNT, SUM, MIN, MAX
// or AVG with no WHERE, ON or GROUP BY condition on that table, such as
// address getAddressesCount), printed as "whole table: counted by design",
// and so does a SELECT with a LIMIT whose table read (access type index or
// ALL) examines, by EXPLAIN ANALYZE with its logged values, no more rows than
// the LIMIT (such as a newest-first page read by a reverse index scan),
// printed as "read under LIMIT".
// Each failing statement is printed with its table and the columns of its
// WHERE and JOIN.
//
// Before it explains, it loads the running branch's scripts/mysql/indexes/*.sql
// into the explain databases it reads, placed as database/database.js places
// them (the shard files in the shards and in the main database, which holds
// shard zero; job.sql in the job engine; every other file in the main
// database). Only CREATE INDEX and ALTER TABLE ... ADD INDEX/KEY statements
// run; an index whose name is already there (another lane's, or this lane's
// from an earlier run) is left as it is and never dropped; when its columns
// differ from this branch's, that is printed.
//
// Statements inside a stored procedure are not in the log (only its CALL is):
// a procedure's statements are checked by sending them on their own.
//
// The server is the one MILLIX_DATABASE_* names (~/keel/rig/node-mysql.sh sets
// them). Plain node: no babel.
'use strict';
const fs    = require('fs');
const os    = require('os');
const path  = require('path');
const mysql = require('mysql2/promise');

const EXPLAIN_DATABASE = 'millix_explain';
const BIG_TABLE_ROWS   = 1000;
const SMALL_TABLES     = table => ['config', 'api', 'schema_information'].includes(table) || /_type$/.test(table);
const READ_STATEMENT   = /^\s*(\(\s*)*(SELECT|UPDATE|DELETE|WITH)\b/i;
const INDEX_DIR        = path.join(__dirname, 'indexes');
// as database/database.js MYSQL_SHARD_SCRIPTS and MYSQL_JOB_ENGINE_SCRIPTS place them
const SHARD_INDEXES    = ['transaction-write.sql', 'transaction-read.sql', 'wallet-reads.sql', 'cloud-sync.sql'];
const JOB_INDEXES      = ['job.sql'];
const INDEX_STATEMENT  = /^\s*(CREATE\s+(UNIQUE\s+)?INDEX\b|ALTER\s+TABLE\s+\S+\s+ADD\s+(UNIQUE\s+)?(INDEX|KEY)\b)/i;
const ER_DUP_KEYNAME   = 1061;
const SELECT_STATEMENT = /^\s*(\(\s*)*(SELECT|WITH)\b/i;
const LIMIT            = /\bLIMIT\b/i;
const AGGREGATE        = /\b(COUNT|SUM|MIN|MAX|AVG)\s*\(/i;
const GROUP_BY         = /\bGROUP\s+BY\b/i;

function readArguments(argv) {
    const result = {
        repository: argv[0],
        log       : 'sql.log',
        rows      : path.join(os.homedir(), 'keel-rig', 'mysql-test', 'explain', 'rows.json'),
        indexes   : INDEX_DIR
    };
    for (let i = 1; i < argv.length; i++) {
        if (argv[i] === '--log') {
            result.log = argv[++i];
        }
        else if (argv[i] === '--rows') {
            result.rows = argv[++i];
        }
        else if (argv[i] === '--indexes') {
            result.indexes = argv[++i];
        }
    }
    return result;
}

function connectionOptions() {
    const env     = process.env;
    const options = {
        user    : env.MILLIX_DATABASE_USER || 'millix',
        password: env.MILLIX_DATABASE_PASSWORD || (env.MILLIX_DATABASE_PASSWORD_FILE ? fs.readFileSync(env.MILLIX_DATABASE_PASSWORD_FILE, 'utf8').replace(/\r?\n$/, '') : '')
    };
    if (env.MILLIX_DATABASE_SOCKET) {
        options.socketPath = env.MILLIX_DATABASE_SOCKET;
    }
    else {
        options.host = env.MILLIX_DATABASE_HOST || '127.0.0.1';
        options.port = parseInt(env.MILLIX_DATABASE_PORT) || 3306;
        options.ssl  = {rejectUnauthorized: false};
    }
    return options;
}

/**
 * the explain database standing for the test's database: a shard's by its
 * suffix, the job engine's, else the main one. answers the test database's
 * base name too, so names of it in the statement (shard zero) are replaced.
 */
function explainDatabase(database) {
    const shard = /^(.*)(_shard_[0-9a-f]{24})$/.exec(database);
    if (shard) {
        return {base: shard[1], explain: EXPLAIN_DATABASE + shard[2]};
    }
    const job = /^(.*)_job_engine$/.exec(database);
    if (job) {
        return {base: job[1], explain: EXPLAIN_DATABASE + '_job_engine'};
    }
    return {base: database, explain: EXPLAIN_DATABASE};
}

// the branch's index files an explain database takes
function indexFiles(database, dir = INDEX_DIR) {
    if (!fs.existsSync(dir)) {
        return [];
    }
    const all = fs.readdirSync(dir).filter(file => file.endsWith('.sql')).sort();
    if (/_shard_[0-9a-f]{24}$/.test(database)) {
        return all.filter(file => SHARD_INDEXES.includes(file));
    }
    if (/_job_engine$/.test(database)) {
        return all.filter(file => JOB_INDEXES.includes(file));
    }
    return all.filter(file => !JOB_INDEXES.includes(file));
}

// the index statements of a file: comments dropped, nothing but CREATE INDEX and ADD INDEX/KEY
function indexStatements(text) {
    return text.split('\n').map(line => line.replace(/--.*$/, '')).join('\n')
               .split(';').map(statement => statement.trim())
               .filter(statement => INDEX_STATEMENT.test(statement));
}

// name, table and columns of an index statement
function indexOf(statement) {
    const create = /CREATE\s+(?:UNIQUE\s+)?INDEX\s+`?(\w+)`?\s+ON\s+`?(\w+)`?\s*\(([\s\S]*)\)/i.exec(statement);
    const add    = /ALTER\s+TABLE\s+`?(\w+)`?\s+ADD\s+(?:UNIQUE\s+)?(?:INDEX|KEY)\s+`?(\w+)`?\s*\(([\s\S]*)\)/i.exec(statement);
    const [name, table, columns] = create ? [create[1], create[2], create[3]] : add ? [add[2], add[1], add[3]] : [];
    return name && {name, table, columns: columns.split(',').map(column => column.trim().replace(/`/g, '').split(/[\s(]/)[0])};
}

/**
 * loads the branch's index files into each explain database; an index whose
 * name is there already is left as it is
 */
async function loadIndexes(connection, databases, dir = INDEX_DIR) {
    for (const database of databases) {
        let added = 0;
        for (const file of indexFiles(database, dir)) {
            for (const statement of indexStatements(fs.readFileSync(path.join(dir, file), 'utf8'))) {
                await connection.query(`USE \`${database}\``);
                try {
                    await connection.query(statement);
                    added++;
                }
                catch (err) {
                    if (err.errno !== ER_DUP_KEYNAME) {
                        throw new Error(`${file} in ${database}: ${err.message}`);
                    }
                    const index = indexOf(statement);
                    if (index) {
                        const rows     = await connection.query('SELECT column_name AS `column` FROM information_schema.statistics WHERE table_schema = ? AND table_name = ? AND index_name = ? ORDER BY seq_in_index', [database, index.table, index.name]);
                        const existing = rows[0].map(row => row.column);
                        if (existing.join(',') !== index.columns.join(',')) {
                            console.log(`NOTE index ${index.name} on ${index.table} in ${database} is (${existing.join(', ')}), not this branch's (${index.columns.join(', ')}): left as it is`);
                        }
                    }
                }
            }
        }
        console.log(`indexes: ${database}: ${added} added from ${indexFiles(database, dir).join(', ') || 'no index file'}`);
    }
}

/**
 * for a SELECT with a LIMIT: runs it under EXPLAIN ANALYZE (a SELECT only:
 * EXPLAIN ANALYZE runs the statement) and answers the LIMIT and the rows its
 * scan of this table (by alias) examined, or null when it has no LIMIT or
 * no such scan
 */
async function examinedUnderLimit(connection, statement, alias) {
    if (!SELECT_STATEMENT.test(statement.sql) || !LIMIT.test(statement.sql) || /\bFOR\s+UPDATE\b/i.test(statement.sql)) {
        return null;
    }
    const [[row]] = await connection.query(`EXPLAIN ANALYZE ${statement.sql}`, statement.values);
    const text    = row.EXPLAIN || Object.values(row)[0];
    const limits  = [...text.matchAll(/->\s*Limit(?:\/Offset)?:\s*(\d+)(?:\/(\d+))?\s+row/g)].map(match => Number(match[1]));
    const scan    = new RegExp(`->\\s*(?:Table scan|Covering index scan|Index scan|Full index scan)\\s+on\\s+\`?${alias}\`?\\b[^\\n]*?\\(actual time=[^)]*?rows=([\\d.e+]+)\\s+loops=(\\d+)\\)`, 'g');
    const scans   = [...text.matchAll(scan)].map(match => parseFloat(match[1]) * Number(match[2]));
    if (limits.length === 0 || scans.length === 0) {
        return null;
    }
    return {limit: Math.max(...limits), examined: Math.round(scans.reduce((sum, rows) => sum + rows, 0))};
}

// the tables a statement names, by the name or alias it reads them by
function tableAliases(sql) {
    const aliases = {};
    const pattern = /\b(?:FROM|JOIN|UPDATE|INTO)\s+(?:`?\w+`?\s*\.\s*)?`?(\w+)`?(?:\s+(?:AS\s+)?`?(\w+)`?)?/gi;
    const words   = new Set(['WHERE', 'ON', 'USING', 'SET', 'LEFT', 'RIGHT', 'INNER', 'OUTER', 'CROSS', 'JOIN', 'GROUP', 'ORDER', 'LIMIT', 'UNION', 'HAVING', 'STRAIGHT_JOIN', 'NATURAL', 'FORCE', 'USE', 'IGNORE', 'WINDOW', 'FOR', 'LOCK', 'AS', 'SELECT', 'VALUES']);
    let match;
    while ((match = pattern.exec(sql)) !== null) {
        const table = match[1];
        const alias = match[2] && !words.has(match[2].toUpperCase()) ? match[2] : table;
        aliases[alias] = table;
        aliases[table] = aliases[table] || table;
    }
    return aliases;
}

// every table access of an EXPLAIN FORMAT=JSON plan
function tableAccesses(node, found = []) {
    if (Array.isArray(node)) {
        node.forEach(item => tableAccesses(item, found));
    }
    else if (node && typeof node === 'object') {
        if (typeof node.table_name === 'string' && typeof node.access_type === 'string') {
            found.push(node);
        }
        Object.values(node).forEach(value => tableAccesses(value, found));
    }
    return found;
}

// the columns a condition names for the table read by this alias
function conditionColumns(text, alias) {
    const columns = new Set();
    if (!text) {
        return columns;
    }
    const pattern = /`(\w+)`\.`(\w+)`\.`(\w+)`|`(\w+)`\.`(\w+)`/g;
    let match;
    while ((match = pattern.exec(text)) !== null) {
        const [tableAlias, column] = match[1] ? [match[2], match[3]] : [match[4], match[5]];
        if (tableAlias === alias) {
            columns.add(column);
        }
    }
    return columns;
}

// the columns of the WHERE and JOIN a statement reads this table by
function whereColumns(plan, access, alias, sql, table) {
    const columns = conditionColumns(access.attached_condition, alias);
    for (const other of tableAccesses(plan)) {
        if (other !== access) {
            conditionColumns(other.attached_condition, alias).forEach(column => columns.add(column));
            (other.ref || []).forEach(ref => conditionColumns(`\`${ref.split('.').map(part => part.replace(/`/g, '')).join('`.`')}\``, alias).forEach(column => columns.add(column)));
        }
    }
    if (columns.size === 0) {
        // no condition the server could name: the columns the statement writes after WHERE and ON
        const clauses = sql.split(/\b(?:WHERE|ON)\b/i).slice(1).join(' ');
        for (const match of clauses.matchAll(new RegExp(`\\b${alias}\\.\`?(\\w+)\`?`, 'g'))) {
            columns.add(match[1]);
        }
        if (columns.size === 0 && alias === table) {
            for (const match of clauses.matchAll(/\b(\w+)\s*(?:=|<|>|<=|>=|<>|!=|\bIN\b|\bLIKE\b|\bIS\b|\bBETWEEN\b)/gi)) {
                if (!/^(AND|OR|NOT|NULL|SELECT)$/i.test(match[1])) {
                    columns.add(match[1]);
                }
            }
        }
    }
    return [...columns];
}

async function check({repository, log, rows: rowsFile, indexes = INDEX_DIR}) {
    if (!repository) {
        throw new Error('usage: node scripts/mysql/explain-check.js <repository> [--log sql.log] [--rows rows.json] [--indexes dir]');
    }
    if (!fs.existsSync(log)) {
        throw new Error(`${log} holds no statements: run the test with MILLIX_SQL_LOG=${log}`);
    }
    const rows       = JSON.parse(fs.readFileSync(rowsFile, 'utf8'));
    const seen       = new Set();
    const statements = [];
    for (const line of fs.readFileSync(log, 'utf8').split('\n')) {
        if (!line.trim()) {
            continue;
        }
        const entry = JSON.parse(line);
        if (!entry.database || !READ_STATEMENT.test(entry.sql)) {
            continue;
        }
        const {base, explain} = explainDatabase(entry.database);
        const sql             = entry.sql.split(`\`${base}\``).join(`\`${EXPLAIN_DATABASE}\``);
        const key             = explain + '\n' + sql;
        if (!seen.has(key)) {
            seen.add(key);
            statements.push({database: explain, sql, values: entry.values || []});
        }
    }
    const connection = await mysql.createConnection(connectionOptions());
    const failures   = [];
    const passes     = [];
    try {
        await loadIndexes(connection, [...new Set(statements.map(statement => statement.database))], indexes);
        for (const statement of statements) {
            let plan;
            try {
                await connection.query(`USE \`${statement.database}\``);
                const [[row]] = await connection.query(`EXPLAIN FORMAT=JSON ${statement.sql}`, statement.values);
                plan          = JSON.parse(row.EXPLAIN);
            }
            catch (err) {
                failures.push({statement, reason: `could not be explained: ${err.message}`});
                continue;
            }
            const aliases = tableAliases(statement.sql);
            for (const access of tableAccesses(plan)) {
                if (!['ALL', 'index'].includes(access.access_type) || /^<.*>$/.test(access.table_name)) {
                    continue;
                }
                const table   = aliases[access.table_name] || access.table_name;
                const counted = (rows[statement.database] || {})[table];
                if (SMALL_TABLES(table) || !(counted > BIG_TABLE_ROWS)) {
                    continue;
                }
                const columns = whereColumns(plan, access, access.table_name, statement.sql, table);
                // a whole-table aggregate: every row is read because every row is counted
                if (columns.length === 0 && /^\s*(\(\s*)*SELECT\b/i.test(statement.sql) && AGGREGATE.test(statement.sql) && !GROUP_BY.test(statement.sql)) {
                    passes.push({statement, table, reason: `${table} whole table: counted by design (${counted} rows)`});
                    continue;
                }
                // a page under a LIMIT: passes when its scan stops within the LIMIT
                let underLimit = null;
                try {
                    underLimit = await examinedUnderLimit(connection, statement, access.table_name);
                }
                catch (err) {
                    underLimit = null;
                }
                if (underLimit && underLimit.examined <= underLimit.limit) {
                    passes.push({statement, table, reason: `${table} read under LIMIT ${underLimit.limit}: ${underLimit.examined} of ${counted} rows examined (access type ${access.access_type})`});
                    continue;
                }
                failures.push({
                    statement,
                    table,
                    reason : `reads ${table} whole (access type ${access.access_type}, ${counted} rows${underLimit ? `, ${underLimit.examined} examined under LIMIT ${underLimit.limit}` : ''})`,
                    columns
                });
            }
        }
    }
    finally {
        await connection.end();
    }
    for (const pass of passes) {
        console.log(`PASS ${repository}: ${pass.reason}`);
        console.log(`     ${pass.statement.sql.replace(/\s+/g, ' ').substring(0, 400)}`);
    }
    for (const failure of failures) {
        console.log(`FAIL ${repository}: ${failure.reason}`);
        if (failure.columns) {
            console.log(`     ${failure.table} by: ${failure.columns.length ? failure.columns.join(', ') : '(no condition: every row)'}`);
        }
        console.log(`     ${failure.statement.sql.replace(/\s+/g, ' ').substring(0, 400)}`);
    }
    console.log(`explain-check ${repository}: ${statements.length} statements, ${failures.length} failing`);
    return failures.length === 0;
}

if (require.main === module) {
    check(readArguments(process.argv.slice(2)))
        .then(passed => process.exit(passed ? 0 : 1))
        .catch(err => {
            console.error(`explain-check: ${err.message}`);
            process.exit(2);
        });
}

module.exports = {
    check,
    explainDatabase,
    indexFiles,
    indexStatements,
    tableAliases
};
