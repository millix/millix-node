const sqliteLock = require('./sqlite-lock.cjs');

module.exports = async function runTransaction(database, statements) {
    const run = (sql, parameters = []) => new Promise((resolve, reject) => {
        sqliteLock.execute(database, 'run', sql, parameters, function(error) {
            if (error) {
                reject(error);
            }
            else {
                resolve(this.changes);
            }
        });
    });

    await run('BEGIN IMMEDIATE');
    try {
        const changes = [];
        for (const {sql, parameters} of statements) {
            changes.push(await run(sql, parameters));
        }
        await run('COMMIT');
        return changes;
    }
    catch (error) {
        try {
            await run('ROLLBACK');
        }
        catch (rollbackError) {
            throw new AggregateError([error, rollbackError], 'Failed to roll back SQLite transaction');
        }
        throw error;
    }
};
