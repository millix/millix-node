import {test} from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import _ from 'lodash';
import {isMysql} from './database';
import {setup} from './consensus-fixture';
import {SHARD_ID, spendRules, VERSION} from './helper';
import config from '../core/config/config';
import console from '../core/console';
import ledgerAudit, {LedgerAudit} from '../core/wallet/ledger-audit';
import walletTransactionConsensus from '../core/wallet/wallet-transaction-consensus';
import auditReportAPI from '../api/BNb06JCMW8nAfcHU/index';

// Two spends of the first output of the fixture's funding, both final: the
// trace a late double spend leaves. A third and a fourth spend of it are no
// longer final (a double spend, an invalid one), and the second output has
// a single final spend. conflict: the output as a page lists it; planned: as
// a plan lists it, without the spends not final dated after the final ones.
async function doubleFinalized(t) {
    const fixture = await setup(t);
    const {main, funding, input, payment, refresh, store, markInvalid, consensus} = fixture;
    const first = await payment();
    const second = await refresh([input(funding)]);
    const loser = await store([input(funding)], [100]);
    const invalid = await store([input(funding)], [200]);
    const sibling = await refresh([input(funding, 1)]);
    for (const transaction of [first, second, sibling]) {
        await consensus._persistValid(transaction.transaction_id, transaction);
    }
    assert.ok(await main.updateTransactionAsDoubleSpend(loser.transaction_id, loser.transaction_input_list[0]));
    await markInvalid(invalid);
    const conflict = {
        output_transaction_id: funding.transaction_id,
        output_position      : 0,
        transaction_id_list  : [first.transaction_id, second.transaction_id].sort(),
        contender_id_list    : [loser.transaction_id, invalid.transaction_id].sort()
    };
    return {...fixture, first, second, conflict, planned: {...conflict, contender_id_list: []}};
}

async function allPages(repository, pageSize, withShardZero) {
    const pages = [];
    let cursor = '';
    do {
        const page = await repository.auditSpendPage(cursor, pageSize, withShardZero);
        assert.ok(page.next === null || page.next > cursor);
        pages.push(page);
        cursor = page.next;
    }
    while (cursor !== null);
    return pages;
}

test('an output that two final transactions spend is reported, with the spends no longer final listed apart', async t => {
    const {main, conflict} = await doubleFinalized(t);
    assert.deepEqual(await main.auditSpendPage('', 100), {next: null, conflicts: [conflict], misdated: []});
});

test('an input that claims another date than the output it spends is reported, unless its transaction is invalid', async t => {
    const {main, funding, input, sign, save, markInvalid} = await setup(t);
    const claimed = funding.transaction_date + 1;
    const spent = {...input(funding), output_transaction_date: claimed};
    const payment = await save(sign([spent], [spent.amount - config.TRANSACTION_FEE_PROXY], VERSION.transaction_signed, claimed + 5));
    const rejected = {...input(funding, 1), output_transaction_date: claimed};
    await markInvalid(await save(sign([rejected], [rejected.amount - config.TRANSACTION_FEE_PROXY], VERSION.transaction_signed, claimed + 5)));
    const {misdated} = await main.auditSpendPage('', 100);
    assert.deepEqual(misdated, [{
        transaction_id         : payment.transaction_id,
        output_transaction_id  : funding.transaction_id,
        output_position        : 0,
        output_transaction_date: claimed,
        source_transaction_date: funding.transaction_date
    }]);
});

test('inputs of a transaction dated 1597838399 or earlier, when outputs did not expire, are not checked', async t => {
    const {main, funding, input, sign, save} = await setup(t);
    const claimed = funding.transaction_date + 1;
    const spendAt = async (position, date) => {
        const spent = {...input(funding, position), output_transaction_date: claimed};
        return save(sign([spent], [spent.amount - config.TRANSACTION_FEE_PROXY], VERSION.transaction_signed, date));
    };
    await spendAt(0, 1597838399);
    const checked = await spendAt(1, 1597838400);
    const {misdated} = await main.auditSpendPage('', 100);
    assert.deepEqual(misdated.map(found => found.transaction_id), [checked.transaction_id]);
});

