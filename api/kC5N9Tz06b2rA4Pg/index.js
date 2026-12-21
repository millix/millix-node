import Endpoint from '../endpoint';
import mutex from '../../core/mutex';
import wallet from '../../core/wallet/wallet';
import console from '../../core/console';
import {walletErrorMessage} from '../api-error';


/**
 * api send_aggregation_transaction_from_wallet
 */
class _kC5N9Tz06b2rA4Pg extends Endpoint {
    constructor() {
        super('kC5N9Tz06b2rA4Pg');
    }

    /**
     * submits a new aggregation transaction from the active wallet which
     * optimizes the funds and allows spending more funds in fewer
     * transactions. this API builds the tx payload and submits it.
     * a failure answers what the wallet rejected it with
     * (walletErrorMessage): {error: 'transaction_proxy_rejected', data:
     * {cause: 'transaction_double_spend', ...}}, never "(undefined)"
     * @param app
     * @param req
     * @param res
     * @returns {*}
     */
    handler(app, req, res) {
        mutex.lock(['submit_transaction'], (unlock) => {
            wallet.aggregateOutputs()
                  .then(transaction => {
                      unlock();
                      res.send({
                          api_status: 'success',
                          transaction
                      });
                  })
                  .catch(e => {
                      const message = walletErrorMessage(e);
                      console.log(`[api ${this.endpoint}] error:`, message);
                      unlock();
                      res.send({
                          api_status : 'fail',
                          api_message: message
                      });
                  });
        });
    }
}


export default new _kC5N9Tz06b2rA4Pg();
