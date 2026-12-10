// a wallet's transactions and its unspent outputs a page at a time, over the
// whole ledger: every shard, sorted and counted by the node, so a page at any
// offset is the right page of the whole list in the order asked for.
//
// list_transaction_history (w9UTTA7NXnEDUXhe) and list_transaction_output
// (FDLyQ5uo5t7jltiQ) take the newest rows each table holds, by rowid, up to a
// limit: a wallet with more than that can never be paged to its oldest rows,
// sorted by amount or counted. these answer with a count and the page.
import config from '../config/config';
import * as mysqlStatements from './mysql/wallet-page';

// on mysql a statement core/wallet/mysql/wallet-page.js exports takes the place of
// the SQLite one of the same name here, chosen when it is asked for
function forEngine(name, sqlite) {
    return config.DATABASE_ENGINE === 'mysql' && mysqlStatements[name] !== undefined ? mysqlStatements[name] : sqlite;
}


const ORDER_COLUMNS = {
    transaction: {
        transaction_date: ['transaction_date'],
        amount          : ['amount_net'],
        type            : ['withdrawal', 'is_own']
    },
    unspent    : {
        transaction_date: ['transaction_date'],
        amount          : ['amount'],
        stable_date     : ['stable_at']
    }
};

/**
 * the order a list is asked for: "<key> asc|desc", the key one of the list's
 * ORDER_COLUMNS. each order ends with the transaction date and the
 * transaction id (and the output position) in the same direction, so every
 * row has one place and a page never repeats or skips a row.
 * @returns {{columns: string[], desc: boolean}|null} null when not one of them
 */
export function parseOrder(list, orderBy) {
    const match = /^(\w+)(?: (asc|desc))?$/.exec(String(orderBy || '').trim().toLowerCase());
    const first = match && ORDER_COLUMNS[list][match[1]];
    if (!first) {
        return null;
    }
    const tail = list === 'unspent' ? ['transaction_date', 'transaction_id', 'output_position'] : ['transaction_date', 'transaction_id'];
    return {
        columns: [...new Set([...first, ...tail])],
        desc   : match[2] !== 'asc'
    };
}

export const orderSQL = order => order.columns.map(column => `${column} ${order.desc ? 'DESC' : 'ASC'}`).join(', ');

const reverse = order => ({
    ...order,
    desc: !order.desc
});

// the same order as orderSQL, for rows from several shards
export function compareRows(order) {
    return (a, b) => {
        for (const column of order.columns) {
            if (a[column] !== b[column]) {
                return (a[column] < b[column] ? -1 : 1) * (order.desc ? -1 : 1);
            }
        }
        return 0;
    };
}

/**
 * one page of a list kept in several shards, each sorted by the shard's own
 * database. a page past the middle is read from the other end, so the last
 * page costs what the first does.
 * @param count  how many rows the list has in all shards
 * @param offset the rows before the page
 * @param limit  the most rows on the page
 * @param order  from parseOrder
 * @param read   (order, n) => Promise of the first n rows of every shard in that order, as one array
 */
export function pageAcrossShards({count, offset, limit, order, read}) {
    const end = Math.min(count, offset + limit);
    if (offset >= end) {
        return Promise.resolve([]);
    }
    if (offset <= count - end) {
        return read(order, end).then(rows => rows.sort(compareRows(order)).slice(offset, end));
    }
    const back = reverse(order);
    return read(back, count - offset).then(rows => rows.sort(compareRows(back)).slice(count - end, count - offset).reverse());
}

/**
 * what a search typed into a wallet's list matches: the start of a
 * transaction id, an amount the transaction moved for the wallet (20000 or
 * 20,000), or the key identifier of the wallet it was with
 */
export function parseSearch(search) {
    const text   = String(search || '').trim();
    const number = text.replace(/[, ]/g, '');
    return {
        transaction_id: /^[A-Za-z0-9]{4,50}$/.test(text) ? text : null,
        amount        : /^\d{1,18}$/.test(number) && Number(number) > 0 ? Number(number) : null,
        key           : /^[A-Za-z0-9]{25,34}$/.test(text) ? text : null
    };
}

// the wallet's transactions, each with what it moved for the wallet: what was
// paid to it if it spent nothing, otherwise what it paid others and the fee
// (both negative); is_own: it spent the wallet's outputs and paid no one else
const WALLET_TRANSACTION = `WITH wallet AS (
    SELECT transaction_id FROM transaction_input WHERE address_key_identifier = ?1 AND status != 3
    UNION SELECT transaction_id FROM transaction_output WHERE address_key_identifier = ?1 AND status != 3
), wallet_transaction AS (
    SELECT t.transaction_id, t.transaction_date, t.stable_date, t.parent_date,
        EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = t.transaction_id AND i.address_key_identifier = ?1) AS withdrawal,
        (SELECT COALESCE(SUM(o.amount), 0) FROM transaction_output o WHERE o.transaction_id = t.transaction_id) AS amount,
        (SELECT COALESCE(SUM(o.amount), 0) FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.address_key_identifier = ?1) AS amount_received,
        (SELECT COALESCE(SUM(o.amount), 0) FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.address_key_identifier != ?1 AND o.output_position >= 0) AS amount_paid,
        (SELECT COALESCE(SUM(o.amount), 0) FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.address_key_identifier != ?1 AND o.output_position < 0) AS amount_fee,
        EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = t.transaction_id AND i.is_double_spend = 1) AS is_double_spend
    FROM \`transaction\` t JOIN wallet ON wallet.transaction_id = t.transaction_id
), wallet_row AS (
    SELECT transaction_id, transaction_date, stable_date, parent_date, withdrawal, amount, is_double_spend,
        CASE WHEN withdrawal THEN -(amount_paid + amount_fee) ELSE amount_received END AS amount_net,
        CASE WHEN withdrawal AND amount_paid = 0 THEN 1 ELSE 0 END AS is_own
    FROM wallet_transaction
)`;

