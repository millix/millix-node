// reads of the ledger over every shard for a client that today opens the
// node's sqlite files itself (the tangled browser's helper). each answers
// what one of those reads gives, so the client can ask the node instead.
//
// each shard is read by its own database (database/repositories/
// transaction.js); this file builds the queries and merges the shards.

import {isKeyIdentifier, parsePage, requestParameters} from './wallet-page';
import config from '../config/config';
import * as mysqlStatements from './mysql/ledger-read';

// on mysql a statement core/wallet/mysql/ledger-read.js exports takes the place of
// the SQLite one of the same name here, chosen when it is asked for
function forEngine(name, sqlite) {
    return config.DATABASE_ENGINE === 'mysql' && mysqlStatements[name] !== undefined ? mysqlStatements[name] : sqlite;
}

export {isKeyIdentifier, parsePage, requestParameters};

// normalization 'transaction_output_metadata': the data a transaction
// carries (a file list, a notice, an offer)
export const METADATA_ATTRIBUTE_TYPE_ID = 'Adl87cz8kC190Nqc';

// the most ids one query names
const ID_CHUNK = 500;

export const isTransactionID = id => typeof id === 'string' && /^[A-Za-z0-9]{20,50}$/.test(id);
export const isNodeID        = id => typeof id === 'string' && /^[A-Za-z0-9]{20,60}$/.test(id);
export const isFlag          = value => ['1', 1, true, 'true'].includes(value);

// a whole number parameter, or the default when not given; null when it is
// not a whole number
export function parseInteger(value, defaultValue) {
    if (value === undefined || value === null || value === '') {
        return defaultValue;
    }
    const n = Number(value);
    return Number.isInteger(n) ? n : null;
}

export const chunk = (list, size = ID_CHUNK) => {
    const chunks = [];
    for (let i = 0; i < list.length; i += size) {
        chunks.push(list.slice(i, i + size));
    }
    return chunks;
};

export const marks = list => list.map(() => '?').join(',');

/**
 * runs func on every shard's transaction repository, the answers as one list
 * @param database the node's database (applyShards, getRepository)
 * @param func     (repository, shardID) => Promise of an array
 * @param only     a shard id: only that shard
 */
export function eachShard(database, func, only) {
    return database.applyShards(shardID => {
        if (only && shardID !== only) {
            return Promise.resolve([]);
        }
        const repository = database.getRepository('transaction', shardID);
        return repository ? func(repository, shardID) : Promise.resolve([]);
    });
}

/**
 * the amount of each output named, from every shard (an input may spend an
 * output kept in another shard)
 * @param pairs [{transaction_id, output_position}]
 * @returns {Promise<Map<string, number>>} "transaction_id:output_position" → amount
 */
export function outputAmounts(database, pairs) {
    const ids = [...new Set(pairs.filter(p => p && p.transaction_id).map(p => p.transaction_id))];
    if (!ids.length) {
        return Promise.resolve(new Map());
    }
    return eachShard(database, repository => Promise.all(chunk(ids).map(part => repository.listTransactionOutputOf(part)))
        .then(lists => [].concat(...lists)))
        .then(rows => new Map(rows.map(o => [`${o.transaction_id}:${o.output_position}`, o.amount])));
}

// a column list for ORDER BY, with the direction
export const orderSQL = order => order.columns.map(column => `${column} ${order.desc ? 'DESC' : 'ASC'}`).join(', ');

/**
 * "<key> asc|desc" for a list whose keys are in columns, each order ended by
 * the tail columns so every row has one place
 * @returns {{columns: string[], desc: boolean}|null}
 */
export function parseListOrder(columns, tail, orderBy) {
    const match = /^(\w+)(?: (asc|desc))?$/.exec(String(orderBy || '').trim().toLowerCase());
    const first = match && columns[match[1]];
    if (!first) {
        return null;
    }
    return {
        columns: [...new Set([...first, ...tail])],
        desc   : match[2] === 'desc'
    };
}

// the first input of a transaction: who sent it
const FIRST_INPUT = column => `(SELECT i.${column} FROM transaction_input i WHERE i.transaction_id = o.transaction_id ORDER BY i.input_position LIMIT 1)`;

