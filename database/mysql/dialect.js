// The node's repositories write their statements for SQLite. On the
// enterprise (MySQL) version this file turns each statement into MySQL as it
// is sent, so one set of repositories serves both engines. It handles only
// what the node's own statements use, and it refuses, with a DialectError,
// anything it cannot turn exactly: a statement that needs MySQL's own form is
// given one in its repository or in a stored procedure (scripts/mysql).
//
// What it turns:
//   'transaction' or "transaction" used as a table name  -> `transaction`
//   shard_zero.<table>                                   -> `<main database>`.<table>
//   rowid                                                -> row_id (the cursor column of the MySQL schema)
//   key (the column of schema_information)               -> `key`
//   ?1 ?2 ... $name parameters                           -> written in by number or by name
//   INSERT OR IGNORE, ON CONFLICT (...) DO NOTHING       -> INSERT ... ON DUPLICATE KEY UPDATE c = c (only a taken key is let pass)
//   INSERT OR REPLACE                                    -> REPLACE
//   ON CONFLICT (...) DO UPDATE SET ...                  -> AS excluded (new_...) ON DUPLICATE KEY UPDATE ...
//   ON CONFLICT (...) DO UPDATE SET ... WHERE ...        -> the INSERT, and when its key is taken an UPDATE with that WHERE
//   IN ()                                                -> IN (a list of no rows)
//   FROM (SELECT ...) without a name                     -> FROM (SELECT ...) AS derived_n
//   (VALUES (a, b), (c, d)) as a table                   -> (VALUES ROW(a, b), ROW(c, d))
//   strftime('%s','now'[, '-1 day'])                     -> UNIX_TIMESTAMP() [- seconds]
//   CAST(x AS INTEGER|TEXT|REAL)                         -> CAST(x AS SIGNED|CHAR|DOUBLE)
//   INDEXED BY idx / NOT INDEXED                         -> FORCE INDEX (idx) / nothing
//   +column (SQLite's "do not use an index" mark)        -> column
//   MAX(a, b) / MIN(a, b) with two or more arguments     -> GREATEST / LEAST
//   json_each(?)                                         -> JSON_TABLE(...)
//   length(x)                                            -> CHAR_LENGTH(x)
//   random()                                             -> RAND()
//   ==                                                   -> =
//   CAST (x AS ...), COUNT (*)                           -> CAST(x AS ...), COUNT(*)
//   a backslash inside a string literal                  -> a doubled backslash (SQLite has no escapes)
//   PRAGMA, VACUUM, ATTACH, DETACH                       -> nothing (the statement is dropped)
// Parameters are written into the statement here, escaped by mysql2, never
// by a search for "?" in the text: a "?" inside a string literal stays text.

export class DialectError extends Error {
    constructor(message, sql) {
        super(`[mysql-dialect] ${message}: ${String(sql).replace(/\s+/g, ' ').trim().slice(0, 200)}`);
        this.name = 'DialectError';
        this.code = 'MYSQL_DIALECT';
    }
}

const WORD  = /[A-Za-z_][A-Za-z0-9_$]*/y;
const NUM   = /\d+(\.\d+)?([eE][-+]?\d+)?/y;
const SPACE = /\s+/y;

/**
 * splits a statement into tokens: {t, v}
 *   t: 's' string literal (v without quotes, q the quote), 'i' backtick or
 *      bracket identifier, 'w' word, 'n' number, 'p' parameter (n: 1-based
 *      number or 0), 'c' comment, ' ' white space, 'x' anything else
 */
