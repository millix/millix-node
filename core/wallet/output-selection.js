// which unspent outputs pay a transaction.
//
// the fee is per transaction, not per input (TRANSACTION_FEE_DEFAULT, whatever
// the input count), so a payment that spends small outputs combines them for
// free: every small output it spends is one the wallet's aggregation need not
// pay a transaction for. a payment therefore spends the wallet's smallest
// outputs first, as many as its amount covers, and makes up the rest with the
// combination of the other outputs that leaves the least change. what is left
// over is never dust: it is either change of at least changeMin, or less than
// changeMin and paid into the fee.
//
// the outputs that make up the rest are found by a depth-first branch and
// bound, largest first, modelled on bitcoin core's coin selection
// (src/wallet/coinselection.cpp SelectCoinsBnB: a bounded number of tries, an
// exact match ends the search, an excess too small for change is dropped to
// the fee). when the smallest outputs alone run out of inputs before the
// amount, fewer of them are taken, so the larger ones fit within inputMax.
//
// a few fills are tried, the most small outputs first. the one chosen removes
// the most outputs from the wallet (its inputs, less one when it makes
// change), and then leaves the least over.

const FILL_TRIES = 4;   // how many fill sizes are tried, from the largest down

/**
 * @param outputs   the free outputs, each with a positive integer amount
 * @param amount    what the transaction pays: its outputs and its fee
 * @param inputMax  the most inputs a transaction may have
 * @param changeMin the smallest change worth an output; less goes to the fee
 * @param tryMax    the most search steps, all fills together
 * @returns {{output_list: Array, change: number, fee_extra: number}}
 * @throws {{error: string, data: object}} insufficient_balance when every
 * output together is short, transaction_input_max_error when the inputMax
 * largest outputs are short
 */
export function selectOutputs(outputs, amount, {
    inputMax,
    changeMin,
    tryMax
}) {
    const list  = outputs.filter(o => o.amount > 0).sort((a, b) => a.amount - b.amount);
    const value = list.map(o => o.amount);   // smallest first
    const n     = list.length;

    // sum[i]: the sum of the i smallest outputs
    const sum = [0];
    for (let i = 0; i < n; i++) {
        sum.push(sum[i] + value[i]);
    }
    // the sum of the m largest outputs from position k on
    const largest = (k, m) => sum[n] - sum[Math.max(k, n - m)];

    if (sum[n] < amount) {
        throw {
            error: 'insufficient_balance',
            data : {balance_stable: sum[n]}
        };
    }
    if (largest(0, inputMax) < amount) {
        throw {
            error: 'transaction_input_max_error',
            data : {amount_max: largest(0, inputMax)}
        };
    }

    // the most small outputs a payment can start with: the smallest k, short
    // of the amount, leaving room for larger outputs to make up the rest
    let fillMax = 0;
    for (let k = 1; k < Math.min(n, inputMax) && sum[k] < amount; k++) {
        if (sum[k] + largest(k, inputMax - k) >= amount) {
            fillMax = k;
        }
    }

    let budget = tryMax;
    let best   = null;
    for (let k = fillMax; k >= 0 && k > fillMax - FILL_TRIES && budget > 0; k--) {
        const rest   = makeUp(value, sum, k, amount - sum[k], inputMax - k, budget);
        budget -= rest.tries;
        const count  = k + rest.picks.length;
        const option = {
            k,
            picks  : rest.picks,
            excess : rest.excess,
            removed: count - (rest.excess >= changeMin ? 1 : 0)
        };
        if (!best || option.removed > best.removed || option.removed === best.removed && option.excess < best.excess) {
            best = option;
        }
    }

    const outputList = [
        ...list.slice(0, best.k),
        ...best.picks.map(index => list[index])
    ];
    return best.excess < changeMin ? {
        output_list: outputList,
        change     : 0,
        fee_extra  : best.excess
    } : {
        output_list: outputList,
        change     : best.excess,
        fee_extra  : 0
    };
}

