import {test, after} from 'node:test';
import assert from 'node:assert';
import fs from 'fs';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import config from '../core/config/config';
import choice, {DatabaseChoice} from '../core/config/database-choice';
import {parseServer} from '../api/database-request';
import databaseMove from '../database/move/move';
import waiting from '../api/waiting';
import walletUtils from '../core/wallet/wallet-utils';

// The database the user chose (core/config/database-choice.js), and what the
// node answers while its MySQL server does not (api/waiting.js). The switch
// itself is tested on both engines in test/engines/move.test.js.

const base  = fs.mkdtempSync(path.join(os.tmpdir(), 'millix-choice-'));
const kept  = {engine: config.DATABASE_ENGINE, connection: {...config.DATABASE_CONNECTION}};
let folders = 0;

function folder() {
    const made = path.join(base, String(++folders));
    fs.mkdirSync(made);
    return made;
}

const mode = file => (fs.statSync(file).mode & 0o777).toString(8);

after(() => {
    config.DATABASE_ENGINE = kept.engine;
    Object.assign(config.DATABASE_CONNECTION, kept.connection);
    fs.rmSync(base, {recursive: true, force: true});
});

test('a first run has not been asked, a node with a ledger or a key needs no asking', () => {
    const fresh = path.join(base, 'fresh');
    assert.deepStrictEqual(new DatabaseChoice().load(fresh).kept, {engine: 'sqlite', asked: false});
    // still to be asked at the next start
    fs.writeFileSync(path.join(fresh, 'node.json'), '{}');
    assert.strictEqual(new DatabaseChoice().load(fresh).kept.asked, false);

    for (const file of ['node.json', config.DATABASE_CONNECTION.FILENAME_MILLIX]) {
        const used = folder();
        fs.writeFileSync(path.join(used, file), '');
        assert.strictEqual(new DatabaseChoice().load(used).kept.asked, true);
        assert.ok(!fs.existsSync(path.join(used, 'database.json')), 'nothing is written for a node that was never switched');
    }
});

test('the MySQL server is kept, its password in a file of its own and nowhere else', () => {
    const place  = folder();
    const chosen = new DatabaseChoice().load(place);
    chosen.setMysql({host: 'db.example', port: 3307, user: 'me', password: 'a secret', database: 'millix_two', socket: undefined, ssl: false});
    chosen.update({engine: 'mysql', asked: true});

    assert.strictEqual(fs.readFileSync(path.join(place, 'database_password'), 'utf8'), 'a secret');
    assert.ok(!fs.readFileSync(path.join(place, 'database.json'), 'utf8').includes('a secret'));
    if (process.platform !== 'win32') {
        assert.strictEqual(mode(path.join(place, 'database_password')), '600');
        assert.strictEqual(mode(path.join(place, 'database.json')), '600');
    }
    assert.deepStrictEqual(fs.readdirSync(place).sort(), ['database.json', 'database_password']);

    new DatabaseChoice().load(place);
    assert.strictEqual(config.DATABASE_ENGINE, 'mysql');
    const {HOST, PORT, USER, DATABASE, SSL, PASSWORD_FILE} = config.DATABASE_CONNECTION;
    assert.deepStrictEqual({HOST, PORT, USER, DATABASE, SSL, PASSWORD_FILE}, {HOST: 'db.example', PORT: 3307, USER: 'me', DATABASE: 'millix_two', SSL: false, PASSWORD_FILE: path.join(place, 'database_password')});
    assert.ok(!JSON.stringify(config).includes('a secret'));

    // the same server without the password again: the one kept stays
    chosen.setMysql({host: 'db.example', port: 3308});
    assert.strictEqual(fs.readFileSync(path.join(place, 'database_password'), 'utf8'), 'a secret');
    assert.deepStrictEqual(chosen.kept.mysql, {host: 'db.example', port: 3308});
});

test('a choice that cannot be read stops the start', () => {
    const place = folder();
    fs.writeFileSync(path.join(place, 'database.json'), '{"engine": "my');
    assert.throws(() => new DatabaseChoice().load(place));
    fs.writeFileSync(path.join(place, 'database.json'), '{"engine": "postgres"}');
    assert.throws(() => new DatabaseChoice().load(place), /names no database engine/);
});