// list_transaction_output_paid: the outputs paid to a key identifier ---------

export const PAID_ORDER = {
    columns: {
        create_date     : ['transaction_create_date'],
        transaction_date: ['transaction_date']
    },
    tail   : ['transaction_id', 'output_position']
};

/**
 * the outputs paid to a key identifier (optionally one address of it), each
 * with its transaction's date, its first input's address and key identifier
 * and the data the transaction carries as stored: no file is decrypted and a
 * row with no data is kept (attribute_value null). invalid transactions are
 * left out.
 * @param filter {key, address, dateBegin, createDateBegin, contains, includeFee, attributeTypeID}
 */
export function outputPaidQuery(...args) {
    return forEngine('outputPaidQuery', outputPaidQuerySqlite)(...args);
}

function outputPaidQuerySqlite({key, address, dateBegin, createDateBegin, contains, includeFee = true, attributeTypeID = METADATA_ATTRIBUTE_TYPE_ID}) {
    const parameters = [key, attributeTypeID];
    const where      = ['o.address_key_identifier = ?1', 't.status != 3'];
    if (address) {
        parameters.push(address);
        where.push(`o.address = ?${parameters.length}`);
    }
    if (dateBegin !== undefined && dateBegin !== null) {
        parameters.push(dateBegin);
        where.push(`t.transaction_date >= ?${parameters.length}`);
    }
    if (createDateBegin !== undefined && createDateBegin !== null) {
        parameters.push(createDateBegin);
        where.push(`t.create_date >= ?${parameters.length}`);
    }
    if (contains) {
        parameters.push(contains);
        where.push(`instr(a.value, ?${parameters.length}) > 0`);
    }
    if (!includeFee) {
        where.push('o.output_position >= 0');
    }
    return {
        sql: `SELECT {columns} FROM (SELECT o.transaction_id, o.shard_id, o.output_position, o.address, o.address_key_identifier, o.amount, o.is_stable, o.is_spent,
                t.transaction_date, t.create_date AS transaction_create_date,
                ${FIRST_INPUT('address')} AS address_sender,
                ${FIRST_INPUT('address_key_identifier')} AS address_key_identifier_sender,
                a.value AS attribute_value
            FROM transaction_output o JOIN \`transaction\` t ON t.transaction_id = o.transaction_id
            LEFT JOIN transaction_output_attribute a ON a.transaction_id = o.transaction_id AND a.attribute_type_id = ?2
            WHERE ${where.join(' AND ')})`,
        parameters
    };
}

// list_transaction_output_attribute_window: data rows by cursor ---------------

/**
 * the data rows of one shard between two cursors (the attribute table's
 * rowid), optionally only those whose value contains a text, each with its
 * transaction's date and its first input's address and key identifier
 */
export function attributeWindowQuery(...args) {
    return forEngine('attributeWindowQuery', attributeWindowQuerySqlite)(...args);
}

function attributeWindowQuerySqlite({cursorBegin, cursorEnd, contains, attributeTypeID = METADATA_ATTRIBUTE_TYPE_ID, desc, limit}) {
    const parameters = [cursorBegin, cursorEnd, attributeTypeID];
    const where      = ['a.rowid > ?1', 'a.rowid <= ?2', 'a.attribute_type_id = ?3'];
    if (contains) {
        parameters.push(contains);
        where.push(`instr(a.value, ?${parameters.length}) > 0`);
    }
    parameters.push(limit);
    return {
        sql: `SELECT a.rowid AS cursor, a.transaction_id, a.value AS attribute_value, t.transaction_date,
                (SELECT i.address FROM transaction_input i WHERE i.transaction_id = a.transaction_id ORDER BY i.input_position LIMIT 1) AS address_sender,
                (SELECT i.address_key_identifier FROM transaction_input i WHERE i.transaction_id = a.transaction_id ORDER BY i.input_position LIMIT 1) AS address_key_identifier_sender
            FROM transaction_output_attribute a JOIN \`transaction\` t ON t.transaction_id = a.transaction_id
            WHERE ${where.join(' AND ')} ORDER BY a.rowid ${desc ? 'DESC' : 'ASC'} LIMIT ?${parameters.length}`,
        parameters
    };
}