/**
 * the outputs from position k on (of value, smallest first) that make up
 * target with the least over, at most slots of them, in at most budget steps
 * (at least one). the search runs largest first; position j of it is value
 * index n - 1 - j.
 * @returns {{picks: Array, excess: number, tries: number}} picks are indexes
 * of value
 */
function makeUp(value, sum, k, target, slots, budget) {
    const n      = value.length;
    const length = n - k;
    const at     = j => value[n - 1 - j];
    const top    = j => sum[n] - sum[n - j];   // the sum of the j largest

    // to start with, the fewest largest outputs that cover it, so a search
    // cut short still has an answer
    let c = 0;
    while (top(c) < target) {
        c++;
    }
    let best       = Array.from({length: c}, (_, j) => j);
    let bestExcess = top(c) - target;

    // or the smallest single output that covers it
    let low = k, high = n;
    while (low < high) {
        const middle = (low + high) >> 1;
        value[middle] < target ? low = middle + 1 : high = middle;
    }
    if (low < n && value[low] - target < bestExcess) {
        best       = [n - 1 - low];
        bestExcess = value[low] - target;
    }

    // the most that m more inputs from search position j can add
    const reach = (j, m) => top(Math.min(length, j + m)) - top(j);

    const selected = [];
    let total      = 0;
    let j          = 0;
    let tries      = 0;
    for (; tries < budget && bestExcess > 0; tries++) {
        let back = false;
        if (total >= target) {
            // the least over; of equal excess, the most inputs
            if (total - target < bestExcess || total - target === bestExcess && selected.length > best.length) {
                best       = selected.slice();
                bestExcess = total - target;
            }
            back = true;
        }
        else if (j >= length || selected.length === slots || total + reach(j, slots - selected.length) < target) {
            back = true;
        }

        if (back) {
            if (selected.length === 0) {
                break; /* every combination was tried */
            }
            // leave out the last output taken, and the outputs after it of
            // the same amount: they make the same sums
            const last = selected.pop();
            total -= at(last);
            j = last + 1;
            while (j < length && at(j) === at(last)) {
                j++;
            }
        }
        else {
            selected.push(j);
            total += at(j);
            j++;
        }
    }

    return {
        picks : best.map(p => n - 1 - p),
        excess: bestExcess,
        tries : Math.max(1, tries)
    };
}

/**
 * the outputs a sender named for a transaction, found among the wallet's
 * free outputs.
 * @param freeOutputs the wallet's free outputs
 * @param chosen      [{transaction_id, output_position}]
 * @param inputMax    the most inputs a transaction may have
 * @returns {Array} the free output rows, in the order they were named
 * @throws {{error: string, data: object}}
 */
export function findChosenOutputs(freeOutputs, chosen, inputMax) {
    if (!Array.isArray(chosen) || chosen.length === 0) {
        throw {
            error: 'transaction_input_list_invalid',
            data : {message: 'transaction_input_list must be a non-empty array of {transaction_id, output_position}'}
        };
    }
    if (chosen.length > inputMax) {
        throw {
            error: 'transaction_input_max_error',
            data : {input_max: inputMax}
        };
    }

    const key   = o => `${o.transaction_id}_${o.output_position}`;
    const free  = new Map(freeOutputs.map(o => [
        key(o),
        o
    ]));
    const seen  = new Set();
    const found = [];
    for (const o of chosen) {
        const k = o && key(o);
        if (!o || typeof o.transaction_id !== 'string' || !Number.isInteger(o.output_position) || seen.has(k)) {
            throw {
                error: 'transaction_input_list_invalid',
                data : {transaction_input: o}
            };
        }
        if (!free.has(k)) {
            throw {
                error: 'transaction_input_not_free',
                data : {
                    transaction_id : o.transaction_id,
                    output_position: o.output_position
                }
            };
        }
        seen.add(k);
        found.push(free.get(k));
    }
    return found;
}
