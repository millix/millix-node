import {test} from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {isRunning} from '../database/move/move';

test('a process that has ended is not running, even while the one that started it has not collected it', {skip: process.platform === 'win32'}, async() => {
    // the shell's first process ends at once, and the program that takes the
    // shell's place never asks how it ended
    const parent = spawn('sh', ['-c', 'sleep 0 & echo $!; exec sleep 30'], {stdio: ['ignore', 'pipe', 'ignore']});
    try {
        const pid = Number(String((await once(parent.stdout, 'data'))[0]));
        await new Promise(resolve => setTimeout(resolve, 500));
        assert.doesNotThrow(() => process.kill(pid, 0), 'it is still listed');
        assert.equal(isRunning(pid), false);
        assert.equal(isRunning(parent.pid), true);
    }
    finally {
        parent.kill();
    }
    await once(parent, 'exit');
    assert.equal(isRunning(parent.pid), false);
});
