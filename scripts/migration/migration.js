import fs from 'fs';
import path from 'path';
import console from '../../core/console';
import config from '../../core/config/config';
import {Database} from '../../database/database';

// the MySQL version's migrations: only these folders, never SQLite's
export const MYSQL_MIGRATION_DIR       = './scripts/migration/mysql';
export const MYSQL_MIGRATION_SHARD_DIR = './scripts/migration/mysql/shard';

export default class Migration {
    constructor() {
    }

    /**
     * mysql: runs, in order and once, every schema-update-<N>.sql of the
     * main (kind 'main') or shard (kind 'shard') MySQL migration folder above
     * the database's schema version, writing <N> as its version after each.
     * resolves the version the database is at.
     */
    async migrateMysql(pool, kind) {
        const migrationDir = kind === 'shard' ? MYSQL_MIGRATION_SHARD_DIR : MYSQL_MIGRATION_DIR;
        const [row]        = await pool.query('SELECT `value` FROM schema_information WHERE `key` = \'version\'');
        let version        = parseInt(row.value);
        const migrationList = (fs.existsSync(migrationDir) ? fs.readdirSync(migrationDir) : [])
            .map(file => /^schema-update-(\d+)\.sql$/.exec(file))
            .filter(match => match && parseInt(match[1]) > version)
            .map(match => ({
                version: parseInt(match[1]),
                file   : path.join(migrationDir, match[0])
            }))
            .sort((a, b) => a.version - b.version);
        for (const migration of migrationList) {
            console.log(`[database] migrating mysql ${pool.databaseName} from version ${version} to version ${migration.version}`);
            for (const statement of Database.mysqlStatements(fs.readFileSync(migration.file, 'utf8'))) {
                await pool.query(statement);
            }
            await pool.query('UPDATE schema_information SET `value` = ? WHERE `key` = \'version\'', [String(migration.version)]);
            version = migration.version;
        }
        return version;
    }

    runMigrateScript(db, migrationFile, parameters = {}, checkDatabase = false) {
        return new Promise((resolve, reject) => {
            fs.readFile(migrationFile, 'utf8', (err, data) => {
                if (err) {
                    return reject(err);
                }
                data = data.replace(/\?\w+/g, (m) => {
                    let key = m.substring(1);
                    return parameters.hasOwnProperty(key) ? parameters[key] : '';
                });

                db.exec(data, function(err) {
                    if (err) {
                        return reject(err);
                    }

                    // the upkeep after a migration (VACUUM, PRAGMA wal_checkpoint and
                    // optimize) is SQLite's: InnoDB keeps its own pages
                    if (!checkDatabase || config.DATABASE_ENGINE !== 'sqlite') {
                        return resolve();
                    }

                    db.serialize(() => {
                        db.run('VACUUM', err => {
                            if (err) {
                                console.log('[database] vacuum error', err);
                            }
                            else {
                                console.log('[database] vacuum success');
                            }
                        });
                        db.run('PRAGMA wal_checkpoint(TRUNCATE)', err => {
                            if (err) {
                                console.log('[database] wal_checkpoint error', err);
                            }
                            else {
                                console.log('[database] wal_checkpoint success');
                            }
                        });
                        db.run('PRAGMA optimize', err => {
                            if (err) {
                                console.log('[database] optimize error', err);
                            }
                            else {
                                console.log('[database] optimize success');
                            }
                            resolve();
                        });
                    });
                });
            });
        });
    }
}
