import {test} from 'node:test';
import assert from 'node:assert/strict';
import config from '../core/config/config';
import ntp from '../core/ntp';
import {finalConflictPlan, isTimely, rankSpends, settleDelay, spendRulesActive} from '../core/wallet/spend-rules';

const W = config.CONSENSUS_SPEND_SETTLE_WINDOW;
const NOW = 2000000000;

function activate(t, activation) {
    const previous = config.CONSENSUS_SPEND_RULES_ACTIVATION_DATE;
    config.CONSENSUS_SPEND_RULES_ACTIVATION_DATE = activation;
    t.after(() => config.CONSENSUS_SPEND_RULES_ACTIVATION_DATE = previous);
}

// a spend dated `date` (seconds), first seen `seen` seconds later
const spend = (transactionID, date, seen, final = false) => ({transactionID, time: date * 1000, firstSeen: seen === null ? null : date + seen, final});
const ids = order => order && order.map(candidate => candidate.transactionID);

test('the rules are off until an activation date is set, then go by the given time', t => {
    activate(t, null);
    assert.equal(spendRulesActive(), false);
    activate(t, NOW);
    assert.equal(spendRulesActive(NOW * 1000 - 1), false);
    assert.equal(spendRulesActive(NOW * 1000), true);
});

test('the settle delay is thirty seconds before activation and the settle window after', t => {
    activate(t, null);
    assert.equal(settleDelay(), 30);
    activate(t, Math.floor(ntp.now().getTime() / 1000) - 1);
    assert.equal(settleDelay(), W);
});

test('a spend is timely when first seen within the settle window of its date; one not stored is seen now', () => {
    assert.equal(isTimely(NOW * 1000, NOW + W, NOW + 10 * W), true);
    assert.equal(isTimely(NOW * 1000, NOW + W + 1, NOW), false);
    assert.equal(isTimely(NOW * 1000, null, NOW + W), true);
    assert.equal(isTimely(NOW * 1000, null, NOW + W + 1), false);
});

test('a final spend first, then timely spends by date, then late ones', () => {
    const order = rankSpends([
        spend('late-early', NOW - 100, W + 1),
        spend('timely-b', NOW - 50, 1),
        spend('timely-a', NOW - 50, 0),
        spend('timely-earliest', NOW - 60, W),
        spend('final-latest', NOW - 10, W + 50, true)
    ], NOW);
    assert.deepEqual(ids(order), ['final-latest', 'timely-earliest', 'timely-a', 'timely-b', 'late-early']);
});

test('only late spends and none final: no order', () => {
    assert.equal(rankSpends([spend('a', NOW - 100, W + 1), spend('b', NOW - W - 1, null)], NOW), null);
    assert.deepEqual(ids(rankSpends([spend('a', NOW - 100, W + 1), spend('b', NOW - 90, W + 1, true)], NOW)), ['b', 'a']);
});

test('two final spends of one output: keep the one seen in time, earliest date first, and none when neither was', () => {
    // the hidden spend has the earlier date but this node saw it a year late
    assert.deepEqual(finalConflictPlan([spend('hidden', NOW - 400, 365 * 86400, true), spend('spread', NOW - 300, 5, true)], NOW),
        {keep: 'spread', invalidate: ['hidden']});
    // both seen in time: the earliest date, as the rules before activation
    assert.deepEqual(finalConflictPlan([spend('b', NOW - 300, 5, true), spend('a', NOW - 301, 9, true), spend('c', NOW - 299, W + 1, true)], NOW),
        {keep: 'a', invalidate: ['b', 'c']});
    // a node that synced both later cannot tell
    assert.equal(finalConflictPlan([spend('a', NOW - 400, W + 1, true), spend('b', NOW - 300, 86400, true)], NOW), null);
});
