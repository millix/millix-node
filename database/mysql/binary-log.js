// MySQL's binary log: whether it is on, how much it holds, how long its files
// are kept, and the recommendation to turn it off. Nothing in the node uses
// it and it grows by every write. It is for the whole MySQL server, and
// something else on it may need it (replication, point-in-time restore), so
// the node changes it only when the user chooses, through the node API
// (get_database_binary_log, set_database_binary_log): never at install, at
// start or on a timer.
import {gigabytes} from './buffer-pool';

const ACCESS_DENIED = new Set(['ER_SPECIFIC_ACCESS_DENIED_ERROR', 'ER_DBACCESS_DENIED_ERROR', 'ER_ACCESS_DENIED_ERROR', 'ER_TABLEACCESS_DENIED_ERROR']);

const SERVER = 'The setting is for the whole MySQL server, shared by every database on it.';

export const MEANS = 'Turning it off stops anything else on this MySQL that needs it, such as replication or point-in-time restore.';

// MySQL 8.4 turns the binary log off only when it starts (--skip-log-bin or
// --disable-log-bin); log_bin is "a non persistent read only variable", so no
// statement turns it off or keeps it off
export const TURN_OFF_MESSAGE = 'MySQL turns its binary log off only when it starts: add skip-log-bin under [mysqld] in MySQL\'s option file (my.cnf) and restart MySQL. The node does not restart MySQL, so nothing was changed.';

export const REFUSED = {
    files : 'The node\'s MySQL user may not see the binary log\'s files (it needs the REPLICATION CLIENT privilege).',
    purge : 'The node\'s MySQL user may not clear the binary log (it needs the BINLOG_ADMIN privilege), so nothing was changed.',
    expire: 'The node\'s MySQL user may not change how long the binary log is kept (it needs the SYSTEM_VARIABLES_ADMIN privilege), so nothing was changed.'
};

const isDenied = e => ACCESS_DENIED.has(e.code);

const plural = (n, unit) => `${n} ${unit}${n === 1 ? '' : 's'}`;

const days = seconds => seconds >= 86400 ? plural(Math.round(seconds / 86400 * 10) / 10, 'day') : plural(Math.round(seconds / 3600 * 10) / 10, 'hour');

/**
 * the binary log's files: their count and total size, or null when the
 * node's MySQL user may not see them
 */
async function readFiles(pool) {
    try {
        const rows = await pool.query('SHOW BINARY LOGS');
        return {
            count: rows.length,
            size : rows.reduce((n, r) => n + Number(r.File_size), 0),
            names: rows.map(r => r.Log_name)
        };
    }
    catch (e) {
        if (isDenied(e)) {
            return null;
        }
        throw e;
    }
}

/**
 * the get_database_binary_log answer on mysql
 */
export async function describeBinaryLog(pool) {
    const [v]   = await pool.query('SELECT @@GLOBAL.log_bin AS log_bin, @@GLOBAL.binlog_expire_logs_seconds AS expire, @@GLOBAL.binlog_expire_logs_auto_purge AS auto_purge');
    const on    = Number(v.log_bin) === 1;
    const files = on ? await readFiles(pool) : {count: 0, size: 0};
    const kept  = Number(v.expire) > 0 && Number(v.auto_purge) === 1 ? `its files are kept ${days(Number(v.expire))}` : 'its files are kept until cleared';
    let reason;
    if (!on) {
        reason = 'MySQL keeps no binary log; nothing to change.';
    }
    else {
        const holds = files ? `It holds ${gigabytes(files.size)} in ${files.count} files and ${kept}.` : `${REFUSED.files} ${kept[0].toUpperCase()}${kept.slice(1)}.`;
        reason      = `MySQL keeps a binary log. ${holds} Turn it off: nothing in the node uses it, and it grows by every write. ${MEANS} ${SERVER}`;
    }
    return {
        engine                        : 'mysql',
        binary_log                    : on,
        binary_log_size               : files ? files.size : null,
        binary_log_file_count         : files ? files.count : null,
        binlog_expire_logs_seconds    : Number(v.expire),
        binlog_expire_logs_auto_purge : Number(v.auto_purge) === 1,
        change_recommended            : on,
        reason
    };
}

/**
 * turn_off: what MySQL allows. on, it cannot be turned off by a statement:
 * the answer says how and changes nothing
 */
export async function turnOffBinaryLog(pool) {
    const [v] = await pool.query('SELECT @@GLOBAL.log_bin AS log_bin');
    if (Number(v.log_bin) !== 1) {
        return {
            done      : true,
            binary_log: false,
            message   : 'MySQL keeps no binary log already; nothing was changed.'
        };
    }
    return {
        done          : false,
        binary_log    : true,
        restart_needed: true,
        message       : TURN_OFF_MESSAGE
    };
}

/**
 * purge: clears every file the binary log holds. the file being written is
 * never cleared, so a new one is started first and every one before it is
 * cleared. answers the files and size before and after
 */
export async function purgeBinaryLog(pool) {
    const [v] = await pool.query('SELECT @@GLOBAL.log_bin AS log_bin');
    if (Number(v.log_bin) !== 1) {
        return {
            done   : true,
            message: 'MySQL keeps no binary log; nothing to clear.'
        };
    }
    const before = await readFiles(pool);
    if (!before) {
        return {refused: REFUSED.purge};
    }
    try {
        await pool.query('FLUSH BINARY LOGS');
        const now = await readFiles(pool);
        await pool.query('PURGE BINARY LOGS TO ?', [now.names[now.names.length - 1]]);
    }
    catch (e) {
        if (isDenied(e)) {
            return {refused: REFUSED.purge};
        }
        throw e;
    }
    const after = await readFiles(pool);
    return {
        done                         : true,
        binary_log_size_before       : before.size,
        binary_log_file_count_before : before.count,
        binary_log_size              : after.size,
        binary_log_file_count        : after.count,
        message                      : `MySQL cleared ${before.count - after.count + 1} files of the binary log; it now holds ${gigabytes(after.size)} in ${after.count} file${after.count === 1 ? '' : 's'}.`
    };
}

/**
 * expire: how long the binary log's files are kept, SET PERSIST: live and
 * kept across restarts. MySQL clears older files when it starts a new one or
 * restarts. answers the value MySQL took
 */
export async function expireBinaryLog(pool, seconds) {
    try {
        await pool.query('SET PERSIST binlog_expire_logs_seconds = ?', [seconds]);
    }
    catch (e) {
        if (isDenied(e)) {
            return {refused: REFUSED.expire};
        }
        throw e;
    }
    const [v] = await pool.query('SELECT @@GLOBAL.binlog_expire_logs_seconds AS expire');
    return {
        done                      : true,
        binlog_expire_logs_seconds: Number(v.expire),
        message                   : Number(v.expire) > 0 ? `MySQL now keeps the binary log's files ${days(Number(v.expire))}; it clears older ones when it starts a new file or restarts.` : 'MySQL now keeps the binary log\'s files until they are cleared.'
    };
}
