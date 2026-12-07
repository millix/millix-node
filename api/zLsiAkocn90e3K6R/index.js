import database from '../../database/database';
import Endpoint from '../endpoint';
import _ from 'lodash';


/**
 * api get_address_balance
 */
class _zLsiAkocn90e3K6R extends Endpoint {
    constructor() {
        super('zLsiAkocn90e3K6R');
    }

    /**
     * returns the available (stable) balance and pending (unstable) balance of
     * an address
     * @param app
     * @param req (p0: address<required unless p1>, p1: address_key_identifier
     *     (when p0 is not given: the balance of every address of the key))
     * @param res
     * @returns {*}
     */
    handler(app, req, res) {
        if (!req.query.p0 && !req.query.p1) {
            return res.status(400).send({
                api_status : 'fail',
                api_message: 'p0<address> is required'
            });
        }

        // a key identifier's balance is its wallet's: every address of the key
        const balance = (transactionRepository, stable) => req.query.p0 ? transactionRepository.getAddressBalance(req.query.p0, stable)
                                                                        : transactionRepository.getWalletBalance(req.query.p1, stable);
        database.applyShards((shardID) => {
            const transactionRepository = database.getRepository('transaction', shardID);
            return balance(transactionRepository, true);
        }).then(balances => _.sum(balances)).then(stable => {
            return database.applyShards((shardID) => {
                const transactionRepository = database.getRepository('transaction', shardID);
                return balance(transactionRepository, false);
            }).then(balances => _.sum(balances)).then(unstable => res.send({
                stable,
                unstable
            }));
        }).catch(e => res.send({
            api_status : 'fail',
            api_message: `unexpected generic api error: (${e})`
        }));
    }
}


export default new _zLsiAkocn90e3K6R();