// get_transaction_link: a transaction's place in the DAG ----------------------

// the most links read for one transaction, then kept: parents and children
// of the transaction, and of those
const LINK_READ = 6, LINK_FIRST = 4, LINK_SECOND = 5;

/**
 * what a transaction confirms (its parents) and what confirms it (its
 * children), two steps each way, each with is_stable (null when the node
 * does not hold it). five levels: the parents' parents, the parents, the
 * transaction, its children, their children; each node lists the ids it
 * links to in the level nearer the transaction.
 */
export function transactionLink(database, transactionID) {
    const links = (ids, direction) => eachShard(database, repository => Promise.all(chunk(ids).map(part => repository.listTransactionParentOf(part, direction)))
        .then(lists => [].concat(...lists)))
        .then(rows => {
            const by = new Map(ids.map(id => [id, []]));
            const [from, to] = direction === 'parent' ? ['transaction_id_child', 'transaction_id_parent'] : ['transaction_id_parent', 'transaction_id_child'];
            rows.sort((a, b) => (a[to] < b[to] ? -1 : a[to] > b[to] ? 1 : 0))
                .forEach(row => {
                    const list = by.get(row[from]);
                    list && !list.includes(row[to]) && list.length < LINK_READ && list.push(row[to]);
                });
            return by;
        });
    const unique = lists => [...new Set([].concat(...lists))];
    return Promise.all([links([transactionID], 'parent'), links([transactionID], 'child')]).then(([parentOf, childOf]) => {
        const p1 = parentOf.get(transactionID).slice(0, LINK_FIRST);
        const c1 = childOf.get(transactionID).slice(0, LINK_FIRST);
        return Promise.all([links(p1, 'parent'), links(c1, 'child')]).then(([parentOfP1, childOfC1]) => {
            const p2 = unique(p1.map(id => parentOfP1.get(id))).slice(0, LINK_SECOND);
            const c2 = unique(c1.map(id => childOfC1.get(id))).slice(0, LINK_SECOND);
            return links(c2, 'parent').then(parentOfC2 => {
                const all = unique([p2, p1, [transactionID], c1, c2]);
                return eachShard(database, repository => Promise.all(chunk(all).map(part => repository.listTransactionHeaderOf(part)))
                    .then(lists => [].concat(...lists)))
                    .then(rows => {
                        const stable = new Map();
                        rows.forEach(row => stable.set(row.transaction_id, Math.max(stable.get(row.transaction_id) ?? 0, row.is_stable ? 1 : 0)));
                        const node   = (id, linkList) => ({
                            transaction_id        : id,
                            is_stable             : stable.has(id) ? stable.get(id) : null,
                            transaction_link_list : linkList
                        });
                        return {
                            transaction_id        : transactionID,
                            transaction_level_list: [
                                p2.map(id => node(id, [])),
                                p1.map(id => node(id, parentOfP1.get(id).filter(x => p2.includes(x)))),
                                [node(transactionID, p1)],
                                c1.map(id => node(id, [transactionID])),
                                c2.map(id => node(id, parentOfC2.get(id).filter(x => c1.includes(x))))
                            ]
                        };
                    });
            });
        });
    });
}

// list_node_transaction_count: what each node made and proxied ---------------

/**
 * per shard: for the transactions dated from dateBegin (to dateEnd), how many
 * each node made (node_id_origin) and proxied (node_id_proxy), its last
 * transaction's date and the address its proxy fee (output -1) was paid to
 */
export function nodeTransactionCountQuery(...args) {
    return forEngine('nodeTransactionCountQuery', nodeTransactionCountQuerySqlite)(...args);
}

