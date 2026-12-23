// The database the user chose for this node, kept in its data folder:
//   database.json      the engine, how to reach the MySQL server, a switch
//                      under way and the copy an earlier switch left
//   database_password  the MySQL password, alone in its file
// Both are readable by the node's own user only (mode 600). The password is
// in no answer, log or command line: what reads it is the file's name
// (DATABASE_CONNECTION.PASSWORD_FILE).
//
// Which engine a start takes: MILLIX_DATABASE_ENGINE or environment.js when
// one of them names it (then nothing here changes it: isFixed), else the kept
// choice, else the build's own (DATABASE_ENGINE_DEFAULT).
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import config, {DATABASE_ENGINE_DEFAULT, DATABASE_ENGINE_LIST, isDatabaseEngineFixed, setDatabaseEngine} from './config';

export const CHOICE_FILE   = 'database.json';
export const PASSWORD_FILE = 'database_password';

// what a kept MySQL server is made of, and the name DATABASE_CONNECTION has for it
const MYSQL_SETTINGS = {
    host    : 'HOST',
    port    : 'PORT',
    socket  : 'SOCKET_PATH',
    user    : 'USER',
    database: 'DATABASE',
    ssl     : 'SSL',
    ssl_ca  : 'SSL_CA'
};

// a file replaced whole: a stop at any moment leaves the old one or the new one
export function writeFileWhole(file, text) {
    const fresh      = `${file}.${crypto.randomBytes(4).toString('hex')}.new`;
    const descriptor = fs.openSync(fresh, 'w', 0o600);
    try {
        fs.writeSync(descriptor, text);
        fs.fsyncSync(descriptor);
    }
    finally {
        fs.closeSync(descriptor);
    }
    fs.renameSync(fresh, file);
}

export class DatabaseChoice {
    constructor() {
        this.folder = null;
        this.kept   = {};
    }

    /**
     * reads the choice kept in the data folder and sets the engine this start
     * runs on. a folder with neither the node's key nor a ledger is a first
     * run: nobody has been asked yet (asked: false).
     */
    load(folder) {
        this.folder = folder;
        const file  = path.join(folder, CHOICE_FILE);
        if (fs.existsSync(file)) {
            // a file that cannot be read stops the start: on a guess the node
            // could open an old copy of the ledger as if it were the ledger
            this.kept = JSON.parse(fs.readFileSync(file, 'utf8'));
            if (!DATABASE_ENGINE_LIST.includes(this.kept.engine)) {
                throw new Error(`${file} names no database engine (${DATABASE_ENGINE_LIST.join(' or ')})`);
            }
        }
        else {
            const isFirstRun = !fs.existsSync(path.join(folder, path.basename(config.NODE_KEY_PATH))) &&
                               !fs.existsSync(path.join(folder, config.DATABASE_CONNECTION.FILENAME_MILLIX));
            this.kept        = {engine: DATABASE_ENGINE_DEFAULT, asked: !isFirstRun};
            if (isFirstRun && !this.isFixed) {
                fs.mkdirSync(folder, {recursive: true});
                this.save();
            }
        }
        if (!this.isFixed) {
            this.apply(this.kept.engine);
        }
        return this;
    }

    get isFixed() {
        return isDatabaseEngineFixed();
    }

    get engine() {
        return config.DATABASE_ENGINE;
    }

    /**
     * sets config to run on an engine as the choice keeps it
     */
    apply(engine) {
        this._set(config, engine, this.kept.mysql);
    }

    /**
     * a DATABASE_CONNECTION of its own for an engine, apart from the one the
     * node runs on: what a switch reads or writes the other engine with
     */
    connection(engine, mysql = this.kept.mysql) {
        const target = {DATABASE_CONNECTION: {...config.DATABASE_CONNECTION}};
        this._set(target, engine, mysql);
        return target.DATABASE_CONNECTION;
    }

    _set(target, engine, mysql) {
        const isKept = engine === 'mysql' && !!mysql;
        if (isKept) {
            for (const [name, key] of Object.entries(MYSQL_SETTINGS)) {
                target.DATABASE_CONNECTION[key] = mysql[name];
            }
            target.DATABASE_CONNECTION.PASSWORD_FILE = this.passwordFile;
        }
        setDatabaseEngine(target, engine);
        if (isKept) {
            // read from its file when a connection is made
            target.DATABASE_CONNECTION.PASSWORD = '';
        }
    }

    get passwordFile() {
        return path.join(this.folder, PASSWORD_FILE);
    }

    /**
     * keeps how to reach the MySQL server. a password left out keeps the one
     * already in its file.
     */
    setMysql({password, ...mysql}) {
        if (password !== undefined) {
            writeFileWhole(this.passwordFile, password);
        }
        this.kept.mysql = {};
        for (const name of Object.keys(MYSQL_SETTINGS)) {
            if (mysql[name] !== undefined && mysql[name] !== null && mysql[name] !== '') {
                this.kept.mysql[name] = mysql[name];
            }
        }
    }

    update(changes) {
        Object.assign(this.kept, changes);
        this.save();
    }

    save() {
        writeFileWhole(path.join(this.folder, CHOICE_FILE), JSON.stringify(this.kept, null, '\t'));
    }
}


export default new DatabaseChoice();
