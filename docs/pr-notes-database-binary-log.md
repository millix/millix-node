# PR description notes: MySQL's binary log (node-142)

MySQL keeps a binary log by default. Nothing in the node uses it, and it grows with every write: on Dec 10 it held 62 GB on the benchmark MySQL and 63 GB on the test MySQL. The binary log is a setting of the whole MySQL server, and something else on that server may need it, such as replication or point-in-time restore. So the node never changes it by itself: not at install, not at start, not on a timer. It recommends turning the log off and acts only on the user's choice, through two endpoints. Both are private: only the node's own identity can call them.

## get_database_binary_log (`p9vUMD78z29o6AAX`, GET)

It takes no parameters and changes nothing.

On SQLite it answers `{engine: "sqlite"}` and nothing else.

On MySQL it answers:

- `engine`: `"mysql"`.
- `binary_log`: whether MySQL keeps a binary log.
- `binary_log_size` and `binary_log_file_count`: from `SHOW BINARY LOGS`. Both are `null` when the node's MySQL user lacks REPLICATION CLIENT; the reason then says so in one sentence.
- `binlog_expire_logs_seconds` and `binlog_expire_logs_auto_purge`: how long the files are kept.
- `change_recommended`: true while the log is on.
- `reason`: how much the log holds and for how long, then "Turn it off: nothing in the node uses it, and it grows by every write." It continues with "Turning it off stops anything else on this MySQL that needs it, such as replication or point-in-time restore." and ends with "The setting is for the whole MySQL server, shared by every database on it."

## set_database_binary_log (`o3J1BG29TcfvYj8W`, POST)

It takes one action per call in `p0`. When the node's MySQL user lacks the permission for that action, the endpoint answers 403 with one sentence and changes nothing.

- `turn_off`: MySQL 8.4 turns the binary log off only when it starts. The setting is `--skip-log-bin` or `--disable-log-bin`, so it goes under `[mysqld]` in MySQL's option file. No statement can turn the log off or keep it off: `SET PERSIST_ONLY log_bin = OFF` fails with "Variable 'log_bin' is a non persistent read only variable". The answer is `done: false, restart_needed: true` and the message "MySQL turns its binary log off only when it starts: add skip-log-bin under [mysqld] in MySQL's option file (my.cnf) and restart MySQL. The node does not restart MySQL, so nothing was changed." If the log is already off, the answer is `done: true`.
- `purge`: clears the files the log holds. The file being written can never be cleared, so the node runs `FLUSH BINARY LOGS` and then `PURGE BINARY LOGS TO` the new file. The answer gives the size and file count before and after. This action needs BINLOG_ADMIN.
- `expire` with `p1` in seconds (0 keeps files until they are cleared): runs `SET PERSIST binlog_expire_logs_seconds`. The change is live and kept across restarts. MySQL clears older files when it starts a new file or restarts. The answer gives the value MySQL took. This action needs SYSTEM_VARIABLES_ADMIN.

## Tests

`test/engines/binary-log.test.js` ran on the Starlink mini's test MySQL 8.4 with this command:

```
~/keel/rig/node-mysql.sh ground "MILLIX_TEST_ADMIN_USER=root node --test --test-force-exit test/engines/binary-log.test.js"
```

All 8 tests pass. They cover:

- the read, both as root and as the `millix` user, who may not see the files;
- `turn_off`, including the read-only refusal;
- `purge` and `expire` refused to `millix`;
- `expire` set by root and put back afterwards (the global value is restored and `RESET PERSIST` is run);
- `purge` by root, which cleared the test server's files and left one;
- bad requests;
- SQLite.
