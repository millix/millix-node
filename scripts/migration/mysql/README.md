# MySQL migrations of the main database

The MySQL schema files (scripts/mysql/schema/) start at version 29. Each new SQLite migration (scripts/migration/schema-update-<N>.sql) gets its MySQL twin here, schema-update-<N>.sql written in MySQL's own words. On MySQL the node runs every schema-update-<N>.sql here above its schema version, in order, once, and writes <N> to schema_information.
