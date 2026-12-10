// The wallet repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Wallet from '../wallet';

export default class WalletMysql extends Wallet {
    addWallet(walletID, account) {
        // a wallet already there is kept as it is
        return this.database.query('INSERT INTO wallet (wallet_id, account) VALUES (?, ?)', [walletID, account])
                   .catch(() => undefined)
                   .then(() => {
                       console.log('addWallet done ' + walletID);
                   });
    }

    walletExists(walletID) {
        return this.database.query('SELECT 1 FROM wallet WHERE wallet_id = ?', [walletID])
                   .then(rows => rows.length > 0, () => false);
    }

    hasWallets() {
        return this.database.query('SELECT 1 FROM wallet LIMIT 1')
                   .then(rows => rows.length > 0, () => false);
    }

    getWallet(walletID) {
        return this.database.query('SELECT * FROM wallet WHERE wallet_id = ?', [walletID])
                   .then(([row]) => row);
    }
}