export function tokenize(sql) {
    const tokens = [];
    let i        = 0;
    const n      = sql.length;
    while (i < n) {
        const ch = sql[i];
        if (ch === '\'' || ch === '"') {
            let j = i + 1, v = '';
            for (; j < n; j++) {
                if (sql[j] === ch) {
                    if (sql[j + 1] === ch) {
                        v += ch;
                        j++;
                        continue;
                    }
                    break;
                }
                v += sql[j];
            }
            if (j >= n) {
                throw new DialectError('a string literal has no end', sql);
            }
            tokens.push({t: 's', v, q: ch});
            i = j + 1;
        }
        else if (ch === '`') {
            const j = sql.indexOf('`', i + 1);
            if (j < 0) {
                throw new DialectError('an identifier has no end', sql);
            }
            tokens.push({t: 'i', v: sql.slice(i + 1, j)});
            i = j + 1;
        }
        else if (ch === '-' && sql[i + 1] === '-') {
            let j = sql.indexOf('\n', i);
            j     = j < 0 ? n : j;
            tokens.push({t: 'c', v: sql.slice(i, j)});
            i = j;
        }
        else if (ch === '/' && sql[i + 1] === '*') {
            let j = sql.indexOf('*/', i + 2);
            j     = j < 0 ? n : j + 2;
            tokens.push({t: 'c', v: sql.slice(i, j)});
            i = j;
        }
        else if (ch === '$' && /[A-Za-z_]/.test(sql[i + 1] || '')) {
            // a named parameter: $name, bound from an object by that name
            let j = i + 1;
            while (j < n && /[A-Za-z0-9_]/.test(sql[j])) {
                j++;
            }
            tokens.push({t: 'p', n: 0, name: sql.slice(i, j)});
            i = j;
        }
        else if (ch === '?') {
            let j = i + 1;
            while (j < n && sql[j] >= '0' && sql[j] <= '9') {
                j++;
            }
            tokens.push({t: 'p', n: j > i + 1 ? parseInt(sql.slice(i + 1, j)) : 0});
            i = j;
        }
        else {
            SPACE.lastIndex = WORD.lastIndex = NUM.lastIndex = i;
            let m;
            if ((m = SPACE.exec(sql))) {
                tokens.push({t: ' ', v: m[0]});
            }
            else if ((m = WORD.exec(sql))) {
                tokens.push({t: 'w', v: m[0], u: m[0].toUpperCase()});
            }
            else if ((m = NUM.exec(sql))) {
                tokens.push({t: 'n', v: m[0]});
            }
            else {
                const two = sql.slice(i, i + 2);
                m         = [['==', '!=', '<>', '<=', '>=', '||'].includes(two) ? two : ch];
                tokens.push({t: 'x', v: m[0]});
            }
            i += m[0].length;
        }
    }
    return tokens;
}

const significant = token => token.t !== ' ' && token.t !== 'c';
const isWord      = (token, ...words) => !!token && token.t === 'w' && words.includes(token.u);
const isX         = (token, ...values) => !!token && token.t === 'x' && values.includes(token.v);
const word        = v => ({t: 'w', v, u: v.toUpperCase()});
const raw         = v => ({t: 'r', v});
const space       = () => ({t: ' ', v: ' '});

// index of the next / previous significant token, or -1
function next(tokens, i) {
    for (let j = i + 1; j < tokens.length; j++) {
        if (significant(tokens[j])) {
            return j;
        }
    }
    return -1;
}

function prev(tokens, i) {
    for (let j = i - 1; j >= 0; j--) {
        if (significant(tokens[j])) {
            return j;
        }
    }
    return -1;
}

// index of the ")" that closes the "(" at index open
function closing(tokens, open, sql) {
    let depth = 0;
    for (let j = open; j < tokens.length; j++) {
        if (isX(tokens[j], '(')) {
            depth++;
        }
        else if (isX(tokens[j], ')') && --depth === 0) {
            return j;
        }
    }
    throw new DialectError('a parenthesis has no end', sql);
}

// true when the tokens between open and close hold a comma at their own level
function hasTopComma(tokens, open, close) {
    let depth = 0;
    for (let j = open + 1; j < close; j++) {
        if (isX(tokens[j], '(')) {
            depth++;
        }
        else if (isX(tokens[j], ')')) {
            depth--;
        }
        else if (depth === 0 && isX(tokens[j], ',')) {
            return true;
        }
    }
    return false;
}

