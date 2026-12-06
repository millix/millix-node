import console from '../core/console';

/**
 * a rejection reason as words, for an api answer.
 * - an Error, or an object with a message (the database pool answers
 *   {error: 'database_closed', message: 'database closed'}): its message,
 *   with its name in front when it says more than "Error" (TypeError: ...).
 *   sqlite errors cross the database worker as plain Errors whose message
 *   holds the code: "SQLITE_BUSY: database is locked"
 * - a string: as it is
 * - nothing (a bare reject()): "no reason given", never "undefined"
 * @param reason
 * @returns {string}
 */
export function describeError(reason) {
    if (reason === undefined || reason === null) {
        return 'no reason given';
    }
    if (typeof reason === 'string') {
        return reason || 'no reason given';
    }
    if (typeof reason === 'object' && typeof reason.message === 'string' && reason.message) {
        const name = typeof reason.name === 'string' && reason.name !== 'Error' ? reason.name : '';
        return name && !reason.message.startsWith(name) ? `${name}: ${reason.message}` : reason.message;
    }
    if (reason instanceof Error) {
        return reason.name || 'Error';
    }
    try {
        const text = JSON.stringify(reason);
        return text === undefined ? String(reason) : text;
    }
    catch (e) {
        return String(reason);
    }
}

/**
 * answers an api request that failed: {api_status: 'fail', api_message:
 * '<what>: <reason>'}, and logs the reason (with its stack) in the node's log.
 * a request already answered is not answered again.
 * @param res
 * @param what what failed, e.g. "could not check the node identity"
 * @param reason the rejection reason or the error thrown
 */
export function sendApiError(res, what, reason) {
    console.log(`[api] ${what}:`, reason);
    if (res.headersSent) {
        return;
    }
    res.send({
        api_status : 'fail',
        api_message: `${what}: ${describeError(reason)}`
    });
}
