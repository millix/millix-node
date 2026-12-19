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
     * than one final transaction spends, each with its spenders, the spend to
     * keep and the spends to invalidate (keep is null when this node saw no
     * spend of it in time). progress: the pass under way on each shard. it
     * changes nothing: invalidate_transaction invalidates a spend.
     * @param app
     * @param req
     * @param res
     */
    handler(app, req, res) {
        res.send({
            api_status: 'success',
            report    : ledgerAudit.getReport(),
            progress  : ledgerAudit.getProgress()
        });
    }
}


export default new _BNb06JCMW8nAfcHU();
