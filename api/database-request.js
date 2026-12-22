// what the database calls (get_database, switch_database…) share: how a MySQL
// server is named in a request, and how a refusal is answered
import {DatabaseMoveError} from '../database/move/move';
import {failure} from '../core/wallet/ledger-read';

/**
 * the MySQL server a request names: {mysql}, with mysql undefined when none
 * is named, or {error}
 */
export function parseServer(value) {
    let mysql = value;
    if (value === undefined || value === null || value === '') {
        return {};
    }
    if (typeof value === 'string') {
        try {
            mysql = JSON.parse(value);
        }
        catch (e) {
            return {error: 'mysql is not valid json'};
        }
    }
    if (!mysql || typeof mysql !== 'object' || Array.isArray(mysql)) {
        return {error: 'mysql is an object: {host, port, socket, user, password, database, ssl, ssl_ca}'};
    }
    const {host, port, socket, user, password, database, ssl, ssl_ca: sslCa} = mysql;
    for (const [name, text] of Object.entries({host, socket, user, password, database, ssl_ca: sslCa})) {
        if (text !== undefined && text !== null && typeof text !== 'string') {
            return {error: `${name} is text`};
        }
    }
    const number = port === undefined || port === null || port === '' ? undefined : Number(port);
    if (number !== undefined && !(Number.isInteger(number) && number > 0 && number < 65536)) {
        return {error: 'port is a number from 1 to 65535'};
    }
    // the shards and the job engine take their names from it, within MySQL's 64 characters
    if (database && !/^[a-z0-9_]{1,30}$/.test(database)) {
        return {error: 'database is a name of small letters, digits and _ (30 at most)'};
    }
    if (![undefined, null, true, false].includes(ssl)) {
        return {error: 'ssl is true or false'};
    }
    return {
        mysql: {
            host    : host || undefined,
            port    : number,
            socket  : socket || undefined,
            user    : user || undefined,
            password: password === null ? undefined : password,
            database: database || undefined,
            ssl     : ssl === null ? undefined : ssl,
            ssl_ca  : sslCa || undefined
        }
    };
}

/**
 * answers why the node did not do it: a reason for a program, a sentence for
 * the user
 */
export function refused(res, error) {
    if (!(error instanceof DatabaseMoveError)) {
        return failure(res, error);
    }
    res.send({
        api_status : 'fail',
        reason     : error.reason,
        api_message: error.message
    });
}
