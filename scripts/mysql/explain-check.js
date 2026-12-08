// node scripts/mysql/explain-check.js <repository> [--log sql.log] [--rows <rows.json>]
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
// address getAddressesCount), printed as "whole table: counted by design".
// Each failing statement is printed with its table and the columns of its
// WHERE and JOIN.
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
const AGGREGATE        = /\b(COUNT|SUM|MIN|MAX|AVG)\s*\(/i;
const GROUP_BY         = /\bGROUP\s+BY\b/i;

function readArguments(argv) {
    const result = {
        repository: argv[0],
        log       : 'sql.log',
        rows      : path.join(os.homedir(), 'keel-rig', 'mysql-test', 'explain', 'rows.json')
    };
    for (let i = 1; i < argv.length; i++) {
        if (argv[i] === '--log') {
            result.log = argv[++i];
        }
        else if (argv[i] === '--rows') {
            result.rows = argv[++i];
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

async function check({repository, log, rows: rowsFile}) {
    if (!repository) {
        throw new Error('usage: node scripts/mysql/explain-check.js <repository> [--log sql.log] [--rows rows.json]');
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
                failures.push({
                    statement,
                    table,
                    reason : `reads ${table} whole (access type ${access.access_type}, ${counted} rows)`,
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
    tableAliases
};