test('pages never split the spenders of one output', async t => {
    const {main, conflict} = await doubleFinalized(t);
    for (const pageSize of [1, 2, 3]) {
        const pages = await allPages(main, pageSize);
        assert.ok(pages.length > 1);
        assert.deepEqual(pages.flatMap(page => page.conflicts), [conflict]);
    }
});

test('a shard that reaches shard zero also checks the spends stored there', {timeout: 30000}, async t => {
    const {main, funding, input, sign, payment, consensus, openShard} = await setup(t);
    const first = await payment();
    await consensus._persistValid(first.transaction_id, first);
    let attach;
    if (!isMysql) {
        // Shard zero is in memory: attach a copy of it, the way a node
        // attaches its main database to every shard.
        const dir = await mkdtemp(path.join(os.tmpdir(), 'millix-audit-'));
        t.after(() => rm(dir, {recursive: true, force: true}));
        const file = path.join(dir, 'zero.sqlite');
        await promisify(main.database.run).call(main.database, 'VACUUM INTO ?', [file]);
        attach = file;
    }
    const shard = await openShard(SHARD_ID);
    const second = sign([input(funding)], [100]);
    await shard.addTransactionFromObject({...structuredClone(second), transaction_date: new Date(second.transaction_date * 1000).toISOString()}, true);
    await shard.setTransactionAsStable(second.transaction_id);
    await shard.setOutputAsStable(second.transaction_id);
    if (attach) {
        await promisify(shard.database.run).call(shard.database, 'ATTACH DATABASE ? AS shard_zero', [attach]);
        shard.database.shardZero = 'shard_zero';
    }

    const conflict = {
        output_transaction_id: funding.transaction_id,
        output_position      : 0,
        transaction_id_list  : [first.transaction_id, second.transaction_id].sort(),
        contender_id_list    : []
    };
    assert.deepEqual((await shard.auditSpendPage('', 100, true)).conflicts, [conflict]);
    assert.deepEqual((await shard.auditSpendPage('', 100, false)).conflicts, []);
    // Shard zero is read through the shard, not on its own.
    assert.deepEqual(new LedgerAudit()._targets().map(target => [target.id, target.withShardZero]), [[SHARD_ID, true]]);
});

test('the job reads a few pages per run and logs its findings and a summary of each pass', async t => {
    const {main, planned, first, second} = await doubleFinalized(t);
    const log = t.mock.method(console, 'log', () => {});
    const audit = new LedgerAudit();
    const passes = () => log.mock.calls.filter(call => call.arguments[0] === '[ledger-audit] pass complete');
    let runs = 0;
    while (!passes().length) {
        await audit._doLedgerAudit({pages: 1, pageSize: 1});
        runs++;
    }
    assert.ok(runs > 1);
    const findings = log.mock.calls.filter(call => call.arguments[0] === '[ledger-audit] output spent by more than one final transaction');
    const found = findings.map(call => JSON.parse(call.arguments[2]));
    assert.deepEqual(found.map(({spender_list, keep, invalidate, ...rest}) => rest), [planned]);
    // both seen in time here: the earliest date is kept
    assert.deepEqual(found.map(({keep, invalidate}) => ({keep, invalidate})), [{keep: first.transaction_id, invalidate: [second.transaction_id]}]);
    const report = audit.getReport()[main.database.shardID];
    assert.equal(report.pages, runs);
    assert.equal(report.conflicts, 1);
    assert.equal(report.undecided, 0);
    assert.equal(report.misdated, 0);
    assert.deepEqual(report.plan_list, found);

    // A failed page is retried by the next run, which then starts the next pass.
    const read = main.auditSpendPage.bind(main);
    const page = t.mock.method(main, 'auditSpendPage', () => Promise.reject(new Error('busy')));
    const errors = t.mock.method(console, 'error', () => {});
    await audit._doLedgerAudit({pages: 1, pageSize: 1});
    assert.equal(errors.mock.callCount(), 1);
    page.mock.mockImplementation(read);
    await audit._doLedgerAudit({pages: 1, pageSize: 1});
    assert.deepEqual(page.mock.calls.map(call => call.arguments[0]), ['', '']);
});

