// a wallet's free outputs (getFreeOutput's: stable, unspent, valid, not NFT or
// bridge) read in amount order a page at a time, only as far as a spend or an
// aggregation uses them, instead of every one of them each time.
//
// each answers the outputs the wallet's own choice (selectOutputs for a spend,
// the loop in aggregateOutputs for an aggregation) is then made from, and
// that choice is the one it makes from every free output: the outputs left
// unread are outputs it can never take, and none of them changes where its
// search goes. the free outputs, all of them or a part, are handed over in
// one order: by amount, then transaction id, then output position.
import _ from 'lodash';

// the first page, and the most one page grows to (it doubles each page)
export const FREE_OUTPUT_PAGE_FIRST = 128;
export const FREE_OUTPUT_PAGE_MAX   = 8192;

// the order the free outputs are handed over in
export function compareOutput(a, b) {
    return a.amount - b.amount
           || (a.transaction_id < b.transaction_id ? -1 : a.transaction_id > b.transaction_id ? 1 : 0)
           || a.output_position - b.output_position;
}

/**
 * the wallet's free outputs one at a time, smallest or largest first
 * @param readShards (descending, after, limit) => every shard's page of
 * listFreeOutputPage, together
 * @param keep       outputs => those of them the wallet can spend, in the
 * same order (the wallet's spend cache and address information)
 * @param descending largest first
 * @param after      start after this output ({amount, transaction_id,
 * output_position}), or at the first
 * @param limit      the first page's size
 */
export class FreeOutputCursor {
    constructor(readShards, keep, descending, after = null, limit = FREE_OUTPUT_PAGE_FIRST) {
        this.readShards = readShards;
        this.keep       = keep;
        this.descending = descending;
        this.after      = after;
        this.limit      = Math.max(1, Math.min(limit, FREE_OUTPUT_PAGE_MAX));
        this.buffer     = [];
        this.position   = 0;
        this.done       = false;
    }

    async next() {
        while (this.position === this.buffer.length && !this.done) {
            const order = this.descending ? (a, b) => compareOutput(b, a) : compareOutput;
            const rows  = (await this.readShards(this.descending, this.after, this.limit)).sort(order).slice(0, this.limit);
            this.done   = rows.length < this.limit;
            if (rows.length) {
                this.after = _.pick(rows[rows.length - 1], [
                    'amount',
                    'transaction_id',
                    'output_position'
                ]);
            }
            this.limit    = Math.min(this.limit * 2, FREE_OUTPUT_PAGE_MAX);
            this.buffer   = rows.length ? await this.keep(rows) : [];
            this.position = 0;
        }
        return this.position < this.buffer.length ? this.buffer[this.position++] : null;
    }

    // largest first: on past every output of this amount, unread, the next
    // page starting at limit
    skipPast(amount, limit) {
        while (this.position < this.buffer.length && this.buffer[this.position].amount === amount) {
            this.position++;
        }
        if (this.position === this.buffer.length && this.after && this.after.amount === amount) {
            this.after = {
                amount,
                transaction_id : '',
                output_position: -1
            };
            this.limit = Math.max(1, Math.min(limit, FREE_OUTPUT_PAGE_MAX));
        }
    }
}

// the first (or last) count outputs of an amount, in the order they are
// handed over in
async function firstOf(open, amount, count, last = false) {
    const cursor = open(last, {
        amount,
        transaction_id : last ? '~' : '',
        output_position: last ? 0 : -1
    }, count + 1);
    const list   = [];
    let output;
    while (list.length < count && (output = await cursor.next()) && output.amount === amount) {
        list.push(output);
    }
    return list;
}

// the last count outputs above nothing, in the order selectOutputs takes them
// (largest first, of one amount in the order they are handed over in): the
// smallest amounts, of each its last outputs
async function lastOf(open, count) {
    const list = [];
    let after  = {
        amount         : 0,
        transaction_id : '~',
        output_position: 0
    };
    while (list.length < count) {
        const next = await open(false, after, 1).next();
        if (!next) {
            break;
        }
        list.push(...await firstOf(open, next.amount, count - list.length, true));
        after = {
            amount         : next.amount,
            transaction_id : '~',
            output_position: 0
        };
    }
    return list;
}

/**
 * the free outputs selectOutputs (output-selection.js) chooses a spend of
 * amount from. k is the fewest largest outputs that pay it; a combination of
 * k outputs paying it holds only outputs of at least amount less the k - 1
 * largest, and of each such amount at most k, the first of it. so it reads
 * those (of an amount with more, its first k from where that amount starts,
 * the rest unread), the largest output (its address takes the change), and
 * when smaller outputs are left the smallest of them, when none are the last
 * k of the smallest amount (the search may take the last outputs): it then
 * goes the way it goes over every output, step for step. when the k smallest
 * pay it, the search's first step settles it: only the k largest, the k
 * smallest and the largest output are read. when the largest
 * inputMax fall short, it reads on until the amount is reached or the outputs
 * end, the two errors selectOutputs answers.
 * @param open     (descending, after) => a FreeOutputCursor
 * @param amount   what the transaction pays: its outputs and its fee
 * @param inputMax the most inputs a transaction may have
 */
