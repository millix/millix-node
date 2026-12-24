// An output that a stored spend still holds is neither free nor counted in a
// balance, whatever its is_spent flag says. A spend holds it until this node
// stores it as rejected: invalid (input status 3) or a double spend (its
// outputs marked so; its inputs keep their status), as _readSpendStanding
// reads it. While the spend is pending or final here, or back at a peer vote
// (which makes it pending again and clears the mark), the output is spent or
// its spends are still being decided. is_spent alone can say 0 then:
// a reset of a source frees every output of it, and the startup checkup frees
// the other outputs of a transaction one of whose outputs has only invalid
// spends.
//
// Both engines read free outputs and balances through this condition, so they
// answer alike (test/engines).
//
// output   : the name or alias of transaction_output in the query
// shardZero: the schema of shard zero when this database reaches it, so a
//            spend stored there counts too; none on shard zero itself
export function noLiveSpendSQL(output, shardZero) {
    return ['', ...(shardZero ? [`${shardZero}.`] : [])].map(schema =>
        `NOT EXISTS (SELECT 1 FROM ${schema}transaction_input AS live_spend ` +
        `WHERE live_spend.output_transaction_id = ${output}.transaction_id ` +
        `AND live_spend.output_position = ${output}.output_position AND live_spend.status <> 3 ` +
        `AND NOT EXISTS (SELECT 1 FROM ${schema}transaction_output AS rejected_spend ` +
        'WHERE rejected_spend.transaction_id = live_spend.transaction_id AND rejected_spend.is_double_spend = 1))'
    ).join(' AND ');
}