test('a server in a request: read as it is, refused with what is wrong', () => {
    assert.deepStrictEqual(parseServer(undefined), {});
    assert.deepStrictEqual(parseServer(''), {});
    const {mysql} = parseServer(JSON.stringify({host: 'here', port: '3306', user: 'me', password: '', database: ''}));
    assert.deepStrictEqual(JSON.parse(JSON.stringify(mysql)), {host: 'here', port: 3306, user: 'me', password: ''});
    for (const [value, wrong] of [
        ['{', /not valid json/],
        [[], /mysql is an object/],
        [{port: 70000}, /port is a number/],
        [{host: 1}, /host is text/],
        [{database: 'Not `this`'}, /database is a name/],
        [{ssl: 'yes'}, /ssl is true or false/]
    ]) {
        assert.match(parseServer(value).error, wrong);
    }
});

test('while its MySQL server does not answer the node says so to its own user only, and goes on with SQLite when told', async t => {
    const place = folder();
    const paths = {};
    for (const [name, file] of [['NODE_KEY_PATH', 'node.json'], ['NODE_CERTIFICATE_KEY_PATH', 'node_certificate_key.pem'], ['NODE_CERTIFICATE_PATH', 'node_certificate.pem']]) {
        paths[name]  = config[name];
        config[name] = path.join(place, file);
    }
    // a port nobody listens on, for the MySQL server, and one for the API
    const free = () => new Promise(resolve => {
        const server = net.createServer().listen(0, '127.0.0.1', () => {
            const {port} = server.address();
            server.close(() => resolve(port));
        });
    });
    const [gone, port] = [await free(), await free()];
    const api          = {NODE_PORT_API: config.NODE_PORT_API, NODE_BIND_IP: config.NODE_BIND_IP};
    Object.assign(config, {NODE_PORT_API: port, NODE_BIND_IP: '127.0.0.1'});
    t.after(() => Object.assign(config, paths, api));

    const keys      = await walletUtils.loadNodeKeyAndCertificate();
    const nodeID    = walletUtils.getNodeIdFromCertificate(keys.certificate_pem, 'pem');
    const signature = walletUtils.signMessage(keys.node_private_key, nodeID);
    choice.load(place);
    choice.setMysql({host: '127.0.0.1', port: gone, user: 'me', password: 'a secret'});
    choice.update({engine: 'mysql', asked: true});
    choice.apply('mysql');

    const ask = (id, sign = signature, body) => new Promise((resolve, reject) => {
        const request = https.request({host: '127.0.0.1', port, path: `/api/${nodeID}/${sign}/${id}`, method: body ? 'POST' : 'GET', headers: {'content-type': 'application/json'}, rejectUnauthorized: false}, response => {
            let text = '';
            response.on('data', data => text += data);
            response.on('end', () => resolve({status: response.statusCode, text, answer: JSON.parse(text)}));
        });
        request.on('error', reject);
        request.end(body && JSON.stringify(body));
    });

    const opened = waiting.untilAnswered();
    while (!waiting.server?.listening) {
        await new Promise(resolve => setTimeout(resolve, 20));
    }
    const {answer, text} = await ask('VR8QJBuBjjzxKW8d');
    assert.strictEqual(answer.engine, 'mysql');
    assert.strictEqual(answer.waiting.reason, 'unreachable');
    assert.strictEqual(answer.mysql.port, gone);
    assert.ok(!text.includes('a secret'));

    const stranger = walletUtils.signMessage(walletUtils.generateNodeKey().privateKey, nodeID);
    assert.strictEqual((await ask('VR8QJBuBjjzxKW8d', stranger)).status, 401);
    assert.strictEqual((await ask('BuNPbLwE5fIhdfI6', stranger, {p0: 'sqlite'})).status, 401);
    // any other call: not yet
    assert.strictEqual((await ask('rKclyiLtHx0dx55M')).status, 503);

    const moved = await ask('BuNPbLwE5fIhdfI6', signature, {p0: 'mysql', p1: {host: '127.0.0.1', port: gone}});
    assert.deepStrictEqual([moved.answer.api_status, moved.answer.reason], ['fail', 'unreachable']);
    assert.strictEqual((await ask('BuNPbLwE5fIhdfI6', signature, {p0: 'sqlite'})).answer.api_status, 'success');
    await opened;
    assert.strictEqual(config.DATABASE_ENGINE, 'sqlite');
    assert.strictEqual(waiting.state, null);
    assert.strictEqual(waiting.server, null);
    assert.strictEqual(JSON.parse(fs.readFileSync(path.join(place, 'database.json'), 'utf8')).engine, 'sqlite');
    assert.ok(!databaseMove.isMoving);
});
