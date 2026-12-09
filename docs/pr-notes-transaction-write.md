# PR description notes: transaction-write on MySQL

- develop race: on the SQLite pool, `serialize()` does nothing (database/pool/pool.js), so `resetTransaction` and `deleteTransactions` send their statements to different workers and resolve on the last one; the others can land after the promise resolves, even after the next call.
- The MySQL versions run as one procedure in one transaction and have no such race; the equality tests wait for the SQLite pool to go idle before reading back rows.
- timeoutTransaction stays switched off as on develop (`if (true) //TODO: enable transaction timeout`): the MySQL method sends nothing; transaction_timeout_transaction is written and tested on its own, ready for when the switch comes off.