function nodeTransactionCountQuerySqlite({dateBegin, dateEnd}) {
    const parameters = [dateBegin];
    let range        = 't.transaction_date >= ?1';
    if (dateEnd !== undefined && dateEnd !== null) {
        parameters.push(dateEnd);
        range += ' AND t.transaction_date <= ?2';
    }
    return {
        sql  : `SELECT node_id, SUM(made) AS transaction_made_count, SUM(proxied) AS transaction_proxied_count, MAX(last) AS transaction_date_last, MAX(fee_address) AS proxy_fee_address
            FROM (SELECT t.node_id_origin AS node_id, COUNT(*) AS made, 0 AS proxied, MAX(t.transaction_date) AS last, NULL AS fee_address
                    FROM \`transaction\` t WHERE ${range} GROUP BY t.node_id_origin
                  UNION ALL
                  SELECT t.node_id_proxy, 0, COUNT(*), MAX(t.transaction_date),
                    MAX((SELECT MAX(o.address) FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.output_position = -1))
                    FROM \`transaction\` t WHERE ${range} AND t.node_id_proxy IS NOT NULL GROUP BY t.node_id_proxy)
            WHERE node_id IS NOT NULL GROUP BY node_id`,
        total: `SELECT COUNT(*) AS transaction_count FROM \`transaction\` t WHERE ${range}`,
        parameters
    };
}

export function mergeNodeTransactionCount(rows) {
    const by = new Map();
    rows.forEach(row => {
        const node = by.get(row.node_id) || {
            node_id                  : row.node_id,
            transaction_made_count   : 0,
            transaction_proxied_count: 0,
            transaction_date_last    : null,
            proxy_fee_address        : null
        };
        node.transaction_made_count += Number(row.transaction_made_count) || 0;
        node.transaction_proxied_count += Number(row.transaction_proxied_count) || 0;
        node.transaction_date_last = Math.max(node.transaction_date_last ?? 0, row.transaction_date_last ?? 0) || null;
        node.proxy_fee_address     = node.proxy_fee_address || row.proxy_fee_address || null;
        by.set(row.node_id, node);
    });
    return [...by.values()].sort((a, b) => (b.transaction_made_count + b.transaction_proxied_count) - (a.transaction_made_count + a.transaction_proxied_count) || (a.node_id < b.node_id ? -1 : 1));
}

// get_wallet_summary: a wallet's counts and sums ------------------------------

/**
 * a wallet's valid transactions taken whole, in one shard. one that spends
 * none of the wallet's outputs is money received from others (every output
 * to it, a proxy fee included); one that spends them paid others what went to
 * other keys (its change left out) and the fee; one that paid no one else is
 * the wallet's own move. the output and input counts are the outputs paid to
 * the wallet (fee outputs left out) and the transactions spending from it.
 */
const WALLET_SUMMARY_SQLITE = `WITH wallet AS (
    SELECT transaction_id FROM transaction_output WHERE address_key_identifier = ?1 AND status != 3
    UNION SELECT transaction_id FROM transaction_input WHERE address_key_identifier = ?1 AND status != 3
), wallet_row AS (
    SELECT t.transaction_id, t.transaction_date,
        (SELECT COALESCE(SUM(o.amount), 0) FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.address_key_identifier = ?1) AS to_wallet,
        (SELECT COALESCE(SUM(o.amount), 0) FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.address_key_identifier = ?1 AND o.output_position >= 0) AS to_wallet_paid,
        EXISTS (SELECT 1 FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.address_key_identifier = ?1 AND o.output_position >= 0) AS has_output,
        (SELECT COALESCE(SUM(o.amount), 0) FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.address_key_identifier != ?1 AND o.output_position >= 0) AS to_others,
        (SELECT COALESCE(SUM(o.amount), 0) FROM transaction_output o WHERE o.transaction_id = t.transaction_id AND o.address_key_identifier != ?1 AND o.output_position < 0) AS fee,
        EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = t.transaction_id AND i.address_key_identifier = ?1) AS spends
    FROM \`transaction\` t JOIN wallet ON wallet.transaction_id = t.transaction_id
    WHERE t.status != 3
)
SELECT COUNT(*) AS transaction_count,
    COALESCE(SUM(CASE WHEN spends AND to_others = 0 THEN 1 ELSE 0 END), 0) AS transaction_own_count,
    MAX(transaction_date) AS transaction_date_last,
    COALESCE(SUM(CASE WHEN NOT spends THEN to_wallet ELSE 0 END), 0) AS amount_received,
    COALESCE(SUM(CASE WHEN NOT spends AND to_wallet > 0 THEN 1 ELSE 0 END), 0) AS transaction_received_count,
    COALESCE(SUM(CASE WHEN spends AND to_others > 0 THEN to_others ELSE 0 END), 0) AS amount_paid,
    COALESCE(SUM(CASE WHEN spends AND to_others > 0 THEN 1 ELSE 0 END), 0) AS transaction_paid_count,
    COALESCE(SUM(CASE WHEN spends THEN fee ELSE 0 END), 0) AS amount_fee,
    COALESCE(SUM(has_output), 0) AS transaction_output_count,
    COALESCE(SUM(to_wallet_paid), 0) AS amount_output,
    COALESCE(SUM(spends), 0) AS transaction_input_count
FROM wallet_row`;
// a statement, not a function: chosen once, when the node loads with its engine
export const WALLET_SUMMARY = forEngine('WALLET_SUMMARY', WALLET_SUMMARY_SQLITE);

