// which unspent outputs pay a transaction.
//
// a payment the balance can fund goes at once, and disturbs the wallet's mix
// of outputs as little as it can: people aggregate or split their outputs for
// what they will send later, and one payment should not undo that. so a
// payment spends the fewest outputs that pay it, and of those the combination
// that leaves the least over. a remainder smaller than changeMin is added to
// the fee instead of coming back as an output that small.
//
// the combination is found by a depth-first branch and bound over the outputs,
// largest first, after bitcoin core's coin selection
// (src/wallet/coinselection.cpp SelectCoinsBnB: a bounded number of tries, an
// exact match ends the search, an excess too small for change is dropped to
// the fee), here held to the fewest inputs. the largest outputs of that count
// are the answer to beat, so a search cut short still has one.

/**
 * @param outputs   the free outputs, each with a positive integer amount
 * @param amount    what the transaction pays: its outputs and its fee
 * @param inputMax  the most inputs a transaction may have
 * @param changeMin the smallest change made as an output; less goes to the fee
 * @param tryMax    the most search steps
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
    const list  = outputs.filter(o => o.amount > 0).sort((a, b) => b.amount - a.amount);
    const value = list.map(o => o.amount);   // largest first
    const n     = list.length;

    // prefix[i]: the sum of the i largest outputs
    const prefix = [0];
    for (let i = 0; i < n; i++) {
        prefix.push(prefix[i] + value[i]);
    }

    if (prefix[n] < amount) {
        throw {
            error: 'insufficient_balance',
            data : {balance_stable: prefix[n]}
        };
    }
    if (prefix[Math.min(n, inputMax)] < amount) {
        throw {
            error: 'transaction_input_max_error',
            data : {amount_max: prefix[Math.min(n, inputMax)]}
        };
    }

    // the fewest outputs that can pay it: the largest ones
    let count = 1;
    while (prefix[count] < amount) {
        count++;
    }
    let best       = Array.from({length: count}, (_, index) => index);   // the chosen indexes
    let bestExcess = prefix[count] - amount;
    const record   = (indexes, total) => {
        if (total - amount < bestExcess) {
            best       = indexes;
            bestExcess = total - amount;
        }
    };

    // of the combinations of that many outputs, the one that leaves the least
    const selected = [];
    let total      = 0;
    let i          = 0;
    for (let tries = 0; tries < tryMax && bestExcess > 0; tries++) {
        const need = count - selected.length;
        let back   = true;
        if (need === 0) {
            total >= amount && record(selected.slice(), total);
        }
        else if (i + need > n || total + prefix[i + need] - prefix[i] < amount) {
            /* not enough left, or even the largest left fall short */
        }
        else if (total + prefix[n] - prefix[n - need] >= amount) {
            // the smallest left already pay it: nothing else here leaves less
            record([
                ...selected,
                ...Array.from({length: need}, (_, k) => n - need + k)
            ], total + prefix[n] - prefix[n - need]);
        }
        else {
            selected.push(i);
            total += value[i];
            i++;
            back = false;
        }

        if (back) {
            if (selected.length === 0) {
                break; /* every combination was tried */
            }
            // leave out the last output taken, and the outputs after it of
            // the same amount: they make the same sums
            const last = selected.pop();
            total -= value[last];
            i = last + 1;
            while (i < n && value[i] === value[last]) {
                i++;
            }
        }
    }

    const outputList = best.map(index => list[index]);
    return bestExcess < changeMin ? {
        output_list: outputList,
        change     : 0,
        fee_extra  : bestExcess
    } : {
        output_list: outputList,
        change     : bestExcess,
        fee_extra  : 0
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