const STRFTIME_MODIFIER = /^([-+])(\d+) (second|minute|hour|day)s?$/;
const SECONDS           = {second: 1, minute: 60, hour: 3600, day: 86400};
const TABLE_BEFORE      = ['FROM', 'JOIN', 'UPDATE', 'INTO', 'TABLE'];
const PLUS_BEFORE_WORD  = ['AND', 'OR', 'WHERE', 'ON', 'NOT', 'BY', 'SELECT', 'WHEN', 'THEN', 'ELSE', 'HAVING', 'SET'];
const CAST_TYPE         = {INTEGER: 'SIGNED', INT: 'SIGNED', BIGINT: 'SIGNED', TEXT: 'CHAR', REAL: 'DOUBLE'};
const DROPPED           = ['PRAGMA', 'VACUUM', 'ATTACH', 'DETACH'];
const RESERVED_NAME     = ['key', 'cursor'];
const NO_SPACE_BEFORE_PARENTHESIS = ['CAST', 'COUNT', 'SUM', 'MAX', 'MIN', 'AVG', 'GROUP_CONCAT', 'SUBSTR', 'SUBSTRING', 'TRIM', 'NOW', 'EXTRACT', 'POSITION', 'MID'];

function splitStatements(tokens) {
    const statements = [[]];
    let depth        = 0;
    for (const token of tokens) {
        if (isX(token, '(')) {
            depth++;
        }
        else if (isX(token, ')')) {
            depth--;
        }
        if (depth === 0 && isX(token, ';')) {
            statements.push([]);
        }
        else {
            statements[statements.length - 1].push(token);
        }
    }
    return statements.filter(statement => statement.some(significant));
}

// the token lists between open and close, split at the commas of their own level
function splitTop(tokens, open, close) {
    const lists = [[]];
    let depth   = 0;
    for (let j = open + 1; j < close; j++) {
        if (isX(tokens[j], '(')) {
            depth++;
        }
        else if (isX(tokens[j], ')')) {
            depth--;
        }
        if (depth === 0 && isX(tokens[j], ',')) {
            lists.push([]);
        }
        else {
            lists[lists.length - 1].push(tokens[j]);
        }
    }
    return lists;
}

const copy = list => list.map(token => ({...token}));
const name = token => token.v.toLowerCase();

// the INSERT at the head of a statement: its table, its columns and, when it
// writes a single VALUES row, the value of each column
function parseInsert(tokens, sql) {
    let i = next(tokens, next(tokens, -1));
    if (isWord(tokens[i], 'OR')) {
        i = next(tokens, next(tokens, i));
    }
    if (!isWord(tokens[i], 'INTO')) {
        return null;
    }
    const iName = next(tokens, i);
    let iTable  = iName, iAfter = next(tokens, iTable);
    if (isX(tokens[iAfter], '.')) {
        iTable = next(tokens, iAfter);
        iAfter = next(tokens, iTable);
    }
    const insert = {iName, iTable, table: tokens[iTable].v, columns: null, values: null, iValueClose: -1};
    if (!isX(tokens[iAfter], '(')) {
        return insert;
    }
    const iColumnClose = closing(tokens, iAfter, sql);
    insert.iColumnOpen = iAfter;
    insert.columns     = splitTop(tokens, iAfter, iColumnClose).map(list => list.filter(significant)[0].v);
    const iValues      = next(tokens, iColumnClose);
    if (isWord(tokens[iValues], 'VALUES')) {
        const open         = next(tokens, iValues);
        insert.iValueClose = closing(tokens, open, sql);
        if (!isX(tokens[next(tokens, insert.iValueClose)], ',')) {
            insert.values = splitTop(tokens, open, insert.iValueClose);
        }
    }
    return insert;
}

// MySQL gives the assignments of one SET their values from left to right,
// each seeing the columns set before it; SQLite gives every one of them the
// row as it was. A SET whose later assignment reads a column an earlier one
// wrote would silently store something else, so it is refused.
function checkAssignmentOrder(assignments, tableNames, sql) {
    const assigned = new Set();
    for (const assignment of assignments) {
        const iEquals = assignment.findIndex(token => isX(token, '='));
        if (iEquals < 0) {
            throw new DialectError('a SET without "="', sql);
        }
        const target = assignment.slice(0, iEquals).filter(significant).pop();
        for (let j = iEquals + 1; j < assignment.length; j++) {
            const token = assignment[j];
            if (isX(token, '(') && isWord(assignment[next(assignment, j)], 'SELECT', 'WITH')) {
                // a subquery reads its own tables
                j = closing(assignment, j, sql);
                continue;
            }
            if ((token.t !== 'w' && token.t !== 'i') || !assigned.has(name(token)) || isX(assignment[next(assignment, j)], '(')) {
                continue;
            }
            const iDot = prev(assignment, j);
            if (isX(assignment[iDot], '.') && !tableNames.includes(name(assignment[prev(assignment, iDot)]))) {
                continue;
            }
            throw new DialectError(`a SET reads the column ${token.v} after writing it, which MySQL and SQLite answer differently: give the statement a MySQL form`, sql);
        }
        assigned.add(name(target));
    }
}

