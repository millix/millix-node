# MySQL migrations of each shard database

The shard schema (scripts/mysql/schema/shard.sql) starts at version 29. Each new SQLite shard migration (scripts/migration/shard/schema-update-<N>.sql) gets its MySQL twin here, schema-update-<N>.sql written in MySQL's own words, run once on every shard database above its version.