// a whole pass of a new audit: the report of the fixture's shard
async function completedPass(main) {
    const audit = new LedgerAudit();
    await audit._doLedgerAudit({pages: 100, pageSize: 100});
    return audit.getReport()[main.database.shardID];
}

test('a doubly spent output comes with the spend to keep, or none when this node saw no spend of it in time', async t => {
    const {main, update, planned: conflict, first, second} = await doubleFinalized(t);
    t.mock.method(console, 'log', () => {});
    const W = config.CONSENSUS_SPEND_SETTLE_WINDOW;
    const seen = (transaction, after) => update(`UPDATE \`transaction\` SET create_date = ${transaction.transaction_date + after} WHERE transaction_id = ?`, transaction.transaction_id);
    assert.ok(first.transaction_date < second.transaction_date);

    // both seen in time: the earliest date
    await seen(first, W);
    await seen(second, 0);
    let report = await completedPass(main);
    const dates = new Map([first, second].map(transaction => [transaction.transaction_id, transaction.transaction_date]));
    assert.deepEqual(report.plan_list, [{
        ...conflict,
        spender_list: conflict.transaction_id_list.map(id => ({
            transaction_id  : id,
            transaction_date: dates.get(id),
            first_seen      : dates.get(id) + (id === first.transaction_id ? W : 0)
        })),
        keep        : first.transaction_id,
        invalidate  : [second.transaction_id]
    }]);

    // the earlier one reached this node late: the one seen in time is kept
    await seen(first, W + 1);
    report = await completedPass(main);
    assert.deepEqual(_.pick(report.plan_list[0], ['keep', 'invalidate']), {keep: second.transaction_id, invalidate: [first.transaction_id]});
    assert.equal(report.undecided, 0);

    // neither in time, as on a node that synced both later: no plan
    await seen(second, W + 1);
    report = await completedPass(main);
    assert.deepEqual(_.pick(report.plan_list[0], ['keep', 'invalidate']), {keep: null, invalidate: []});
    assert.equal(report.conflicts, 1);
    assert.equal(report.undecided, 1);
});

test('get_ledger_audit_report returns the pass under way on each shard, then the last completed one', async t => {
    const {main, first} = await doubleFinalized(t);
    t.mock.method(console, 'log', () => {});
    const shardID = main.database.shardID;
    const ask = () => {
        let body;
        auditReportAPI.handler(null, {query: {}}, {send: answer => body = answer});
        return body;
    };

    await ledgerAudit._doLedgerAudit({pages: 1, pageSize: 1});
    let body = ask();
    assert.equal(body.api_status, 'success');
    assert.equal(body.report[shardID], undefined);
    assert.equal(body.progress[shardID].pages, 1);

    while (!ledgerAudit.getReport()[shardID]) {
        await ledgerAudit._doLedgerAudit({pages: 1, pageSize: 1});
    }
    body = ask();
    assert.equal(body.progress[shardID], undefined);
    assert.equal(body.report[shardID].conflicts, 1);
    assert.equal(body.report[shardID].plan_list[0].keep, first.transaction_id);
});

// One final spend of the funding's first output and an earlier spend of it
// that this node rejected: the Dec 8 trace. On a node that finalized the
// earlier one, the rules rank it first.
async function rejectedEarlier(t) {
    spendRules(t);
    const fixture = await setup(t);
    const {funding, input, refresh, consensus, markInvalid} = fixture;
    const earlier = await refresh([input(funding)]);
    const final = await refresh([input(funding)]);
    await consensus._persistValid(final.transaction_id, final);
    await markInvalid(earlier);
    const output = {output_transaction_id: funding.transaction_id, output_position: 0};
    return {...fixture, earlier, final, output};
}

