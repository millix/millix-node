// MySQL's cache, innodb_buffer_pool_size: what it is, what the node
// recommends and why, and a change made only when the user asks through the
// node API (get_database_cache, set_database_cache). The setting is for the
// whole MySQL server, shared by every database on it, so the node never
// changes it by itself: not at install, not at start, not on a timer.
import os from 'os';
import {mainDatabaseName} from '../engine';

const GB = 1024 * 1024 * 1024;

// what the Tangled browser beside the node needs, on top of the node's own
// memory
export const BROWSER_MEMORY = 4 * GB;

// MySQL refuses SET PERSIST to a user without SYSTEM_VARIABLES_ADMIN (or
// SUPER): ER_SPECIFIC_ACCESS_DENIED_ERROR, ER_DBACCESS_DENIED_ERROR,
// ER_ACCESS_DENIED_ERROR
const ACCESS_DENIED = new Set(['ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_ERROR']);

export const REFUSED_MESSAGE = 'The node\'s MySQL user may not change MySQL\'s cache (it needs the SYSTEM_VARIABLES_ADMIN privilege), so nothing was changed.';

export const gigabytes = bytes => `${(Math.round(bytes / GB * 10) / 10).toString()} GB`;

/**
 * the MySQL databases holding the node's ledger: the main one and every
 * shard's
 */
export function ledgerDatabaseNames(database) {
    const names = new Set([mainDatabaseName()]);
    Object.values(database.shards || {}).forEach(shard => {
        if (shard && shard.database && shard.database.databaseName) {
            names.add(shard.database.databaseName);
        }
    });
    return [...names];
}

/**
 * whether MySQL runs on this machine, whose memory the node can see
 */
export function isLocalServer(connection) {
    return !!connection.SOCKET_PATH || ['127.0.0.1', 'localhost', '::1'].includes(connection.HOST);
}

/**
 * the cache now, the size the pool is made in (its chunk size) and
 * the ledger's size on disk (its tables' data and indexes) in the databases
 * named
 */
export function readBufferPool(pool, databaseNames) {
    return pool.transaction(async(session) => {
        // the table sizes as they are now, not as MySQL last cached them
        await session.query('SET SESSION information_schema_stats_expiry = 0');
        const [variables] = await session.query('SELECT @@GLOBAL.innodb_buffer_pool_size AS size, @@GLOBAL.innodb_buffer_pool_chunk_size AS chunk');
        const [ledger]    = await session.query('SELECT COALESCE(SUM(data_length + index_length), 0) AS size FROM information_schema.TABLES WHERE table_schema IN (?)', [databaseNames]);
        await session.query('SET SESSION information_schema_stats_expiry = DEFAULT');
        return {
            size      : Number(variables.size),
            unit      : Number(variables.chunk),
            ledgerSize: Number(ledger.size)
        };
    });
}

/**
 * the recommendation (Keel's rule): about half of the memory left after what
 * the browser and the node need, never more than the ledger's size, in whole
 * units of the pool (at least one). memoryTotal null: MySQL is on another
 * machine, whose memory the node cannot see.
 */
export function recommend({size, unit, ledgerSize, memoryTotal, memoryReserved}) {
    const server = 'The setting is for the whole MySQL server, shared by every database on it.';
    if (memoryTotal === null) {
        return {
            recommended: null,
            change     : false,
            reason     : `MySQL runs on another machine, whose memory the node cannot see, so it recommends no size. MySQL keeps ${gigabytes(size)} of data in memory and the ledger is ${gigabytes(ledgerSize)} on disk. ${server}`
        };
    }
    const left        = Math.max(memoryTotal - memoryReserved, 0);
    const half        = left / 2;
    const target      = Math.min(half, ledgerSize);
    const recommended = Math.max(Math.floor(target / unit), 1) * unit;
    const change      = recommended > size;
    let reason;
    if (size >= ledgerSize) {
        reason = `MySQL keeps up to ${gigabytes(size)} in memory and the whole ledger is ${gigabytes(ledgerSize)}, so it already fits; no change helps.`;
    }
    else if (!change) {
        reason = `MySQL keeps ${gigabytes(size)} of the ${gigabytes(ledgerSize)} ledger in memory. This machine has ${gigabytes(memoryTotal)}; after about ${gigabytes(memoryReserved)} for the browser and the node, half of what is left is ${gigabytes(half)}, so the cache is already as large as it should be.`;
    }
    else if (target === ledgerSize) {
        reason = `MySQL keeps ${gigabytes(size)} of the ${gigabytes(ledgerSize)} ledger in memory, so some reads go to the disk. This machine has room for the whole ledger: ${gigabytes(recommended)} keeps all of it in memory.`;
    }
    else {
        reason = `MySQL keeps ${gigabytes(size)} of the ${gigabytes(ledgerSize)} ledger in memory, so most reads go to the disk. This machine has ${gigabytes(memoryTotal)}; after about ${gigabytes(memoryReserved)} for the browser and the node, half of what is left is ${gigabytes(recommended)}.`;
    }
    return {
        recommended,
        change,
        reason: `${reason} ${server}`
    };
}

/**
 * the get_database_cache answer on mysql
 */
export async function describeBufferPool(database, connection) {
    const read           = await readBufferPool(database.databaseMillix, ledgerDatabaseNames(database));
    const local          = isLocalServer(connection);
    const memoryTotal    = local ? os.totalmem() : null;
    const memoryReserved = BROWSER_MEMORY + process.memoryUsage().rss;
    const advice         = recommend({
        ...read,
        memoryTotal,
        memoryReserved
    });
    return {
        engine                      : 'mysql',
        innodb_buffer_pool_size     : read.size,
        buffer_pool_unit            : read.unit,
        memory_total                : memoryTotal,
        memory_reserved             : memoryReserved,
        ledger_size                 : read.ledgerSize,
        recommended_buffer_pool_size: advice.recommended,
        change_recommended          : advice.change,
        reason                      : advice.reason
    };
}

/**
 * SET PERSIST innodb_buffer_pool_size: live, with no restart, and kept across
 * restarts. resolves the size MySQL took (it rounds to whole chunks), or
 * {refused} when the node's MySQL user may not change it
 */
export async function setBufferPool(pool, bytes) {
    try {
        await pool.query('SET PERSIST innodb_buffer_pool_size = ?', [bytes]);
    }
    catch (e) {
        if (ACCESS_DENIED.has(e.code)) {
            return {refused: REFUSED_MESSAGE};
        }
        throw e;
    }
    const [row] = await pool.query('SELECT @@GLOBAL.innodb_buffer_pool_size AS size');
    return {size: Number(row.size)};
}
