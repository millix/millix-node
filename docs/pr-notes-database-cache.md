# PR description notes: MySQL's cache (node-141)

MySQL's cache, `innodb_buffer_pool_size`, is set for the whole MySQL server and shared by every database on it. A user may have tuned it for other services, so the node never changes it by itself: not at install, not at start, not on a timer. The node tells what the cache is and what it recommends. It changes the size only when the user asks, through these two endpoints. Both are private: only the node's own identity may call them.

## get_database_cache (`PuzHjB7Dr8pZXVOE`, GET)

No parameters. It only reads.

- On SQLite: `{engine: "sqlite"}` and nothing else.
- On MySQL:
  - `engine`: `"mysql"`
  - `innodb_buffer_pool_size`: the cache now, in bytes
  - `buffer_pool_unit`: `innodb_buffer_pool_chunk_size`. MySQL makes the cache in whole chunks.
  - `memory_total`: this machine's memory. It is `null` when MySQL runs on another machine, whose memory the node cannot see.
  - `memory_reserved`: what the browser and the node need, namely 4 GB for the browser plus the node's own resident memory
  - `ledger_size`: the ledger's data and indexes on disk, from `information_schema.TABLES` with fresh statistics, summed over the main database and every shard database
  - `recommended_buffer_pool_size`: about half of `memory_total − memory_reserved`, never more than `ledger_size`, rounded down to whole chunks, and at least one chunk. It is `null` when MySQL is on another machine.
  - `change_recommended`: true only when the recommendation is larger than the cache now. A server already tuned larger is left alone.
  - `reason`: the recommendation in plain words. It ends with "The setting is for the whole MySQL server, shared by every database on it."

## set_database_cache (`UYB34NHCZfwTzlKF`, POST)

- `p0`: the size in bytes. It is required and must be a whole number of at least 1; otherwise the answer is 400.
- The node runs `SET PERSIST innodb_buffer_pool_size`. The change is live with no restart and is kept across restarts in mysqld-auto.cnf. The answer is `{api_status: "success", engine: "mysql", innodb_buffer_pool_size}`, with the size MySQL took; MySQL 8.4 rounds it to a whole chunk.
- If the node's MySQL user lacks SYSTEM_VARIABLES_ADMIN, the node changes nothing and answers 403 with `api_message`: "The node's MySQL user may not change MySQL's cache (it needs the SYSTEM_VARIABLES_ADMIN privilege), so nothing was changed."
- On SQLite it answers 400 and changes nothing.

## Tests

`test/engines/buffer-pool.test.js` runs on the Starlink mini's test MySQL 8.4 through `~/keel/rig/node-mysql.sh ground "MILLIX_TEST_ADMIN_USER=root node --test --test-force-exit test/engines/buffer-pool.test.js"`. It covers:

- the read
- the recommendation, including Dec 10's case: a 6G cache on a 24 GB machine holding 297 GB
- the get answer on MySQL
- the refusal to the `millix` user, which has no SYSTEM_VARIABLES_ADMIN
- a change made by the server's root, after which the test puts the old size back and runs `RESET PERSIST`
- the bad sizes
- the SQLite answers