export function mergeWalletSummary(rows) {
    const total = {
        transaction_count         : 0,
        transaction_own_count     : 0,
        transaction_date_last     : null,
        amount_received           : 0,
        transaction_received_count: 0,
        amount_paid               : 0,
        transaction_paid_count    : 0,
        amount_fee                : 0,
        transaction_output_count  : 0,
        amount_output             : 0,
        transaction_input_count   : 0
    };
    rows.forEach(row => Object.keys(total).forEach(column => {
        if (column === 'transaction_date_last') {
            total[column] = Math.max(total[column] ?? 0, row[column] ?? 0) || null;
        }
        else {
            total[column] += Number(row[column]) || 0;
        }
    }));
    return total;
}

// list_wallet_counterparty: everyone a wallet dealt with ----------------------

/**
 * a cursor as the node answered it (a json object: shard id → {input,
 * output}, the last rowid of the wallet's inputs and outputs read in that
 * shard), or {} for the start. null when it is not one.
 */
export function parseCounterpartyCursor(cursor) {
    if (cursor === undefined || cursor === null || cursor === '') {
        return {};
    }
    let value = cursor;
    if (typeof cursor === 'string') {
        try {
            value = JSON.parse(cursor);
        }
        catch (e) {
            return null;
        }
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return null;
    }
    for (const [shardID, at] of Object.entries(value)) {
        if (!/^[A-Za-z0-9_]{1,60}$/.test(shardID) || !at || !Number.isInteger(at.input) || !Number.isInteger(at.output) || at.input < 0 || at.output < 0) {
            return null;
        }
    }
    return value;
}

/**
 * every key a wallet dealt with in one shard, read from the cursor on: a
 * transaction it paid names whom it paid (paid; to several keys at once,
 * broadcast), a transaction paid to it names who paid (paid_by; paying
 * others too, broadcast). invalid transactions are left out.
 * @returns {Promise<{rows: Array, at: {input, output}}>}
 */
