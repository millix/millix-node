// The job repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import {Database} from '../../database';
import _ from 'lodash';
import Job from '../job';

// a column named by the job engine's configuration (object_list), quoted
const column = name => '`' + String(name).replace(/`/g, '``') + '`';

export default class JobMysql extends Job {

    // reads by idx_object_object_name
    getObject(object) {
        return this.database.query('SELECT * FROM `object` WHERE object_name = ? LIMIT 1', [object])
                   .then(rows => rows[0]);
    }

    addObject(name, options) {
        const keys   = _.keys(options);
        const values = _.values(options);
        return this.database.query('INSERT INTO `object` (object_id, object_name' + keys.map(key => ',' + column(key)).join('') + ') VALUES (?,?' + ',?'.repeat(values.length) + ')',
            [
                Database.generateID(20),
                name
            ].concat(values))
                   .then(() => undefined);
    }

    // reads by the unique key (object_id, job_id). answers nothing, as on
    // SQLite, where the statement goes through run, which gives no row
    getJobObject(jobID, objectID) {
        return this.database.query('SELECT * FROM job_object WHERE job_id = ? AND object_id = ?', [jobID, objectID])
                   .then(() => undefined);
    }

    addJobObject(jobID, objectID) {
        return this.database.query('INSERT INTO job_object (job_object_id, job_id, object_id) VALUES (?,?,?)',
            [
                Database.generateID(20),
                jobID,
                objectID
            ])
                   .then(() => undefined);
    }

    // reads by idx_job_object_job_id
    lockJobObject(jobID) {
        return this.database.query('UPDATE job_object SET locked = 1 WHERE job_id = ?', [jobID])
                   .then(() => undefined);
    }

    // reads by idx_job_object_job_id
    unlockJobObject(jobID) {
        return this.database.query('UPDATE job_object SET locked = 0 WHERE job_id = ?', [jobID])
                   .then(() => undefined);
    }

    addJobType(type) {
        const typeID = Database.generateID(20);
        return this.database.query('INSERT INTO job_type (job_type_id, job_type) VALUES (?,?)', [typeID, type])
                   .then(() => typeID);
    }

    // reads by idx_job_type_job_type
    getJobTypeID(type) {
        return this.database.query('SELECT job_type_id FROM job_type WHERE job_type = ? LIMIT 1', [type])
                   .then(rows => rows[0]);
    }

    addJobGroup(group) {
        const groupID = Database.generateID(20);
        return this.database.query('INSERT INTO job_group (job_group_id, job_group_name) VALUES (?,?)', [groupID, group])
                   .then(() => groupID);
    }
}
