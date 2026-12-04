// which unspent outputs pay a transaction.
//
// the wallet spends the combination of its free outputs that leaves the
// least left over, and never leaves dust: what is left over is either change
// of at least changeMin, or less than changeMin and paid into the fee, so no
// output smaller than changeMin is ever made as change.
//
// the search is a depth-first branch and bound over the outputs, largest
// first, modelled on bitcoin core's coin selection (src/wallet/coinselection.cpp
// SelectCoinsBnB: a bounded number of tries, an exact match ends the search,
// an excess too small for change is dropped to the fee). it is bounded by
// tryMax steps and by inputMax inputs. before it starts, the fewest largest
// outputs that cover the amount and the smallest single output that covers it
// are the answers to beat, so a search cut short still has one.

/**
 * @param outputs   the free outputs, each with a positive integer amount
 * @param amount    what the transaction pays: its outputs and its fee
 * @param inputMax  the most inputs a transaction may have
 * @param changeMin the smallest change worth an output; less goes to the fee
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
    const value = list.map(o => o.amount);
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

    // to start with, the fewest outputs that cover the amount: the largest
    // ones, so a search cut short still has an answer
    let k = 0;
    while (prefix[k] < amount) {
        k++;
    }
    let best       = Array.from({length: k}, (_, index) => index);   // the chosen indexes
    let bestExcess = prefix[k] - amount;

    // or the smallest single output that covers the amount
    for (let i = n - 1; i >= 0; i--) {
        if (value[i] >= amount) {
            if (value[i] - amount < bestExcess) {
                best       = [i];
                bestExcess = value[i] - amount;
            }
            break;
        }
    }

    // the most that k more inputs from position i can add
    const reach = (i, k) => prefix[Math.min(n, i + k)] - prefix[i];

    const selected = [];
    let sum        = 0;
    let i          = 0;
    for (let tries = 0; tries < tryMax && bestExcess > 0; tries++) {
        let back = false;
        if (sum >= amount) {
            if (sum - amount < bestExcess || sum - amount === bestExcess && selected.length < best.length) {
                best       = selected.slice();
                bestExcess = sum - amount;
            }
            back = true;
        }
        else if (i >= n || sum + reach(i, inputMax - selected.length) < amount) {
            back = true;
        }

        if (back) {
            if (selected.length === 0) {
                break; /* every combination was tried */
            }
            // leave out the last output taken, and the outputs after it of
            // the same amount: they make the same sums
            const last = selected.pop();
            sum -= value[last];
            i = last + 1;
            while (i < n && value[i] === value[last]) {
                i++;
            }
        }
        else {
            selected.push(i);
            sum += value[i];
            i++;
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