export function readCounterparty(repository, key, from = {input: 0, output: 0}) {
    const by = new Map();
    const at = (counterparty, date) => {
        const row = by.get(counterparty) || {
            address_key_identifier     : counterparty,
            transaction_paid_count     : 0,
            transaction_paid_by_count  : 0,
            transaction_broadcast_count: 0,
            transaction_date_last      : 0
        };
        row.transaction_date_last = Math.max(row.transaction_date_last, date || 0);
        by.set(counterparty, row);
        return row;
    };
    return Promise.all([
        repository.listWalletRowSince('transaction_output', key, from.output),
        repository.listWalletRowSince('transaction_input', key, from.input)
    ]).then(([outputs, inputs]) => {
        const to      = {
            input : inputs.length ? inputs[inputs.length - 1].cursor : from.input,
            output: outputs.length ? outputs[outputs.length - 1].cursor : from.output
        };
        const sentSet = new Set(inputs.map(r => r.transaction_id));
        const sent    = [...sentSet];
        const got     = [...new Set(outputs.map(r => r.transaction_id))].filter(id => !sentSet.has(id));
        return Promise.all(chunk(sent, 400).map(part => repository.listCounterpartyPaid(part, key)))
                      .then(lists => {
                          // paid to one key, a relationship; to many at once, counted apart
                          const rows  = [].concat(...lists);
                          const count = new Map();
                          rows.forEach(r => count.set(r.transaction_id, (count.get(r.transaction_id) || 0) + 1));
                          rows.forEach(r => (count.get(r.transaction_id) > 1 ? at(r.address_key_identifier, r.transaction_date).transaction_broadcast_count++ : at(r.address_key_identifier, r.transaction_date).transaction_paid_count++));
                          return Promise.all(chunk(got, 400).map(part => Promise.all([repository.listCounterpartyRecipient(part), repository.listCounterpartyPaidBy(part, key)])));
                      })
                      .then(lists => {
                          lists.forEach(([recipients, payers]) => {
                              const recipientsOf = new Map();
                              recipients.forEach(r => (recipientsOf.get(r.transaction_id) || recipientsOf.set(r.transaction_id, new Set()).get(r.transaction_id)).add(r.address_key_identifier));
                              payers.forEach(r => {
                                  const others = [...(recipientsOf.get(r.transaction_id) || [])].filter(k => k !== r.address_key_identifier && k !== key).length;
                                  others ? at(r.address_key_identifier, r.transaction_date).transaction_broadcast_count++ : at(r.address_key_identifier, r.transaction_date).transaction_paid_by_count++;
                              });
                          });
                          return {
                              rows: [...by.values()],
                              at  : to
                          };
                      });
    });
}

export function mergeCounterparty(rows) {
    const by = new Map();
    rows.forEach(row => {
        const was = by.get(row.address_key_identifier);
        if (!was) {
            by.set(row.address_key_identifier, {...row});
            return;
        }
        was.transaction_paid_count += row.transaction_paid_count;
        was.transaction_paid_by_count += row.transaction_paid_by_count;
        was.transaction_broadcast_count += row.transaction_broadcast_count;
        was.transaction_date_last = Math.max(was.transaction_date_last, row.transaction_date_last);
    });
    return [...by.values()].filter(row => isKeyIdentifier(row.address_key_identifier));
}

// list_payment_received: payments to a key by others -------------------------

/**
 * the outputs paid to a key identifier by others (fee outputs and the
 * wallet's own moves left out: a transaction whose every input is the key's),
 * each with its first other sender and how many other keys paid in it
 */
export function paymentReceivedQuery(...args) {
    return forEngine('paymentReceivedQuery', paymentReceivedQuerySqlite)(...args);
}

function paymentReceivedQuerySqlite({key, createDateEnd}) {
    const parameters = [key];
    const where      = ['o.address_key_identifier = ?1', 'o.output_position >= 0', 'o.status != 3', 't.status != 3',
        'NOT (EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = o.transaction_id) AND NOT EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = o.transaction_id AND i.address_key_identifier <> ?1))'];
    if (createDateEnd !== undefined && createDateEnd !== null) {
        parameters.push(createDateEnd);
        where.push(`o.create_date < ?${parameters.length}`);
    }
    return {
        sql: `SELECT {columns} FROM (SELECT o.transaction_id, o.output_position, o.address, o.amount, o.create_date, t.transaction_date, t.is_stable,
                (SELECT i.address_key_identifier FROM transaction_input i WHERE i.transaction_id = o.transaction_id AND i.address_key_identifier <> ?1 ORDER BY i.input_position LIMIT 1) AS address_key_identifier_sender,
                (SELECT COUNT(DISTINCT i.address_key_identifier) FROM transaction_input i WHERE i.transaction_id = o.transaction_id AND i.address_key_identifier <> ?1) AS sender_count
            FROM transaction_output o JOIN \`transaction\` t ON t.transaction_id = o.transaction_id
            WHERE ${where.join(' AND ')})`,
        parameters
    };
}

// list_transaction_output_attribute_sent (raw): what a key sent with data ----