/**
 * the where clause and parameters of a wallet's transactions
 * @param key    the wallet's address key identifier
 * @param own    false leaves out the wallet's own moves
 * @param search from parseSearch
 */
export function walletTransactionQuery(...args) {
    return forEngine('walletTransactionQuery', walletTransactionQuerySqlite)(...args);
}

function walletTransactionQuerySqlite(key, {own = true, search = {}} = {}) {
    const parameters = [key];
    const where      = [];
    if (!own) {
        where.push('is_own = 0');
    }
    const any = [];
    if (search.transaction_id) {
        parameters.push(search.transaction_id, `${search.transaction_id}~`);
        any.push(`(transaction_id >= ?${parameters.length - 1} AND transaction_id < ?${parameters.length})`);
    }
    if (search.amount) {
        parameters.push(search.amount);
        any.push(`ABS(amount_net) = ?${parameters.length}`);
    }
    if (search.key && search.key !== key) {
        parameters.push(search.key);
        any.push(`(EXISTS (SELECT 1 FROM transaction_output o WHERE o.transaction_id = wallet_row.transaction_id AND o.address_key_identifier = ?${parameters.length})
            OR EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = wallet_row.transaction_id AND i.address_key_identifier = ?${parameters.length}))`);
    }
    if (search.transaction_id || search.amount || search.key) {
        where.push(any.length ? `(${any.join(' OR ')})` : '0');
    }
    return {
        sql: `${WALLET_TRANSACTION} SELECT {columns} FROM wallet_row${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`,
        parameters
    };
}

/**
 * the where clause and parameters of a wallet's unspent outputs
 * @param key      the wallet's address key identifier
 * @param isStable 1 stable only, 0 pending only, null both
 * @param search   from parseSearch (the transaction id or the amount)
 */
export function unspentOutputQuery(...args) {
    return forEngine('unspentOutputQuery', unspentOutputQuerySqlite)(...args);
}

function unspentOutputQuerySqlite(key, {isStable = null, search = {}} = {}) {
    const parameters = [key];
    const where      = ['o.address_key_identifier = ?1', 'o.is_spent = 0', 'o.status != 3', 't.status != 3'];
    if (isStable === 0 || isStable === 1) {
        parameters.push(isStable);
        where.push(`o.is_stable = ?${parameters.length}`);
    }
    const any = [];
    if (search.transaction_id) {
        parameters.push(search.transaction_id, `${search.transaction_id}~`);
        any.push(`(o.transaction_id >= ?${parameters.length - 1} AND o.transaction_id < ?${parameters.length})`);
    }
    if (search.amount) {
        parameters.push(search.amount);
        any.push(`o.amount = ?${parameters.length}`);
    }
    if (search.transaction_id || search.amount || search.key) {
        where.push(any.length ? `(${any.join(' OR ')})` : '0');
    }
    return {
        sql: `SELECT {columns} FROM (SELECT o.transaction_id, o.output_position, o.shard_id, o.address, o.address_key_identifier, o.amount, o.is_stable, o.stable_date, o.is_double_spend, t.transaction_date,
                COALESCE(o.stable_date, 9007199254740991) AS stable_at
            FROM transaction_output o JOIN \`transaction\` t ON t.transaction_id = o.transaction_id WHERE ${where.join(' AND ')})`,
        parameters
    };
}

// the most rows a page may have
export const PAGE_LIMIT_MAX = 1000;

/**
 * offset and limit as asked, or the error to answer with
 * @returns {{offset: number, limit: number}|{error: string}}
 */
export function parsePage(offset, limit) {
    const o = offset === undefined || offset === '' ? 0 : Number(offset);
    const l = limit === undefined || limit === '' ? 20 : Number(limit);
    if (!Number.isInteger(o) || o < 0) {
        return {error: 'offset must be a whole number, 0 or more'};
    }
    if (!Number.isInteger(l) || l < 1 || l > PAGE_LIMIT_MAX) {
        return {error: `record_limit must be a whole number from 1 to ${PAGE_LIMIT_MAX}`};
    }
    return {
        offset: o,
        limit : l
    };
}

/**
 * a page of a list from every shard: its count over all of them, then the
 * page (api list_wallet_transaction_page and list_unspent_output_page)
 * @param database the node's database (applyShards, getRepository)
 * @param count    (repository) => Promise of the shard's count
 * @param list     (repository, order, n) => Promise of the shard's first n rows
 * @returns {Promise<{count: number, rows: Array}>}
 */
export function readPage(database, {offset, limit, order, count, list}) {
    const eachShard = func => database.applyShards(shardID => {
        const repository = database.getRepository('transaction', shardID);
        return repository ? func(repository) : Promise.resolve([]);
    });
    return eachShard(repository => count(repository).then(n => [n]))
        .then(counts => counts.reduce((total, n) => total + (Number(n) || 0), 0))
        .then(total => pageAcrossShards({
            count: total,
            offset,
            limit,
            order,
            read : (o, n) => eachShard(repository => list(repository, o, n))
        }).then(rows => ({
            count: total,
            rows
        })));
}

// a request's parameters, from the query (GET) or the body (POST)
export const requestParameters = req => (req.method === 'POST' ? req.body || {} : req.query || {});

export const isKeyIdentifier = key => typeof key === 'string' && /^[A-Za-z0-9]{25,34}$/.test(key);
