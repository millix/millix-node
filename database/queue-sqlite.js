const async  = require('async');
const sqlite = require('sqlite3');
const uuid   = require('node-uuid');
const fs     = require('fs');

function SqliteStore(opts) {
    opts = opts || {};
    const self = this;
    self._path = opts.path || ':memory:';
    self._tableName = opts.tableName || 'task';
    self.setImmediate = opts.setImmediate || setImmediate;
    self.clearDB = opts.clear;
    self.ready = new Promise(resolve => self._markReady = resolve);
}

SqliteStore.prototype.connect = function (cb) {
    const self = this;
    if (self._closed) return;
    self._db = new sqlite.Database(self._path, function (err) {
        if (self._closed) return;
        if (err) return cb(err);
        self._db.exec(`
      CREATE TABLE IF NOT EXISTS ${self._tableName} (id TEXT UNIQUE, lock TEXT, task TEXT, priority NUMERIC, added INTEGER PRIMARY KEY AUTOINCREMENT);
      CREATE INDEX IF NOT EXISTS priorityIndex ON ${self._tableName} (lock, priority desc, added);
      ${ self.clearDB ? `DELETE FROM ${self._tableName};` : ""}
      PRAGMA synchronous=OFF;
      PRAGMA journal_mode=MEMORY;
      PRAGMA temp_store=MEMORY;
      `, function (err) {
            if (self._closed) return;
            if (err) return cb(err);
            self._db.get(`SELECT COUNT (*) FROM ${self._tableName} WHERE lock = ""`, function (err, results) {
                if (self._closed) return;
                if (err) return cb(err);
                self._opened = true;
                self._markReady(true);
                cb(null, results['COUNT (*)']);
            });
        });
    });

    self._putCargo = new async.cargo(function (tasks, cb) {
        tasks = tasks.filter((task) => task !== 'dummy');
        if (!tasks.length) return cb();
        self._db.run('BEGIN', function () {
            tasks.forEach(function (task) {
                // TODO: Optimize (take out self._tableName evaluation)
                self._db.run(`INSERT OR REPLACE INTO ${self._tableName} (id, task, priority, lock) VALUES (?, ?, ?, ?)`, [task.taskId, task.serializedTask, task.priority, '']);
            })
            self._db.run('COMMIT', cb);
        });
    }, 3000);
};

SqliteStore.prototype._afterWritten = function (cb) {
    this._putCargo.push('dummy', function () {
        cb();
    });
}

SqliteStore.prototype.getTask = function (taskId, cb) {
    const self = this;
    self._afterWritten(function () {
        self._db.all(`SELECT * FROM ${self._tableName} WHERE id = ? AND lock = ?`, [taskId, ''], function (err, rows) {
            if (err) return cb(err);
            if (!rows.length) return cb();
            const row = rows[0];
            let savedTask;
            try {
                savedTask = JSON.parse(row.task);
            } catch (e) {
                return cb('failed_to_deserialize_task');
            }
            cb(null, savedTask);
        });
    });
};

SqliteStore.prototype.getAll = function (cb) {
    const self = this;
    self._afterWritten(function () {
        self._db.all(`SELECT * FROM ${self._tableName}`, function (err, rows) {
            if (err) return cb(err);
            cb(null, rows);
        });
    });
};

SqliteStore.prototype.deleteTask = function (taskId, cb) {
    const self = this;
    self._afterWritten(function () {
        self._db.run(`DELETE FROM ${self._tableName} WHERE id = ?`, [taskId], cb);
    });
};


// TODO: Put a cargo in front of this.
SqliteStore.prototype.putTask = function (taskId, task, priority, cb) {
    const self = this;
    let serializedTask;
    try {
        serializedTask = JSON.stringify(task);
    } catch (e) {
        return cb('failed_to_serialize_task');
    }
    self._putCargo.push({
        taskId,
        serializedTask,
        priority
    });
    self.setImmediate(cb);
};