const TRANSACTION_FILTER = {
    p0: ['t.transaction_date', '>='],
    p1: ['t.transaction_date', '<='],
    p2: ['t.node_id_origin', '='],
    p3: ['t.is_stable', '='],
    p4: ['t.is_parent', '='],
    p5: ['t.is_timeout', '='],
    p6: ['t.create_date', '>='],
    p7: ['t.create_date', '<='],
    p8: ['t.status', '='],
    p9: ['t.version', '=']
};

export const SENT_ORDER = {
    columns: {
        create_date     : ['transaction_create_date'],
        transaction_date: ['transaction_date']
    },
    tail   : ['transaction_id']
};

/**
 * the transactions a key sent (any of their inputs is the key's) that carry
 * the data attribute, as stored: no file is decrypted and rows with no file
 * list are kept. counterparty: only those paying that key (an output other
 * than the fee). the transaction filters of the endpoint (p0-p9) apply;
 * invalid transactions are left out unless a status is asked for.
 */
export function sentRawQuery(...args) {
    return forEngine('sentRawQuery', sentRawQuerySqlite)(...args);
}

function sentRawQuerySqlite(query, {key, counterparty, attributeTypeID = METADATA_ATTRIBUTE_TYPE_ID, idsOnly}) {
    const parameters = [key, attributeTypeID];
    const where      = [];
    if (counterparty) {
        // led by the counterparty's outputs, the sender's inputs checked on
        // each (+ keeps sqlite on the counterparty's index)
        parameters.push(counterparty);
        where.push(`t.transaction_id IN (SELECT o.transaction_id FROM transaction_output o WHERE o.address_key_identifier = ?${parameters.length} AND o.output_position >= 0)`);
        where.push('EXISTS (SELECT 1 FROM transaction_input i WHERE i.transaction_id = t.transaction_id AND +i.address_key_identifier = ?1)');
    }
    else {
        where.push('t.transaction_id IN (SELECT i.transaction_id FROM transaction_input i WHERE i.address_key_identifier = ?1)');
    }
    Object.entries(TRANSACTION_FILTER).forEach(([name, [column, operator]]) => {
        const value = query[name];
        if (value !== undefined && value !== null && value !== '') {
            parameters.push(value);
            where.push(`${column} ${operator} ?${parameters.length}`);
        }
    });
    if (query.p8 === undefined || query.p8 === null || query.p8 === '') {
        where.push('t.status != 3');
    }
    return {
        sql: `SELECT {columns} FROM (SELECT t.transaction_id, t.shard_id, t.transaction_date, t.create_date AS transaction_create_date, t.version${idsOnly ? '' : ', a.value AS attribute_value'}
            FROM \`transaction\` t JOIN transaction_output_attribute a ON a.transaction_id = t.transaction_id AND a.attribute_type_id = ?2
            WHERE ${where.join(' AND ')})`,
        parameters
    };
}

/**
 * every recipient of each transaction with its amount: the outputs not to
 * the sender's key, the fee left out
 * @returns {Promise<Map<string, Array>>} transaction_id → [{address, address_key_identifier, amount, output_position}]
 */
export function recipientsOf(database, ids, key) {
    if (!ids.length) {
        return Promise.resolve(new Map());
    }
    return eachShard(database, repository => Promise.all(chunk(ids).map(part => repository.listTransactionOutputOf(part)))
        .then(lists => [].concat(...lists)))
        .then(rows => {
            const by   = new Map(ids.map(id => [id, []]));
            const seen = new Set();
            rows.sort((a, b) => a.output_position - b.output_position).forEach(o => {
                const at = `${o.transaction_id}:${o.output_position}`;
                if (o.output_position < 0 || o.address_key_identifier === key || seen.has(at) || !by.has(o.transaction_id)) {
                    return;
                }
                seen.add(at);
                by.get(o.transaction_id).push({
                    address               : o.address,
                    address_key_identifier: o.address_key_identifier,
                    amount                : o.amount,
                    output_position       : o.output_position
                });
            });
            return by;
        });
}

// sorted first rows of every shard, merged and cut to the limit
export function mergeSorted(rows, order, limit) {
    const sorted = rows.slice().sort((a, b) => {
        for (const column of order.columns) {
            if (a[column] !== b[column]) {
                return (a[column] < b[column] ? -1 : 1) * (order.desc ? -1 : 1);
            }
        }
        return 0;
    });
    return limit === undefined ? sorted : sorted.slice(0, limit);
}

