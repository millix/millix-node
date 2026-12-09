// The cloud-pass repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import CloudPass from '../cloud-pass';

export default class CloudPassMysql extends CloudPass {

    addPass(passID, brokerAddress, holderPublicKey, status) {
        return this.database.query('INSERT INTO cloud_pass (pass_id, broker_address, holder_public_key, `status`) VALUES (?, ?, ?, ?)', [
            passID,
            brokerAddress,
            holderPublicKey,
            status
        ]).then(() => undefined);
    }

    /**
     * sets the named columns of a pass (by the primary key); an object is
     * stored as its JSON
     */
    updatePass(passID, fields) {
        const columnList = Object.keys(fields);
        return this.database.query(`UPDATE cloud_pass SET ${columnList.map(column => `\`${column.replace(/`/g, '')}\` = ?`).join(', ')} WHERE pass_id = ?`,
            columnList.map(column => typeof fields[column] === 'object' && fields[column] !== null ? JSON.stringify(fields[column]) : fields[column]).concat([passID]))
                   .then(() => undefined);
    }

    // by the primary key
    getPass(passID) {
        return this.database.query('SELECT * FROM cloud_pass WHERE pass_id = ?', [passID])
                   .then(rows => this._parsePass(rows[0]));
    }
}
