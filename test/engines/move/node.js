// A stand-in for the node around a database switch, in a process of its own
// so that it can be killed: it starts as index.js does (the choice, the end of
// a switch, the database), writes on its ledger while it runs, goes on with
// the switch and ends itself when it is ready.
//   node --require ./test/setup.js test/engines/move/node.js <folder> <folder with the SQLite schema> [switch to] [seed] [while stopped]
import fs from 'fs';
import path from 'path';
import config from '../../../core/config/config';
import choice from '../../../core/config/database-choice';
import move from '../../../database/move/move';
import {NODE, write} from './ledger';

const [folder, schemaFolder, to, seed, whileStopped] = process.argv.slice(2);
const say = (...parts) => process.stdout.write(`${parts.join(' ')}\n`);

(async() => {
    config.DATABASE_CONNECTION.FOLDER = folder;
    move.smallTable                   = Number(process.env.SMALL_TABLE) || 500;
    choice.load(folder);
    const before = config.DATABASE_ENGINE;
    await move.finish();
    say('started on', config.DATABASE_ENGINE);
    if (before !== config.DATABASE_ENGINE) {
        // the first thing after a switch, before anything is written: what the test compares
        await move.opened();
        say('switched');
        process.exit(0);
    }
    if (move.record && move.record.stage === 'failed') {
        say('failed', move.record.reason, move.record.error);
        process.exit(0);
    }
    let over      = false;
    const writing = write(config.DATABASE_ENGINE, folder, schemaFolder, Number(seed) || 1, () => over);
    move.restart  = async() => {
        await move.stop();
        over = true;
        say('writes', await writing);
        move.stopped();
        process.exit(0);
    };
    await move.opened();
    if (to && !move.isMoving) {
        const mysql = process.env.TEST_SERVER ? {...JSON.parse(process.env.TEST_SERVER), password: fs.readFileSync(process.env.TEST_PASSWORD_FILE, 'utf8').trim()} : undefined;
        try {
            await move.start(to, to === 'mysql' ? mysql : undefined, NODE, whileStopped === 'true');
        }
        catch (error) {
            say('refused', error.reason, error.message);
            process.exit(0);
        }
    }
    setInterval(() => {
        if (move.record && move.record.stage === 'failed') {
            say('failed', move.record.reason, move.record.error);
            process.exit(0);
        }
    }, 100);
})().catch(error => {
    say('broke', error.stack);
    process.exit(1);
});
