// The normalization repository's MySQL statements
// (database/repositories/mysql/normalization.js) give the same answer as its
// SQLite ones, on the fixture. Run on the Starlink mini through
// ~/keel/rig/node-mysql.sh node.
// babel and the test configuration, also when run with plain node --test
require('../setup');
const {test, after}       = require('node:test');
const assert              = require('node:assert');
require('../../database/database');
const Normalization       = require('../../database/repositories/normalization').default;
const {equal}             = require('./equal');

// load answers nothing: this, planted by this test only, loads a repository
// emptied first and answers what it then holds
Normalization.prototype.selfTestLoad = function() {
    this.entries = {};
    this.types   = {};
    return this.load().then(() => ({
        entries: this.entries,
        types  : this.types
    }));
};

after(() => {
    delete Normalization.prototype.selfTestLoad;
});

test('load holds every normalized name and its id', async(t) => {
    const loaded = await equal('normalization', 'selfTestLoad');
    t.diagnostic(`${Object.keys(loaded.entries).length} names`);
    assert.ok(Object.keys(loaded.entries).length > 0);
    assert.strictEqual(Object.keys(loaded.types).length, Object.keys(loaded.entries).length);
});
