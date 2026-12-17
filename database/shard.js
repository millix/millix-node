import fs from 'fs';
import config from '../core/config/config';
import console from '../core/console';

import path from 'path';
import {Database} from './database';
import eventBus from '../core/event-bus';
import os from 'os';
import async from 'async';
import _ from 'lodash';
import {Pool} from './pool/pool';
import {createShardPool, mainDatabaseName} from './engine';
import Migration from '../scripts/migration/migration';

export default class Shard {
    constructor(databaseFile, shardID) {
        this.databaseFile = databaseFile;
        this.shardID      = shardID;
        this.repositories = {};
    }

    initialize() {
        if (config.DATABASE_ENGINE === 'sqlite') {
            return this._initializeMillixShardSqlite3()
                       .then(() => this._migrateTables())
                       .then(() => this._attachShardZero())
                       .then(() => this._initializeTables());
        }
        // mysql: the shard is its own database, made from scripts/mysql/
        this.database         = createShardPool(this.databaseFile, this.shardID);
        this.database.shardID = this.shardID;
        return Database.initializeMysqlDatabase(this.database, 'shard')
                       .then(() => new Migration().migrateMysql(this.database, 'shard'))
                       .then(() => this._initializeTables());
    }

    _initializeTables() {
        this.repositories['transaction'] = new (Database.repositoryClass('Transaction'))(this.database);
        if (config.DATABASE_ENGINE !== 'sqlite') {
            // the shard repositories name shard zero by its database where
            // SQLite attaches it as shard_zero
            this.repositories['transaction'].shardZero = this.shardZero;
        }
        return Promise.resolve();
    }

    /**
     * mysql: shard zero's database name, quoted for SQL
     */
    get shardZero() {
        return `\`${mainDatabaseName()}\``;
    }

    getRepository(repositoryName) {
        return this.repositories[repositoryName];
    }

    _migrateTables() {
        const schema                = new (Database.repositoryClass('Schema'))(this.database);
        this.repositories['schema'] = schema;
        console.log('[shard] check schema version');
        let newVersion;
        return new Promise(resolve => {
            schema.getVersion()
                  .then(version => {
                      if (parseInt(version) < parseInt(config.DATABASE_CONNECTION.SCHEMA_VERSION)) {
                          newVersion = parseInt(version) + 1;
                          console.log('[shard] migrating schema from version', version, ' to version ', newVersion);
                          eventBus.emit('wallet_notify_message', {
                              message  : `[database] migrating shard ${this.shardID} from version ${version} to version ${newVersion}`,
                              is_sticky: true,
                              timestamp: Date.now()
                          });
                          return schema.migrate(newVersion, config.DATABASE_CONNECTION.SCRIPT_MIGRATION_SHARD_DIR)
                                       .then(() => {
                                           eventBus.emit('wallet_notify_message', {
                                               message  : `[database] migration completed: version ${newVersion}`,
                                               is_sticky: false,
                                               timestamp: Date.now()
                                           });
                                       })
                                       .then(() => this._migrateTables())
                                       .then(() => resolve());
                      }
                      else {
                          console.log('[shard] current schema version is ', version);
                          resolve();
                      }
                  })
                  .catch((err) => {
                      eventBus.emit('wallet_notify_message', {
                          message  : `[database] shard ${this.shardID} migration error: version ${newVersion}\n(${err.message || err})`,
                          is_sticky: true,
                          timestamp: Date.now()
                      });

                      if (err.message && err.message.startsWith('SQLITE_CORRUPT')) {
                          return Database.deleteCorruptedDatabase(this.databaseFile)
                                         .then(() => this._initializeMillixShardSqlite3())
                                         .then(() => this._migrateTables());
                      }

                      throw Error('[shard] migration ' + err.message);
                  });
        });
    }

    _attachShardZero() {
        if (config.DATABASE_ENGINE !== 'sqlite') {
            // mysql: shard zero is another database on the same server, reached by its name (shardZero)
            return Promise.resolve();
        }
        return new Promise((resolve, reject) => {
            const databaseRootFolder = config.DATABASE_CONNECTION.FOLDER;
            const shardZeroDBPath    = path.join(databaseRootFolder, config.DATABASE_CONNECTION.FILENAME_MILLIX);
            this.database.exec(`ATTACH DATABASE '${shardZeroDBPath}' AS shard_zero`, (err) => {
                if (err) {
                    return reject(err);
                }
                this.database.shardZero = 'shard_zero';
                return resolve();
            });
        });
    }

    _initializeMillixShardSqlite3() {
        this.database         = new Pool(path.dirname(this.databaseFile), path.basename(this.databaseFile), config.DATABASE_CONNECTION.SCRIPT_INIT_MILLIX_SHARD);
        this.database.shardID = this.shardID;
        return this.database.initialize();
    }

    checkup() {
        return new Promise(resolve => {
            async.eachSeries(_.keys(this.repositories), (repositoryName, callback) => {
                if (this.repositories[repositoryName].checkup) {
                    this.repositories[repositoryName].checkup().then(() => callback());
                }
                else {
                    callback();
                }
            }, () => resolve());
        });
    }

    close() {
        return new Promise(resolve => {
            this.database.close(err => {
                if (err) {
                    console.error(err.message);
                }
                console.log('[shard] the database connection was closed.');
                resolve();
            });
        });
    }

}
