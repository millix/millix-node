import Endpoint from '../endpoint';
import ledgerAudit from '../../core/wallet/ledger-audit';


/**
 * api get_ledger_audit_report
 */
class _BNb06JCMW8nAfcHU extends Endpoint {
    constructor() {
        super('BNb06JCMW8nAfcHU');
    }

    /**
     * returns what the ledger_audit job found on this node. report: the last
     * completed pass of each shard, with plan_list, the outputs that more
     * than one final transaction spends, or one final transaction and a spend
     * dated before it (contender_id_list), each with its spenders, the spend
     * to keep and the spends to invalidate (keep is null when this node saw
     * no spend of it in time). progress: the pass under way on each shard.
     * resolution_list: the spends sent to a peer vote this run to settle such
     * outputs (LEDGER_AUDIT_RESOLVE), newest first, with their outcome and
     * the final spends that gave way (demoted); resolution_queue: the outputs
     * still waiting to be settled. invalidate_transaction invalidates a spend
     * by hand.
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        res.send({
            api_status: 'success',
            report    : ledgerAudit.getReport(),
            progress  : ledgerAudit.getProgress(),
            ...ledgerAudit.getResolution()
        });
    }
}


export default new _BNb06JCMW8nAfcHU();