// get_transaction_extended (with_amount): inputs' amounts, outputs' spenders --

/**
 * adds to a transaction as get_transaction_extended answers it: each input's
 * amount (the output it spends, from any shard; null when not held) and each
 * output's spent_transaction_id (the valid transaction spending it, not a
 * double spend; null when none)
 */
export function withSpendDetail(database, transaction) {
    const inputs  = transaction.transaction_input_list || [];
    const outputs = transaction.transaction_output_list || [];
    return Promise.all([
        outputAmounts(database, inputs.map(i => ({
            transaction_id : i.output_transaction_id,
            output_position: i.output_position
        }))),
        eachShard(database, repository => repository.listTransactionSpender(transaction.transaction_id))
    ]).then(([amounts, spenders]) => {
        inputs.forEach(i => {
            const amount = amounts.get(`${i.output_transaction_id}:${i.output_position}`);
            i.amount     = amount === undefined ? null : amount;
        });
        const valid = new Map();
        spenders.filter(s => s.transaction_status !== 3 && s.status !== 3 && !s.is_double_spend)
                .sort((a, b) => (a.transaction_id < b.transaction_id ? -1 : 1))
                .forEach(s => valid.has(s.output_position) || valid.set(s.output_position, s.transaction_id));
        outputs.forEach(o => o.spent_transaction_id = valid.get(o.output_position) || null);
        return transaction;
    });
}

// list_wallet_transaction_page (with_amount): what each moved to and from ----

/**
 * adds to a page of a wallet's transactions: amount_received (its outputs to
 * the wallet, the fee left out), amount_spent (the wallet's outputs its
 * inputs spent, from any shard) and is_stable
 */
export function withWalletAmounts(database, rows, key) {
    const ids = [...new Set(rows.map(r => r.transaction_id))];
    if (!ids.length) {
        return Promise.resolve(rows);
    }
    const read = method => eachShard(database, repository => Promise.all(chunk(ids).map(part => repository[method](part, key)))
        .then(lists => [].concat(...lists)));
    return Promise.all([read('listTransactionOutputOf'), read('listTransactionInputOf'), read('listTransactionHeaderOf')])
                  .then(([outputs, inputs, headers]) => {
                      const received = new Map(), seenOutput = new Set();
                      outputs.forEach(o => {
                          const at = `${o.transaction_id}:${o.output_position}`;
                          if (o.output_position >= 0 && !seenOutput.has(at)) {
                              seenOutput.add(at);
                              received.set(o.transaction_id, (received.get(o.transaction_id) || 0) + o.amount);
                          }
                      });
                      const seenInput = new Set();
                      const spending  = inputs.filter(i => !seenInput.has(`${i.transaction_id}:${i.input_position}`) && seenInput.add(`${i.transaction_id}:${i.input_position}`));
                      const stable    = new Map();
                      headers.forEach(h => stable.set(h.transaction_id, Math.max(stable.get(h.transaction_id) ?? 0, h.is_stable ? 1 : 0)));
                      return outputAmounts(database, spending.map(i => ({
                          transaction_id : i.output_transaction_id,
                          output_position: i.output_position
                      }))).then(amounts => {
                          const spent = new Map();
                          spending.forEach(i => spent.set(i.transaction_id, (spent.get(i.transaction_id) || 0) + (amounts.get(`${i.output_transaction_id}:${i.output_position}`) || 0)));
                          rows.forEach(r => {
                              r.amount_received = received.get(r.transaction_id) || 0;
                              r.amount_spent    = spent.get(r.transaction_id) || 0;
                              r.is_stable       = stable.has(r.transaction_id) ? stable.get(r.transaction_id) : null;
                          });
                          return rows;
                      });
                  });
}

export const failure = (res, e) => res.send({
    api_status : 'fail',
    api_message: `unexpected generic api error: (${e})`
});

export const badRequest = (res, message) => res.status(400).send({
    api_status : 'fail',
    api_message: message
});