// the singleton consensus, started as the node starts it, for one test
function startConsensus(t) {
    walletTransactionConsensus.clearState();
    t.after(() => walletTransactionConsensus.clearState());
}

test('a final spend with an earlier spend this node rejected is reported, and the earlier one goes to a peer vote', {timeout: 30000}, async t => {
    const {main, earlier, final, output} = await rejectedEarlier(t);
    t.mock.method(console, 'log', () => {});
    assert.deepEqual((await main.auditSpendPage('', 100)).conflicts, [{
        ...output, transaction_id_list: [final.transaction_id], contender_id_list: [earlier.transaction_id]
    }]);
    startConsensus(t);
    const audit = new LedgerAudit();
    await audit._doLedgerAudit({pages: 100, pageSize: 100});
    const [plan] = audit.getReport()[main.database.shardID].plan_list;
    assert.deepEqual(_.pick(plan, ['keep', 'invalidate', 'contender_id_list']), {
        keep: earlier.transaction_id, invalidate: [final.transaction_id], contender_id_list: [earlier.transaction_id]
    });
    // sent to a peer vote, and back to pending
    const {resolution_list, resolution_queue} = audit.getResolution();
    assert.equal(resolution_queue, 0);
    assert.deepEqual(resolution_list.map(entry => _.pick(entry, ['transaction_id', 'output', 'reason', 'state'])), [{
        transaction_id: earlier.transaction_id, output, reason: 'ledger_audit', state: 'pending'
    }]);
    assert.equal((await main.getTransaction(earlier.transaction_id)).status, 1);
    // the api lists it
    let body;
    auditReportAPI.handler(null, {query: {}}, {send: answer => body = answer});
    assert.equal(body.resolution_list[0].transaction_id, earlier.transaction_id);
});

test('two final spends: the earliest goes to a peer vote', async t => {
    const {main, first, conflict} = await doubleFinalized(t);
    t.mock.method(console, 'log', () => {});
    startConsensus(t);
    const resolve = t.mock.method(walletTransactionConsensus, 'resolveOutput', async () => ({winner: first.transaction_id, needed: true, outcome: 'started'}));
    await completedPass(main);
    assert.deepEqual(resolve.mock.calls.map(call => [call.arguments[0], call.arguments[1].reason]), [[_.pick(conflict, ['output_transaction_id', 'output_position']), 'ledger_audit']]);
});

test('an output waits in the queue while the votes under way are at the cap, and none is queued with LEDGER_AUDIT_RESOLVE off', async t => {
    const {main} = await rejectedEarlier(t);
    t.mock.method(console, 'log', () => {});
    startConsensus(t);
    const resolve = t.mock.method(walletTransactionConsensus, 'resolveOutput', async () => ({needed: true, outcome: 'busy'}));
    const audit = new LedgerAudit();
    await audit._doLedgerAudit({pages: 100, pageSize: 100});
    assert.equal(audit.getResolution().resolution_queue, 1);
    resolve.mock.mockImplementation(async () => ({needed: true, outcome: 'started'}));
    await audit._resolveQueued();
    assert.equal(audit.getResolution().resolution_queue, 0);
    assert.equal(resolve.mock.callCount(), 2);

    const enabled = config.LEDGER_AUDIT_RESOLVE;
    config.LEDGER_AUDIT_RESOLVE = false;
    t.after(() => config.LEDGER_AUDIT_RESOLVE = enabled);
    const reportOnly = new LedgerAudit();
    await reportOnly._doLedgerAudit({pages: 100, pageSize: 100});
    assert.equal(reportOnly.getReport()[main.database.shardID].conflicts, 1);
    assert.equal(reportOnly.getResolution().resolution_queue, 0);
    assert.equal(resolve.mock.callCount(), 2);
});