// Callers serialize queue admission around this statement so the consumer's
// in-memory length can be updated by the number SQLite actually inserted.
SqliteStore.prototype.putTasksIfAbsent = function (tasks, cb) {
    if (tasks.length === 0) return cb(null, 0);
    this._afterWritten(() => {
        const values = tasks.map(() => "(?, '', ?, ?)").join(', ');
        const parameters = tasks.flatMap(({id, task, priority}) => [id, JSON.stringify(task), priority]);
        this._db.serialize(() => {
            this._db.run(`INSERT INTO ${this._tableName} (id, lock, task, priority) VALUES ${values} ON CONFLICT(id) DO NOTHING`,
                parameters, function (err) {
                    cb(err, err ? 0 : this.changes);
                });
        });
    });
};

SqliteStore.prototype.getExistingTaskIDs = function (ids, cb) {
    if (ids.length === 0) return cb(null, []);
    this._afterWritten(() => {
        const parameters = ids.map(() => '?').join(', ');
        this._db.all(`SELECT id FROM ${this._tableName} WHERE id IN (${parameters})`, ids, cb);
    });
};

SqliteStore.prototype.getLock = function (lockId, cb) {
    if (!lockId) return cb(null, {});
    const self = this;
    self._afterWritten(function () {
        self._db.all(`SELECT id, task FROM ${self._tableName} WHERE lock = ?`, [lockId], function (err, rows) {
            if (err) return cb(err);
            const tasks = {};
            rows.forEach(function (row) {
                tasks[row.id] = JSON.parse(row.task);
            });
            cb(null, tasks);
        });
    });
};


SqliteStore.prototype.getRunningTasks = function (cb) {
    const self = this;
    self._db.all(`SELECT * FROM ${self._tableName} WHERE NOT lock = ?`, [''], function (err, rows) {

        if (err && err.code === 'SQLITE_CORRUPT') {
            console.log('[queue-sqlite] reinitialize corrupted queue');
            return fs.unlink(self._path, _ => {
                self.connect(() => cb(err, []));
            });
        }

        if (err) {
            return cb(err);
        }
        const tasks = {};
        rows.forEach(function(row) {
            if (!row.lock) {
                return;
            }
            tasks[row.lock]         = tasks[row.lock] || [];
            tasks[row.lock][row.id] = JSON.parse(row.task);
        });
        cb(null, tasks);
    });
};

SqliteStore.prototype.releaseLock = function (lockId, cb) {
    const self = this;
    self._db.run(`DELETE FROM ${self._tableName} WHERE lock = ?`, [lockId], cb);
};


SqliteStore.prototype.close = function (cb) {
    this._closed = true;
    this._markReady(false);
    if (!this._db) return cb();
    if (this._opened) return this._afterWritten(() => this._db.close(cb));
    return this._db.close(cb);
};


SqliteStore.prototype.takeFirstN = function (num, cb) {
    const self = this;
    const lockId = uuid.v4();

    self._afterWritten(function () {
        self._db.run(`UPDATE ${self._tableName} SET lock = ? WHERE id IN (SELECT id FROM ${self._tableName} WHERE lock = ? ORDER BY priority DESC, added ASC LIMIT ${num})`, [lockId, ''], function (err, result) {
            if (err) return cb(err);
            cb(null, this.changes ? lockId : '');
        });
    });
};

SqliteStore.prototype.takeLastN = function (num, cb) {
    const self = this;
    const lockId = uuid.v4();
    self._afterWritten(function () {
        self._db.run(`UPDATE ${self._tableName} SET lock = ? WHERE id IN (SELECT id FROM ${self._tableName} WHERE lock = ? ORDER BY priority DESC, added DESC LIMIT ${num})`, [lockId, ''], function (err, result) {
            if (err) return cb(err);
            cb(null, this.changes ? lockId : '');
        });
    });
};

module.exports = SqliteStore;
