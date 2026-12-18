// node --require ./test/setup.js --test --test-force-exit benchmark/consensus-rejections.js
// All requests target the same signed payment. The ledger stays open, while
// each disk sample starts a new validator and reopens its private proof store.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {performance} from 'node:perf_hooks';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import {setupTracked, validationTimings} from '../test/consensus-fixture';
import {isMysql} from '../test/database';

const DEPTH = 81;
const SAMPLES = 11;

async function withStore(folder, run) {
    const validator = new WalletTransactionConsensus();
    validator.clearState();
    try {
        await validator._openValidationProofStore(folder);
        assert.ok(validator._proofStore);
        const result = await run(validator);
        await validator._proofStore.drain();
        return result;
    }
    finally {
        await validator.stop();
    }
}

test('SQLite consensus validation of an 81-level rejected funding chain', {timeout: 120000}, async t => {
    assert.ok(!isMysql, 'Set MILLIX_DATABASE_ENGINE=sqlite for this benchmark');
    const {main, consensus, funding, input, refresh, payment, request} = await setupTracked(t, {extraPayments: DEPTH});
    const bad = await refresh([input(funding)], 1);
    let parent = bad;
    for (let i = 1; i < DEPTH; i++) {
        parent = await payment(parent);
    }
    const child = await payment(parent);
    const folder = await mkdtemp(path.join(os.tmpdir(), 'millix-rejections-'));
    t.after(() => rm(folder, {recursive: true, force: true}));
    const log = t.mock.method(console, 'log', () => {});
    const compare = t.mock.method(WalletTransactionConsensus.prototype, '_checkValidationEvidence');
    const sql = t.mock.method(main.database, '_execSQL');
    const expected = await request(parent);
    assert.equal(expected.cause, 'transaction_invalid_amount');
    assert.equal(expected.transaction_id_fail, bad.transaction_id);
    const samples = {cold: [], diskDirect: [], diskParent: [], ramDirect: [], ramParent: []};

    async function measure(validator) {
        for (const spy of [log, compare, sql]) {
            spy.mock.resetCalls();
        }
        const start = performance.now();
        const reply = await request(child, 'peer', validator);
        const elapsedMs = performance.now() - start;
        assert.deepEqual(reply, {...expected, transaction_id: child.transaction_id});
        const [timing] = validationTimings(log);
        const {reads, lookups, inputs, signatures, rechecks, diskProofReads, diskProofHits, diskProofMs, negativeFundingShortcuts} = timing;
        // Walk counters exclude the batched comparisons. Count their full
        // record/probe sets and separately report actual ledger SQL reads.
        const evidence = compare.mock.calls.map(call => call.arguments[1]);
        const evidenceRecords = evidence.reduce((n, item) => n + item.transactions.size, 0);
        const evidenceProbes = evidence.reduce((n, item) => n + item.probes.length, 0);
        const ledgerQueries = sql.mock.calls.filter(call => ['get', 'all'].includes(call.arguments[0])).length;
        return {
            elapsedMs, reads, lookups, inputs, signatures, rechecks, diskProofReads, diskProofHits, diskProofMs,
            negativeFundingShortcuts, evidenceRecords, evidenceProbes, ledgerQueries
        };
    }

    // Exclude setup, store startup, draining writes and two warm-up rounds.
    for (let i = -2; i < SAMPLES; i++) {
        const direct = await mkdtemp(path.join(folder, 'direct-'));
        const ancestor = await mkdtemp(path.join(folder, 'parent-'));
        const cold = await withStore(direct, measure);
        assert.equal(cold.inputs, DEPTH + 1);
        assert.equal(cold.signatures, DEPTH + 1);
        assert.equal(cold.diskProofHits, 0);
        const diskDirect = await withStore(direct, measure);
        await withStore(ancestor, async validator => {
            assert.deepEqual(await request(parent, 'peer', validator), expected);
        });
        const diskParent = await withStore(ancestor, measure);
        for (const result of [diskDirect, diskParent]) {
            assert.ok(result.diskProofReads > 0);
            assert.equal(result.diskProofHits, 1);
            assert.ok(result.evidenceRecords >= DEPTH && result.evidenceProbes >= DEPTH);
            assert.ok(result.ledgerQueries < cold.ledgerQueries);
            assert.ok(result.signatures < cold.signatures && result.inputs < cold.inputs);
        }
        assert.equal(diskDirect.inputs, 0);
        assert.equal(diskParent.inputs, 1);
        assert.equal(diskParent.negativeFundingShortcuts, 1);

        // Keep only the parent decision between samples on the RAM validator.
        consensus._validationResults.delete(child.transaction_id);
        const ramParent = await measure(consensus);
        const ramDirect = await measure(consensus);
        assert.equal(ramParent.negativeFundingShortcuts, 1);
        assert.equal(ramParent.inputs, 1);
        assert.equal(ramDirect.ledgerQueries, 0);
        if (i >= 0) {
            for (const [name, result] of Object.entries({cold, diskDirect, diskParent, ramDirect, ramParent})) {
                samples[name].push(result);
            }
        }
    }

    for (const [name, rows] of Object.entries(samples)) {
        const median = {};
        for (const field of Object.keys(rows[0])) {
            const values = rows.map(row => row[field]).sort((a, b) => a - b);
            median[field] = Number(values[Math.floor(SAMPLES / 2)].toFixed(3));
        }
        t.diagnostic(JSON.stringify({name, samples: SAMPLES, median}));
    }
});
