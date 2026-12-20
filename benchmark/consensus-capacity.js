// node --require ./test/setup.js --test --test-force-exit benchmark/consensus-capacity.js
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {performance} from 'node:perf_hooks';
import config from '../core/config/config';
import console from '../core/console';
import {setupTracked, validationTimings} from '../test/consensus-fixture';

// Two disputed payments exhaust the default pool. Advance only their reply
// deadlines, then let the retained work compete with real foreground reads.
test('ordinary validation during two long disputes', {timeout: 120000}, async t => {
    const depth = 48;
    const count = 24;
    const {consensus, main, payment, refresh, funding, input, request} = await setupTracked(t, {extraPayments: depth + count});
    const previous = config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX;
    t.after(() => config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX = previous);
    let parent = funding;
    for (let i = 0; i < depth; i++) {
        parent = await payment(parent);
    }
    await refresh([input(parent)]);
    const disputed = [await payment(parent), await payment(parent)];
    const ordinary = [];
    for (let i = 0; i < count; i++) {
        const tx = await refresh([input(i ? ordinary[i - 1] : funding, i ? 0 : 1)]);
        await main.setTransactionAsStable(tx.transaction_id);
        await main.setOutputAsStable(tx.transaction_id);
        ordinary.push(tx);
    }

    const log = t.mock.method(console, 'log', () => {});
    const compare = consensus._getValidInputOnDoubleSpend.bind(consensus);
    const runs = t.mock.method(consensus, '_validateTransactionInConsensusRound');
    const samples = new Map([[2, []], [4, []]]);
    for (let round = 0; round < 6; round++) {
        for (const limit of round % 2 ? [4, 2] : [2, 4]) {
            config.CONSENSUS_VALIDATION_PARALLEL_REQUEST_MAX = limit;
            consensus.clearState();
            runs.mock.resetCalls();
            log.mock.resetCalls();
            let release, ready, arrivals = 0;
            const blocked = new Promise(resolve => release = resolve);
            const started = new Promise(resolve => ready = resolve);
            const gate = t.mock.method(consensus, '_getValidInputOnDoubleSpend', async (...args) => {
                if (++arrivals === disputed.length) ready();
                await blocked;
                return compare(...args);
            });
            const deadlines = disputed.map((tx, i) => request(tx, 'slow-' + i));
            await started;
            for (const slot of Object.values(consensus._transactionValidationState)) {
                slot.timestamp -= config.CONSENSUS_VALIDATION_WAIT_TIME_MAX;
            }
            await consensus.doConsensusTransactionValidationWatchDog();
            assert.ok((await Promise.all(deadlines)).every(reply => reply.cause === 'consensus_timeout'));
            const {background} = consensus.getBacklogStats().validator;
            assert.equal(background, Math.min(disputed.length, limit - 1));
            gate.mock.restore();
            const start = performance.now();
            release();
            const width = limit - background;
            for (let i = 0; i < count; i += width) {
                const batch = ordinary.slice(i, i + width);
                const replies = await Promise.all(batch.map((tx, j) => request(tx, 'live-' + j)));
                assert.ok(replies.every(reply => reply.valid));
            }
            const elapsed = performance.now() - start;
            if (round) samples.get(limit).push(elapsed);
            await Promise.all(runs.mock.calls.map(call => call.result));
            const completed = validationTimings(log).filter(item => item.background);
            assert.equal(completed.length, background);
            assert.ok(completed.every(item => item.outcome === 'transaction_double_spend' && item.maxDepth >= depth));
            assert.equal(consensus._validationJobs.size, 0);
        }
    }
    for (const [limit, times] of samples) {
        const medianMs = times.sort((a, b) => a - b)[Math.floor(times.length / 2)];
        t.diagnostic(JSON.stringify({limit, ordinary: count, samples: times.length, medianMs: Math.round(medianMs)}));
    }
});