export async function outputsForSpend(open, amount, inputMax) {
    const top  = open(true);
    const read = [];
    let total  = 0;
    let output = null;
    while ((total < amount || read.length === 0) && (output = await top.next())) {
        read.push(output);
        total += output.amount;
    }
    // short, or over the input limit: no other output changes the answer
    if (total < amount || read.length > inputMax) {
        return read.sort(compareOutput);
    }
    const count   = read.length;
    const largest = read[0];
    // the k smallest pay it: the search's first step takes them, or keeps
    // the k largest, and ends. those, and the largest output
    const bottom  = await lastOf(open, count);
    if (_.sum(_.map(bottom, o => o.amount)) >= amount) {
        const boundaryAmount = read[count - 1].amount;
        const above          = read.filter(o => o.amount > boundaryAmount);
        return _.uniqBy([
            largest,
            ...above,
            ...await firstOf(open, boundaryAmount, count - above.length),
            ...bottom
        ], o => `${o.transaction_id}:${o.output_position}`).sort(compareOutput);
    }
    const floor   = amount - (total - read[count - 1].amount);
    const chosen  = [largest];
    let index     = 0;
    const next    = () => index < read.length ? Promise.resolve(read[index++]) : top.next();
    let capped    = null;   // the last amount read with more than k outputs
    output        = await next();
    while (output && output.amount >= floor) {
        const groupAmount = output.amount;
        capped            = null;
        let group         = [];
        while (output && output.amount === groupAmount && group.length <= count) {
            group.push(output);
            output = await next();
        }
        if (output && output.amount === groupAmount) {
            // more than k of this amount: its first k, and on past the rest
            while (index < read.length && read[index].amount === groupAmount) {
                index++;
            }
            if (index === read.length) {
                top.skipPast(groupAmount, count + 2);
            }
            group  = await firstOf(open, groupAmount, count);
            output = await next();
            capped = groupAmount;
        }
        chosen.push(...group.filter(o => compareOutput(o, largest) !== 0));
    }
    if (!(output && output.amount > 0)) {
        // nothing smaller: the search may take the last outputs, the last k
        // of the smallest amount
        if (capped !== null) {
            const taken = new Set(chosen.map(o => `${o.transaction_id}:${o.output_position}`));
            chosen.push(...(await firstOf(open, capped, count, true)).filter(o => !taken.has(`${o.transaction_id}:${o.output_position}`)));
        }
    }
    else {
        // the smallest output above nothing
        const smallest = await open(false, {
            amount         : 0,
            transaction_id : '~',
            output_position: 0
        }).next();
        smallest && chosen.push(smallest);
    }
    return chosen.sort(compareOutput);
}

/**
 * the free outputs aggregateOutputs chooses from: the first count in its
 * order (of the last amount among them, its first ones, from where that
 * amount starts) and enough to tell countMin is reached; smallest first, when
 * those count pay no more than feeProxy, also the larger ones its loop puts in
 * place of the last one, largest first until their total is over feeDefault
 * (the only test that total meets) or they end. largest first, the outputs
 * after the first count are all smaller than the one the loop would put in
 * place of the last.
 * @param open         (descending, after) => a FreeOutputCursor
 * @param count        WALLET_AGGREGATION_TRANSACTION_INPUT_COUNT
 * @param countMin     the fewest outputs that are aggregated
 * @param smallerFirst WALLET_AGGREGATION_CONSUME_SMALLER_FIRST
 * @param feeProxy     TRANSACTION_FEE_PROXY
 * @param feeDefault   TRANSACTION_FEE_DEFAULT
 */
export async function outputsForAggregation(open, {count, countMin, smallerFirst, feeProxy, feeDefault}) {
    const head   = Math.max(count, countMin, 1);
    const cursor = open(!smallerFirst);
    const read   = [];
    let output   = null;
    while (read.length < head && (output = await cursor.next())) {
        read.push(output);
    }
    if (read.length < head) {
        return read.sort(compareOutput);
    }
    if (!smallerFirst) {
        const lastAmount = read[read.length - 1].amount;
        const above      = read.filter(o => o.amount > lastAmount);
        return above.concat(await firstOf(open, lastAmount, head - above.length)).sort(compareOutput);
    }
    const used  = read.slice(0, count);
    const total = _.sum(_.map(used, o => o.amount));
    if (total > feeProxy) {
        return read;
    }
    const boundary = read[read.length - 1];
    const required = feeProxy - (total - used[used.length - 1].amount) + 1;
    const top      = open(true);
    let sum        = total - used[used.length - 1].amount;
    while ((output = await top.next()) && compareOutput(output, boundary) > 0 && output.amount >= required) {
        read.push(output);
        sum += output.amount;
        if (sum > feeDefault) {
            break;
        }
    }
    return read.sort(compareOutput);
}

/**
 * the most one payment can send: the sum of the first inputMax outputs of a
 * largest-first cursor, the outputs selectOutputs (output-selection.js)
 * chooses from when it answers transaction_input_max_error with amount_max
 * @param cursor   a FreeOutputCursor, largest first
 * @param inputMax the most inputs a transaction may have
 */
export async function largestPayment(cursor, inputMax) {
    let total = 0;
    let count = 0;
    let output;
    while (count < inputMax && (output = await cursor.next())) {
        total += output.amount;
        count++;
    }
    return total;
}