// index of the first of words at the statement's own level from index from on, or -1
function findTop(tokens, from, ...words) {
    let depth = 0;
    for (let j = from; j < tokens.length; j++) {
        if (isX(tokens[j], '(')) {
            depth++;
        }
        else if (isX(tokens[j], ')')) {
            depth--;
        }
        else if (depth === 0 && isWord(tokens[j], ...words)) {
            return j;
        }
    }
    return -1;
}

const SEPARATOR      = () => [raw(', ')];
const joinLists      = (lists, separator) => lists.reduce((all, list, index) => all.concat(index > 0 ? separator() : [], list), []);
const DERIVED_BEFORE = ['WHERE', 'GROUP', 'ORDER', 'LIMIT', 'HAVING', 'UNION', 'EXCEPT', 'INTERSECT', 'JOIN', 'INNER', 'LEFT', 'RIGHT', 'CROSS', 'NATURAL', 'ON', 'USING', 'WINDOW'];

/**
 * one SQLite statement as MySQL tokens. answers null for a statement only
 * SQLite has. the list's onDuplicate, when set, is a second statement to
 * send when the first is refused for a duplicate key.
 */
function translateStatement(tokens, options, sql) {
    const first = tokens[next(tokens, -1)];
    if (isWord(first, ...DROPPED)) {
        return null;
    }
    const isDDL = isWord(first, 'CREATE', 'ALTER', 'DROP');

    // every parameter gets its number here, so that a copy of it made below
    // is still the same parameter. SQLite numbers them per statement: "?" is
    // one more than the largest so far, "?N" is the Nth
    let largest = 0;
    for (const token of tokens) {
        if (token.t === 'p' && !token.name) {
            token.n = token.n > 0 ? token.n : largest + 1;
            largest = Math.max(largest, token.n);
        }
    }

    let onDuplicate = null;
    if (isWord(first, 'INSERT')) {
        const insert  = parseInsert(tokens, sql);
        const iInsert = tokens.indexOf(first);
        let ignore    = false;

        // ON CONFLICT (...) DO NOTHING | DO UPDATE SET ... [WHERE ...]
        const iOn = findTop(tokens, 0, 'ON');
        if (iOn >= 0 && isWord(tokens[next(tokens, iOn)], 'CONFLICT')) {
            if (!insert || !insert.columns) {
                throw new DialectError('ON CONFLICT on an INSERT without its columns has no MySQL form here', sql);
            }
            let j         = next(tokens, next(tokens, iOn));
            let keyColumn = [];
            if (isX(tokens[j], '(')) {
                const close = closing(tokens, j, sql);
                keyColumn   = splitTop(tokens, j, close).map(list => list.filter(significant)[0].v);
                j           = next(tokens, close);
            }
            if (!isWord(tokens[j], 'DO')) {
                throw new DialectError('ON CONFLICT without DO', sql);
            }
            const iAction = next(tokens, j);
            if (isWord(tokens[iAction], 'NOTHING')) {
                tokens.splice(iOn, iAction - iOn + 1);
                ignore = true;
            }
            else {
                const iSet = next(tokens, iAction);
                if (!isWord(tokens[iAction], 'UPDATE') || !isWord(tokens[iSet], 'SET')) {
                    throw new DialectError('ON CONFLICT DO without UPDATE SET', sql);
                }
                const iWhere      = findTop(tokens, iSet + 1, 'WHERE');
                const iEnd        = iWhere < 0 ? tokens.length : iWhere;
                const assignments = splitTop(tokens, iSet, iEnd);
                checkAssignmentOrder(assignments, [insert.table.toLowerCase()], sql);
                // excluded.<column>, the row that was to be inserted
                const excluded = (list, replace) => {
                    const result = [];
                    for (let k = 0; k < list.length; k++) {
                        const iDot = next(list, k), iColumn = iDot < 0 ? -1 : next(list, iDot);
                        if (list[k].t === 'w' && list[k].u === 'EXCLUDED' && isX(list[iDot], '.') && iColumn >= 0) {
                            const index = insert.columns.findIndex(column => column.toLowerCase() === name(list[iColumn]));
                            if (index < 0) {
                                throw new DialectError(`excluded.${list[iColumn].v} is not a column of the INSERT`, sql);
                            }
                            result.push(...replace(index));
                            k = iColumn;
                            continue;
                        }
                        result.push(list[k]);
                    }
                    return result;
                };
                if (iWhere < 0) {
                    // one statement: MySQL calls the row that was to be
                    // inserted by a name and its columns by names of their
                    // own, so that a bare column is the stored row's
                    const tail = excluded(tokens.slice(iSet + 1), index => [word('excluded'), raw('.'), {t: 'i', v: `new_${insert.columns[index]}`}]);
                    if (insert.iValueClose < 0) {
                        throw new DialectError('ON CONFLICT DO UPDATE without VALUES has no MySQL form here', sql);
                    }
                    tokens.splice(iOn, tokens.length - iOn, raw('ON DUPLICATE KEY UPDATE'), space(), ...tail);
                    // after the last VALUES row
                    let iLast = insert.iValueClose;
                    while (isX(tokens[next(tokens, iLast)], ',')) {
                        iLast = closing(tokens, next(tokens, next(tokens, iLast)), sql);
                    }
                    tokens.splice(iLast + 1, 0, space(), raw('AS excluded ('), ...joinLists(insert.columns.map(column => [{t: 'i', v: `new_${column}`}]), SEPARATOR), raw(')'));
                }
                else {
                    // DO UPDATE ... WHERE: MySQL's own upsert has no WHERE,
                    // and a condition folded into its assignments would see
                    // the columns already assigned. the row is inserted, and
                    // only when its key is taken is the stored row updated
                    // where the condition holds. each of the two locks the
                    // row it touches, so two writers at once end as if one
                    // had gone first. (the tables that use it have one
                    // unique key: the duplicate is always the ON CONFLICT's.)
                    if (!insert.values || keyColumn.length === 0) {
                        throw new DialectError('ON CONFLICT DO UPDATE with a WHERE needs a single VALUES row and its key columns', sql);
                    }
                    const value = index => [raw('('), ...copy(insert.values[index]), raw(')')];
                    const key   = keyColumn.map(column => {
                        const index = insert.columns.findIndex(c => c.toLowerCase() === column.toLowerCase());
                        if (index < 0) {
                            throw new DialectError(`the ON CONFLICT column ${column} is not a column of the INSERT`, sql);
                        }
                        return [{t: 'i', v: column}, raw(' = '), ...value(index)];
                    });
                    onDuplicate = [
                        word('UPDATE'), space(), ...copy(tokens.slice(insert.iName, insert.iColumnOpen)), space(), word('SET'), space(),
                        ...excluded(copy(tokens.slice(iSet + 1, iWhere)), value),
                        space(), word('WHERE'), space(), ...joinLists(key, () => [raw(' AND ')]),
                        raw(' AND ('), ...excluded(copy(tokens.slice(iWhere + 1)), value), raw(')')
                    ];
                    tokens.splice(iOn, tokens.length - iOn);
                }
            }
        }

        // INSERT OR IGNORE / INSERT OR REPLACE
        const iOr = next(tokens, iInsert);
        if (isWord(tokens[iOr], 'OR')) {
            const iMode = next(tokens, iOr);
            if (isWord(tokens[iMode], 'IGNORE')) {
                tokens.splice(iInsert, iMode - iInsert + 1, word('INSERT'));
                ignore = true;
            }
            else if (isWord(tokens[iMode], 'REPLACE')) {
                tokens.splice(iInsert, iMode - iInsert + 1, word('REPLACE'));
            }
            else {
                throw new DialectError('INSERT OR ' + (tokens[iMode] || {}).v + ' has no MySQL form here', sql);
            }
        }

        if (ignore) {
            // a row whose key is taken is left out, and nothing else is let
            // through: MySQL's INSERT IGNORE would also store a value too
            // long for its column cut short, and a missing value as ''
            if (!insert || !insert.columns) {
                throw new DialectError('an INSERT that leaves duplicates out needs its columns named', sql);
            }
            const column = [{t: 'i', v: insert.table}, raw('.'), {t: 'i', v: insert.columns[0]}];
            tokens.push(space(), raw('ON DUPLICATE KEY UPDATE'), space(), ...column, raw(' = '), ...copy(column));
        }
    }
    else if (isWord(first, 'UPDATE')) {
        const iSet = findTop(tokens, 0, 'SET');
        if (iSet >= 0) {
            const iWhere = findTop(tokens, iSet + 1, 'WHERE');
            const names  = tokens.slice(0, iSet).filter(token => token.t === 'w' || token.t === 'i' || token.t === 's').map(name).filter(n => !['update', 'as'].includes(n));
            checkAssignmentOrder(splitTop(tokens, iSet, iWhere < 0 ? tokens.length : iWhere), names, sql);
        }
    }

    const out = rewrite(tokens, options, sql, isDDL);
    if (onDuplicate) {
        out.onDuplicate = rewrite(onDuplicate, options, sql, false);
    }
    return out;
}

