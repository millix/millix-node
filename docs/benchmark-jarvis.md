# SQLite and MySQL on a real ledger (Jarvis, Dec 9–10 2026)

These are the same node methods, timed on the same machine on a real node's ledger: once on a SQLite copy of its
files and once on that copy moved into MySQL with `scripts/mysql/import-sqlite.js`. The program is
`benchmark/engines.js`. Only the copies were read and written; the node itself kept running throughout.

## The machine
- Apple M4, 10 cores, 24 GB, macOS 26.5, Node v24.22.1.
- MySQL Community Server 8.4.9 (arm64): `innodb_buffer_pool_size=6G`, `max_connections=300`, TCP 127.0.0.1:33306.
- Every copy and the MySQL data folder sit on an external SSD (Samsung Extreme, exFAT, 1 MB clusters).
  exFAT takes no Unix sockets and no symlinks, so MySQL's socket is in /tmp and the clients use TCP. The 1 MB clusters
  make `node_modules` take 24 GB on that disk.
- The live node (and its own programs) ran on the same machine throughout, with 70–75 peers.
- Every benchmark process ran under `nice -n 10`.

## The copies
- SQLite: `VACUUM INTO` of the live node's files.
  - millix.sqlite: 1 s.
  - The shard: 6,575 s (1 h 50 m), 134.2 GB.
  - Ledger schema version 29.
- The copy's `shard` and `config` rows still name the source node's folder (schema_path, key and job file paths).
  They were pointed into the copy before the SQLite run, and `engines.js` now refuses to start while any of them lies
  outside `--folder`. It prints every SQLite file it opens (the node's pools and sqlite3 in its own thread) and refuses
  any outside the copy.
  - The first SQLite run, before that check, read the source node's shard and not the copy. Its figures are discarded:
    they disagreed with MySQL on balance, unspent and the newest-20 list.
  - On MySQL the shard row's path is never opened: a shard is the database named from its id, made by the import from
    the copy's own shard file.
- MySQL: `import-sqlite.js --folder <copy>` into `millix_bench` and `millix_bench_shard_b0d2a2ec84ab87a50b1e5063`.
  - 187,107,986 rows, every table's count equal on both sides.
  - Old order (indexes made before the copy, updated row by row): 7,817 rows/s at the start and 3,560 rows/s on
    average. It had copied 45.3 M rows after 3 h 32 m when it was stopped.
  - Current order (tables with their keys only, then procedures and indexes once): 26,415 s (7 h 20 m) in all.
    That is 19,846 s copying (9,430 rows/s on average), then 6,565 s making the shard's indexes and 4 s for the main
    database's.

| shard table | rows (SQLite = MySQL) |
|---|---|
| transaction | 12,692,135 |
| transaction_input | 59,270,401 |
| transaction_output | 65,221,589 |
| transaction_output_attribute | 18,046,289 |
| transaction_parent | 18,976,902 |
| transaction_signature | 12,703,493 |

Main database: address 26,110; address_attribute 65,975; keychain 50,000; keychain_address 50,005; node 402;
node_attribute 3,906; transaction 30 (and 29 smaller tables, every count equal).

## The calls
The arguments were picked at random from the SQLite copy (seed 1, 220 each), the same picks for both engines.
- transaction: getTransaction(id).
- balance: a wallet's stable balance over every shard (getWalletBalance).
- unspent: a wallet's spendable outputs (getFreeOutput).
- list_first: the newest 20 with detail (listTransactionFiltered).
- list_deep: the 20 at or before a picked transaction's date.
- address: a signer's public key (getAddressBaseAttribute).
- store: a fixture transaction stored (addTransactionFromObject; the same 220 on both, written into the copies).

Each method was called 20 times to warm up, then 200 times one after another, timed. The answers are folded into
one digest per method; "same answers" says the two digests are equal.

## Results
- SQLite: Dec 10, 06:24–07:05 EST.
- MySQL: Dec 9, 21:16–23:26 EST.

| method | sqlite p50 | sqlite p95 | sqlite max | mysql p50 | mysql p95 | mysql max | same answers |
|---|---|---|---|---|---|---|---|
| transaction | 0.73 ms | 0.96 ms | 1.36 ms | 1.14 ms | 1.51 ms | 1.78 ms | yes |
| balance | 12.29 ms | 41133.46 ms | 42809.13 ms | 14.98 ms | 29251.86 ms | 30673.05 ms | yes |
| unspent | 10.82 ms | 31013.37 ms | 34279.33 ms | 20.72 ms | 16081.29 ms | 27107.49 ms | yes |
| list_first | 0.39 ms | 0.5 ms | 6.13 ms | 0.63 ms | 1.6 ms | 5.07 ms | yes |
| list_deep | 11.1 ms | 13.33 ms | 23.56 ms | 19.61 ms | 22.6 ms | 25.18 ms | yes |
| address | 0.26 ms | 0.51 ms | 0.79 ms | 0.34 ms | 0.42 ms | 0.57 ms | yes |
| store | 16.89 ms | 88.58 ms | 122.68 ms | 14.49 ms | 34.79 ms | 87.26 ms | yes |

- Both engines gave the same answers for every method.
- The p95 of balance and unspent comes from the few picked wallets that hold most of the ledger's outputs. Each of
  their calls reads hundreds of thousands of outputs, on both engines.
