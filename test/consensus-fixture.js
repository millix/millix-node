import {mkdtemp, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {isMysql} from './database';
import {Pool} from '../database/pool/pool';
import {openLedger} from './transaction-ledger';
import {buildTransaction, escrowInput, newKey, now, VERSION, walletAddress} from './helper';
import cache from '../core/cache';
import config from '../core/config/config';
import wallet from '../core/wallet/wallet';
import {WalletTransactionConsensus} from '../core/wallet/wallet-transaction-consensus';
import network from '../net/network';
import peer from '../net/peer';

// Two outputs of the same stable transaction can have different winning spends.
// Each later transaction is signed and stored before setting any local flags.
export async function setup(t, {extraPayments = 0} = {}) {
    const {main, update, openShard} = await openLedger(t);
    const owner = newKey();
    const address = walletAddress(owner);
    const fee = config.TRANSACTION_FEE_PROXY;
    const amount = 2000 + (2 + extraPayments) * fee;
    let date = now() - 45 - extraPayments;
    const sign = (inputList, amounts, version = VERSION.transaction_signed, transactionDate = date++) => buildTransaction({
        inputList,
        outputList: amounts.map(amount => ({...address, amount})),
        signerList: [owner],
        transactionDate,
        version
    });
    // isWalletTransaction false stores it as a transaction of another wallet
    const save = async (transaction, isWalletTransaction = true) => {
        await main.addTransactionFromObject({
            ...structuredClone(transaction),
            transaction_date: new Date(transaction.transaction_date * 1000).toISOString()
        }, isWalletTransaction);
        t.after(() => {
            main.clearTransactionObjectCache(transaction.transaction_id);
            cache.removeCacheItem('validation', transaction.transaction_id);
        });
        return transaction;
    };
    const store = (inputList, amounts, version, transactionDate) => save(sign(inputList, amounts, version, transactionDate));
    const funding = await store([escrowInput(address, 2 * amount + fee, date - 15)], [amount, amount]);
    await main.setTransactionAsStable(funding.transaction_id);
    await main.setOutputAsStable(funding.transaction_id);
    const input = (source, position = 0) => {
        const output = source.transaction_output_list.find(item => item.output_position === position);
        return {
            ...escrowInput(address, output.amount, source.transaction_date, position),
            output_transaction_id: source.transaction_id
        };
    };
    const refresh = (inputs, extra = 0, transactionDate) => {
        const total = inputs.reduce((sum, item) => sum + item.amount, 0);
        return store(inputs, [total - fee + extra], VERSION.transaction_refresh, transactionDate);
    };
    const payment = (source = funding) => {
        const spend = input(source);
        return store([spend], [spend.amount - fee]);
    };
    const markInvalid = async transaction => {
        await main.invalidateTransaction(transaction.transaction_id);
        main.clearTransactionObjectCache(transaction.transaction_id);
    };

    const consensus = new WalletTransactionConsensus();
    consensus.clearState();
    const sockets = new Map();
    t.mock.method(network, 'getWebSocketByID', id => sockets.get(id));
    t.mock.method(wallet, 'requestTransactionFromNetwork', async () => {});
    t.mock.method(peer, 'transactionSyncByWebSocket', async () => {});
    t.mock.method(peer, 'transactionValidationResponse', (message, socket, final) => {
        if (final || message.type === 'node_not_available') {
            socket.resolve(message);
        }
    });
    const request = (transaction, nodeID = 'peer', validator = consensus, version = config.NODE_MILLIX_VERSION) => new Promise(resolve => {
        const ws = {nodeID, connectionID: nodeID, features: {version}, resolve};
        sockets.set(nodeID, ws);
        validator.processTransactionValidationRequest({transaction_id: transaction.transaction_id}, ws);
    });
    return {main, address, funding, input, sign, save, store, refresh, payment, markInvalid, request, consensus, update, openShard};
}

// The in-memory SQLite fixture has no write revisions. Use the node's pool
// and worker boundary for the tests that require a known quiet interval.
export async function setupTracked(t, options) {
    const fixture = await setup(t, options);
    if (isMysql) {
        return fixture;
    }
    const {main} = fixture;
    const dir = await mkdtemp(path.join(os.tmpdir(), 'millix-validation-'));
    const pool = new Pool(dir, 'root.sqlite', null, 2);
    t.after(async () => {
        await promisify(pool.close).call(pool);
        await rm(dir, {recursive: true, force: true});
    });
    await promisify(main.database.run).call(main.database, 'VACUUM INTO ?', [path.join(dir, 'root.sqlite')]);
    pool.shardID = main.database.shardID;
    await pool.initialize();
    main.database = main.addressRepository.database = pool;
    return {...fixture, update: (sql, id) => promisify(pool.run).call(pool, sql, [id])};
}

// A failed spend with two children. For a double spend, an earlier winner
// also spends the second output of the stable funding transaction.
export async function failedFundingChildren(t, cause) {
    const fixture = await setupTracked(t);
    const {funding, input, store, payment, refresh} = fixture;
    const source = input(funding);
    const winner = cause === 'transaction_double_spend' && await refresh([source, input(funding, 1)]);
    const amount = (source.amount - config.TRANSACTION_FEE_PROXY) / 2;
    const failed = await store([source], [amount, amount + (winner ? 0 : 1)]);
    const first = await payment(failed);
    const second = await refresh([input(failed, 1)]);
    return {...fixture, failed, winner, first, second};
}

// Keep the ledger, but replace the validator and its in-memory caches. Writes
// in the callback happen while the proof database is completely closed.
export async function useDiskProofs(t, validator) {
    const folder = await mkdtemp(path.join(os.tmpdir(), 'millix-proofs-'));
    t.after(async () => {
        await validator.stop();
        await rm(folder, {recursive: true, force: true});
    });
    await validator._openValidationProofStore(folder);
    return async whileStopped => {
        await validator.stop();
        await whileStopped?.();
        validator = new WalletTransactionConsensus();
        validator.clearState();
        await validator._openValidationProofStore(folder);
        return validator;
    };
}

export function validationTimings(log) {
    return log.mock.calls.filter(call => call.arguments[0].endsWith('] validation timing'))
        .map(call => JSON.parse(call.arguments[2]));
}
