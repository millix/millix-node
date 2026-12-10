// The job repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import {Database} from '../../database';
import _ from 'lodash';
import console from '../../../core/console';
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

    // reads by the unique key job_group_name
    getJobGroup(group) {
        return this.database.query('SELECT job_group_id FROM job_group WHERE job_group_name = ?', [group])
                   .then(rows => rows[0]);
    }

    addJobProcessor(ipAddress, port, user, password) {
        const processorID = Database.generateID(20);
        return this.database.query('INSERT INTO job_processor (processor_id, ip_address, port, rpc_user, rpc_password) VALUES (?,?,?,?,?)',
            [
                processorID,
                ipAddress,
                port,
                user,
                password
            ])
                   .then(() => processorID);
    }

    // reads by the unique key (ip_address, port, rpc_user); refuses, with
    // nothing, when there is no processor at the address, as on SQLite
    getJobProcessor(ipAddress) {
        return this.database.query('SELECT * FROM job_processor WHERE ip_address = ? LIMIT 1', [ipAddress])
                   .then(rows => rows[0] ? rows[0] : Promise.reject());
    }

    // every job: answers none on an error, as on SQLite
    getJobs() {
        return this.database.query('SELECT * FROM job')
                   .then(rows => rows || [], () => []);
    }

    // reads by the unique key job_name; refuses, with nothing, when there is
    // no such job, as on SQLite
    getJob(name) {
        return this.database.query('SELECT * FROM job WHERE job_name = ?', [name])
                   .then(rows => rows[0] ? rows[0] : Promise.reject());
    }

    addJob(name, processorID, groupID, typeID, payload, priority, options) {
        const keys   = _.keys(options);
        const values = _.values(options);
        return this.database.query('INSERT INTO job (job_id, job_name, processor_id, job_group_id, job_type_id, job_payload, priority' + keys.map(key => ',' + column(key)).join('') + ') VALUES (?,?,?,?,?,?,?' + ',?'.repeat(values.length) + ')',
            [
                Database.generateID(20),
                name,
                processorID,
                groupID,
                typeID,
                payload,
                priority
            ].concat(values))
                   .then(() => undefined);
    }

    // a processor's jobs ready to run, but none sharing an object with a
    // locked job object; reads job by idx_job_ready and job_object by
    // idx_job_object_job_id and the unique key (object_id, job_id). answers
    // none on an error, as on SQLite
    getJobReadyToRun(processorID) {
        return this.database.query('SELECT j.* FROM job j ' +
                                   'WHERE j.processor_id = ? AND j.status = 1 AND j.in_progress = 0 ' +
                                   'AND NOT EXISTS (SELECT 1 FROM job_object b INNER JOIN job_object a ON a.object_id = b.object_id AND a.locked = 1 WHERE b.job_id = j.job_id) ' +
                                   'ORDER BY j.priority DESC',
            [processorID])
                   .then(rows => rows || [], () => []);
    }

    // reads by the primary key
    updateJobProgressStatus(jobID, inProgress, options) {
        const keys   = _.keys(options);
        const values = _.values(options);
        return this.database.query('UPDATE job SET in_progress = ?' + keys.map(key => ', ' + column(key) + ' = ?').join('') + ' WHERE job_id = ?',
            [inProgress].concat(values).concat([jobID]))
                   .then(() => undefined);
    }

    // reads by the primary key
    updateJobStatus(jobID, status) {
        return this.database.query('UPDATE job SET status = ? WHERE job_id = ?', [status, jobID])
                   .then(() => undefined);
    }

    // every job: the job engine's start
    resetAllJobProgress() {
        return this.database.query('UPDATE job SET in_progress = 0')
                   .then(() => undefined);
    }

    // every job object: the job engine's start
    resetAllJobObjectLock() {
        return this.database.query('UPDATE job_object SET locked = 0')
                   .then(() => undefined);
    }

    // empties the job engine's tables in one call (scripts/mysql/procedures/
    // job.sql); a failure is logged and the promise kept, as on SQLite
    cleanAll() {
        return this.database.call('job_clean_all')
                   .then(() => undefined, err => {
                       console.log('[job-repository] failed job_clean_all. [message] ', err);
                   });
    }
}
