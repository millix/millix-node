// A payment that already failed a round never goes ahead of one that has not been tried.
// No network, no database: the wallet's pending payments are a list here, read the way the repository reads them.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import console from '../core/console';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';

test('untried payments are picked first, oldest first; set-aside ones only when none is waiting', async t => {
    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    t.mock.method(console, 'log', () => {});
    const pending = [
        {transaction_id: 'old1', transaction_date: 1},
        {transaction_id: 'old2', transaction_date: 2},
        {transaction_id: 'dec1', transaction_date: 10},
        {transaction_id: 'dec2', transaction_date: 11}
    ];
    const reads = [];
    t.mock.method(consensus, '_readWalletTransactions', async (reservations, excluded) => {
        reads.push([...excluded]);
        const rows = pending.filter(p => ![...excluded].includes(p.transaction_id)).sort((a, b) => a.transaction_date - b.transaction_date);
        return rows.slice(0, 1);                                                    // the repository answers the oldest one
    });
    t.mock.method(consensus, '_readPendingTransactionShards', async () => []);      // no other wallet's payments
    const pick = async () => (await consensus._findPendingTransaction(consensus._validationReservations, false))?.[0]?.transaction_id;

    assert.equal(await pick(), 'old1');                                             // nothing tried yet: the oldest, as before
    assert.equal(reads.length, 1);                                                  // and one read, as before

    consensus._setAside('old1', 60 * 1000);
    consensus._setAside('old2', 60 * 1000);
    now += 60 * 1000 + 1;                                                           // their waits are over: before, old1 was next
    assert.equal(await pick(), 'dec1');
    consensus._setAside('dec1', 60 * 1000);
    assert.equal(await pick(), 'dec2');                                             // still an untried one waiting

    consensus._setAside('dec2', 60 * 1000);                                         // none untried left: the set-aside ones, as before
    assert.equal(await pick(), 'old1');                                             // old1 and old2's waits are over, the oldest first
    now += 60 * 1000 + 1;
    consensus._setAside('old1', 60 * 1000);                                         // old1 waits again (two minutes this time)
    assert.equal(await pick(), 'old2');

    pending.push({transaction_id: 'new', transaction_date: 20});                   // one arrives: it goes ahead of every tried one
    assert.equal(await pick(), 'new');
});