// what holds for every statement, token by token
function rewrite(tokens, options, sql, isDDL) {
    let derived = 0;
    for (let i = 0; i < tokens.length; i++) {
        // IN (): SQLite takes an empty list (nothing is in it)
        if (isWord(tokens[i], 'IN')) {
            const open = next(tokens, i);
            if (isX(tokens[open], '(') && isX(tokens[next(tokens, open)], ')')) {
                tokens.splice(open + 1, 0, raw('SELECT 1 FROM DUAL WHERE 1 = 0'));
            }
        }
        // (VALUES (a, b), (c, d)) as a table: MySQL writes each row ROW(a, b)
        else if (isWord(tokens[i], 'VALUES') && isX(tokens[prev(tokens, i)], '(')) {
            let j = next(tokens, i);
            while (isX(tokens[j], '(')) {
                tokens.splice(j, 0, word('ROW'));
                const after = next(tokens, closing(tokens, j + 1, sql));
                if (!isX(tokens[after], ',')) {
                    break;
                }
                j = next(tokens, after);
            }
        }
        // LIKE: SQLite's takes a letter of the English alphabet in either
        // case. the tables compare text byte for byte, so the pattern is
        // given a collation that does not tell the cases apart.
        else if (isWord(tokens[i], 'LIKE') && !isDDL) {
            let j = next(tokens, i);
            if (isX(tokens[j], '(')) {
                j = closing(tokens, j, sql);
            }
            else {
                while (isX(tokens[next(tokens, j)], '.')) {
                    j = next(tokens, next(tokens, j));
                }
            }
            tokens.splice(j + 1, 0, space(), raw('COLLATE utf8mb4_0900_as_ci'));
        }
        // FROM (SELECT ...): MySQL wants a name for it
        else if (isX(tokens[i], '(') && isWord(tokens[prev(tokens, i)], 'FROM', 'JOIN') && isWord(tokens[next(tokens, i)], 'SELECT', 'WITH', 'VALUES')) {
            const close = closing(tokens, i, sql);
            const after = tokens[next(tokens, close)];
            if (!after || isX(after, ')', ',', ';') || isWord(after, ...DERIVED_BEFORE)) {
                tokens.splice(close + 1, 0, space(), raw(`AS derived_${++derived}`));
            }
        }
    }

    const out = [];
    for (let i = 0; i < tokens.length; i++) {
        const token = tokens[i];
        const p     = tokens[prev(tokens, i)];
        const nx    = tokens[next(tokens, i)];

        if (token.t === 's') {
            // a quoted name where a table belongs is a table
            if (isWord(p, ...TABLE_BEFORE) || isX(p, '.')) {
                out.push({t: 'i', v: token.v});
                continue;
            }
            out.push(token);
            continue;
        }

        if (token.t === 'x') {
            if (token.v === '==') {
                out.push({t: 'x', v: '='});
                continue;
            }
            // +column: SQLite's mark for "do not use an index on this term".
            // MySQL would read it as arithmetic and turn the text into a number
            if (token.v === '+' && (nx && (nx.t === 'w' || nx.t === 'i')) && (!p || isX(p, '(', ',', '=', '<', '>', '<=', '>=', '!=', '<>') || isWord(p, ...PLUS_BEFORE_WORD))) {
                continue;
            }
            out.push(token);
            continue;
        }

        // CAST (x ...): MySQL reads its built-in functions as such only with
        // the parenthesis right after the name
        if (token.t === ' ' && isX(nx, '(') && p && p.t === 'w' && NO_SPACE_BEFORE_PARENTHESIS.includes(p.u)) {
            continue;
        }

        if (token.t !== 'w') {
            out.push(token);
            continue;
        }

        // shard_zero.<table>
        if (token.v === 'shard_zero' && isX(nx, '.')) {
            if (!options.shardZero) {
                throw new DialectError('shard_zero is not known to this connection', sql);
            }
            out.push({t: 'i', v: options.shardZero});
            continue;
        }

        if (token.v === 'rowid' || token.u === 'ROWID' && token.v === 'ROWID') {
            out.push(word('row_id'));
            continue;
        }

        // names SQLite takes as they are and MySQL reserves: the column
        // key of schema_information, the alias cursor of the row readers
        if (RESERVED_NAME.includes(token.v) && !isDDL && !isX(nx, '(') && !isWord(p, 'PRIMARY', 'UNIQUE', 'FOREIGN')) {
            out.push({t: 'i', v: token.v});
            continue;
        }

        // strftime('%s', 'now'[, modifier])
        if (token.u === 'STRFTIME' && isX(nx, '(')) {
            const open  = next(tokens, i);
            const close = closing(tokens, open, sql);
            const args  = tokens.slice(open + 1, close).filter(significant).filter(t => !isX(t, ','));
            if (args.length < 2 || args.length > 3 || args.some(a => a.t !== 's') || args[0].v !== '%s' || args[1].v !== 'now') {
                throw new DialectError('this strftime has no MySQL form here', sql);
            }
            let text = 'UNIX_TIMESTAMP()';
            if (args[2]) {
                const m = STRFTIME_MODIFIER.exec(args[2].v);
                if (!m) {
                    throw new DialectError('this strftime modifier has no MySQL form here', sql);
                }
                text = `(UNIX_TIMESTAMP() ${m[1]} ${parseInt(m[2]) * SECONDS[m[3]]})`;
            }
            out.push(raw(text));
            i = close;
            continue;
        }

        // CAST(x AS INTEGER)
        if (token.u === 'AS' && nx && nx.t === 'w' && CAST_TYPE[nx.u] && isX(tokens[next(tokens, next(tokens, i))], ')')) {
            // only inside a CAST: find the "(" this ")" closes and look before it
            const iClose = next(tokens, next(tokens, i));
            let depth    = 0, open = -1;
            for (let k = iClose; k >= 0; k--) {
                if (isX(tokens[k], ')')) {
                    depth++;
                }
                else if (isX(tokens[k], '(') && --depth === 0) {
                    open = k;
                    break;
                }
            }
            if (open >= 0 && isWord(tokens[prev(tokens, open)], 'CAST')) {
                out.push(token, space(), word(CAST_TYPE[nx.u]));
                i = next(tokens, i);
                continue;
            }
        }

        // INDEXED BY idx / NOT INDEXED
        if (token.u === 'INDEXED' && isWord(nx, 'BY')) {
            const iName = next(tokens, next(tokens, i));
            out.push(raw(`FORCE INDEX (${tokens[iName].v})`));
            i = iName;
            continue;
        }
        if (token.u === 'NOT' && isWord(nx, 'INDEXED')) {
            i = next(tokens, i);
            continue;
        }

        // MAX(a, b) / MIN(a, b): the scalar forms
        if ((token.u === 'MAX' || token.u === 'MIN') && isX(nx, '(')) {
            const open = next(tokens, i);
            if (hasTopComma(tokens, open, closing(tokens, open, sql))) {
                out.push(word(token.u === 'MAX' ? 'GREATEST' : 'LEAST'));
                continue;
            }
        }

        if (token.u === 'LENGTH' && isX(nx, '(')) {
            out.push(word('CHAR_LENGTH'));
            continue;
        }

        if (token.u === 'RANDOM' && isX(nx, '(')) {
            out.push(word('RAND'));
            continue;
        }

        // json_each(<one parameter or literal>): the rows of a JSON array
        if (token.u === 'JSON_EACH' && isX(nx, '(')) {
            const open  = next(tokens, i);
            const close = closing(tokens, open, sql);
            out.push(raw('JSON_TABLE('), ...tokens.slice(open + 1, close), raw(', \'$[*]\' COLUMNS (`value` VARCHAR(255) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_bin PATH \'$\')) AS json_each'));
            i = close;
            continue;
        }

        out.push(token);
    }
    return out;
}

