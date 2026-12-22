import config from '../config/config';
import ntp from '../ntp';

// Rules for spends of one output, from CONSENSUS_SPEND_RULES_ACTIVATION_DATE
// on. A signer chooses its transaction's date, so the date alone cannot rank
// spends: a key's owner could hide a spend for a year and reveal it with a
// date before the spend the network finalized. In order:
//
// 1. a spend this node has finalized wins;
// 2. then spends first seen within CONSENSUS_SPEND_SETTLE_WINDOW of their
//    date, earliest date first, as before;
// 3. a late spend comes only after those. When every spend is late and none
//    is final, this node does not choose: nodes that saw them in time do.
//
// Activation goes by this node's clock, never by a transaction's date.
export function spendRulesActive(time = ntp.now().getTime()) {
    const activation = config.CONSENSUS_SPEND_RULES_ACTIVATION_DATE;
    return Number.isFinite(activation) && time >= activation * 1000;
}

// Seconds a transaction waits after this node first saw it before its own
// consensus round. A spend broadcast with it then has time to arrive.
export function settleDelay() {
    return spendRulesActive() ? config.CONSENSUS_SPEND_SETTLE_WINDOW : 30;
}

// One stored copy of a transaction, final on this node: stable and not
// invalid or a double spend. listSpendStanding supplies the output count
// and whether any output is double spent instead of materializing them.
export function isFinalRecord(stored, outputs) {
    return stored?.is_stable === 1 && stored.status !== 3 && (outputs ?
        outputs.length > 0 && outputs.every(output => output.is_double_spend !== 1) :
        stored.output_count > 0 && stored.is_double_spend === 0);
}

// time: the signed date in ms. firstSeen: when this node stored it, in
// seconds, or null when it has not: then it is seen now.
export function isTimely(time, firstSeen, now = Math.floor(Date.now() / 1000)) {
    return (firstSeen ?? now) <= Math.floor(time / 1000) + config.CONSENSUS_SPEND_SETTLE_WINDOW;
}

// candidates: {time, transactionID, final, firstSeen}. The order to try them
// in, or null when this node must not choose.
export function rankSpends(candidates, now) {
    const rank = candidate => candidate.final ? 0 : isTimely(candidate.time, candidate.firstSeen, now) ? 1 : 2;
    const order = candidates.map(candidate => ({...candidate, rank: rank(candidate)}))
                            .sort((a, b) => a.rank - b.rank || a.time - b.time || (a.transactionID < b.transactionID ? -1 : a.transactionID > b.transactionID ? 1 : 0));
    return order.length && order[0].rank === 2 ? null : order;
}

// An output that more than one final transaction spends on this node, as the
// ledger audit finds it: the spend to keep and the ones to invalidate, ranked
// as the rules rank spends none of which is final. A spend seen in time beats
// a late one; among spends seen in time the earliest date wins. When this
// node saw none of them in time, as when it synced them later, it cannot
// tell which one the network saw first and gives no plan (null).
// spends: {transactionID, time, firstSeen}.
export function finalConflictPlan(spends, now) {
    const order = rankSpends(spends.map(spend => ({...spend, final: false})), now);
    if (!order?.length) {
        return null;
    }
    return {keep: order[0].transactionID, invalidate: order.slice(1).map(spend => spend.transactionID)};
}

// Before this date (seconds) outputs did not expire (wallet-utils), so the
// source date an input states decided nothing.
export const OUTPUT_EXPIRY_START = 1597838399;
