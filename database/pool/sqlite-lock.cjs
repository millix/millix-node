const path = require('path');

// SQLite's busy handler waits for a writer without replaying the statement.
// Some lock conflicts (including SQLITE_LOCKED) bypass it and fail immediately.
const BUSY_TIMEOUT_MS = 1500;
const RETRY_DELAYS_MS = [25, 75];
const RETRY_WINDOW_MS = 250;

function execute(database, method, sql, parameters, callback, prepared) {
    const begin = method === 'run' && sql === 'BEGIN IMMEDIATE';
    const read = (method === 'get' || method === 'all') && /^\s*SELECT\b/i.test(sql);
    const started = Date.now();
    let retries = 0;
    let lockCode;

    function complete(error, data) {
        if (error && prepared) {
            // Release any failed statement before a retry or the next job.
            prepared.get(sql)?.finalize();
            prepared.delete(sql);
        }
        const code = error?.code || error?.message?.split(':', 1)[0];
        if (code === 'SQLITE_BUSY' || code === 'SQLITE_LOCKED') {
            lockCode = code;
            // Retry only before a transaction starts or for a plain read.
            // A full native busy wait already consumes the retry window.
            const delay = RETRY_DELAYS_MS[retries];
            if ((begin || read) && delay !== undefined && Date.now() - started + delay <= RETRY_WINDOW_MS) {
                retries++;
                return setTimeout(attempt, delay);
            }
        }
        if (lockCode) {
            console.warn('[pool-worker] sqlite lock', {
                database : path.basename(database.filename || ''),
                operation: begin ? 'begin' : method,
                code     : lockCode,
                retries,
                elapsedMs: Date.now() - started,
                recovered: !error
            });
        }
        // runTransaction needs the native statement's changes count.
        callback.call(this, error, data);
    }

    function attempt() {
        if (prepared) {
            const statement = prepared.get(sql);
            if (statement) {
                return statement.all(parameters, complete);
            }
            database.prepare(sql, function(error) {
                if (error) {
                    return complete(error);
                }
                prepared.set(sql, this);
                this.all(parameters, complete);
            });
        }
        else if (method === 'exec') {
            database.exec(sql, complete);
        }
        else {
            database[method](sql, parameters, complete);
        }
    }

    attempt();
}

module.exports = {BUSY_TIMEOUT_MS, execute};