/**
 * turns one SQLite statement (or several, separated by ";") into a compiled
 * MySQL statement: {parts, count}. parts is a list of text and parameter
 * slots ({p: index into the caller's parameters}); count is the number of
 * statements left after the dropped ones (0: nothing to send).
 * options.shardZero: the name of the main database.
 */
export function compile(sql, options = {}) {
    const statements = splitStatements(tokenize(sql));
    const parts      = [];
    let count        = 0;
    let text         = '';
    let onDuplicate  = null;
    const write      = (tokens, target) => {
        for (const token of tokens) {
            switch (token.t) {
                case 's':
                    text += '\'' + token.v.replace(/\\/g, '\\\\').replace(/'/g, '\'\'') + '\'';
                    break;
                case 'i':
                    text += '`' + token.v.replace(/`/g, '``') + '`';
                    break;
                case 'p':
                    target.push(text, {p: token.name || token.n - 1});
                    text = '';
                    break;
                default:
                    text += token.v;
            }
        }
    };
    for (const statement of statements) {
        const tokens = translateStatement(statement, options, sql);
        if (!tokens) {
            continue;
        }
        if (count++ > 0) {
            text += ';\n';
        }
        // the parameters of a script of several statements run on, statement
        // after statement, as sqlite3's exec never takes any: only a single
        // statement takes parameters
        write(tokens, parts);
        if (tokens.onDuplicate) {
            if (statements.length > 1) {
                throw new DialectError('ON CONFLICT DO UPDATE with a WHERE in a script of several statements', sql);
            }
            parts.push(text);
            text        = '';
            onDuplicate = [];
            write(tokens.onDuplicate, onDuplicate);
            onDuplicate.push(text);
            text = '';
        }
    }
    parts.push(text);
    return onDuplicate ? {parts, count, onDuplicate: {parts: onDuplicate, count: 1}} : {parts, count};
}

/**
 * the value as sqlite3 would bind it
 */
export function bindable(value) {
    if (value === undefined || value === null) {
        return null;
    }
    if (typeof value === 'boolean') {
        return value ? 1 : 0;
    }
    if (value instanceof Date) {
        return value.getTime();
    }
    if (typeof value === 'number' || typeof value === 'bigint' || typeof value === 'string' || Buffer.isBuffer(value)) {
        return value;
    }
    return String(value);
}

/**
 * the statement with its parameters written in. escape is mysql2's escape.
 */
export function render(compiled, parameters, escape) {
    const isNamed = parameters !== null && typeof parameters === 'object' && !Array.isArray(parameters) && !Buffer.isBuffer(parameters) && !(parameters instanceof Date);
    const list    = parameters === undefined || parameters === null ? [] : Array.isArray(parameters) || isNamed ? parameters : [parameters];
    let text      = '';
    for (const part of compiled.parts) {
        text += typeof part === 'string' ? part : escape(bindable(list[part.p]));
    }
    return text;
}

const cache = new Map();
const CACHE_MAX = 5000;
const CACHE_STATEMENT_MAX = 8192;

/**
 * compile with a cache: the node sends the same statements again and again
 */
export function compileCached(sql, options = {}) {
    if (sql.length > CACHE_STATEMENT_MAX) {
        // a script, sent once
        return compile(sql, options);
    }
    const key = (options.shardZero || '') + '\u0000' + sql;
    let hit   = cache.get(key);
    if (!hit) {
        hit = compile(sql, options);
        if (cache.size >= CACHE_MAX) {
            cache.clear();
        }
        cache.set(key, hit);
    }
    return hit;
}

export default {compile, compileCached, render, tokenize, bindable, DialectError};
