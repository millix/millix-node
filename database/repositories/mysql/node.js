// The node repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Node from '../node';
import {Database} from '../../database';
import cache from '../../../core/cache';
import ntp from '../../../core/ntp';
import console from '../../../core/console';
import _ from 'lodash';

export default class NodeMysql extends Node {

    // the type's id: added under the normalized id (else a new one) unless
    // the type is there already, then the id it has; reads by the type's
    // unique key
    addNodeAttributeType(attributeType) {
        const cacheKey            = 'node_attribute_type_' + attributeType;
        const cachedAttributeType = cache.getCacheItem('node_repository', cacheKey);
        if (cachedAttributeType) {
            return Promise.resolve(cachedAttributeType);
        }

        const nodeAttributeID = this.normalizationRepository.get(attributeType) || Database.generateID(20);
        return this.database.query('INSERT IGNORE INTO node_attribute_type (attribute_type_id, attribute_type) VALUES (?, ?)', [
            nodeAttributeID,
            attributeType
        ]).then(result => {
            if (result.affectedRows === 1) {
                return nodeAttributeID;
            }
            return this.database.query('SELECT attribute_type_id FROM node_attribute_type WHERE attribute_type = ?', [attributeType])
                       .then(rows => {
                           if (rows.length === 0) {
                               throw new Error(`[node] attribute type ${attributeType} was not added`);
                           }
                           return rows[0].attribute_type_id;
                       });
        }).then(attributeTypeID => {
            cache.setCacheItem('node_repository', cacheKey, attributeTypeID, Number.MAX_SAFE_INTEGER);
            return attributeTypeID;
        });
    }

    // a node's value of an attribute named by its type: the type's unique
    // key, then the attribute's primary key (node_id, attribute_type_id)
    getNodeAttribute(nodeID, attributeType) {
        return this.database.query('SELECT a.value FROM node_attribute a INNER JOIN node_attribute_type t ON a.attribute_type_id = t.attribute_type_id WHERE t.attribute_type = ? AND a.node_id = ?', [
            attributeType,
            nodeID
        ]).then(rows => rows.length > 0 ? rows[0].value : undefined);
    }

    // a node's value of an attribute named by its id: node_attribute's
    // primary key (node_id, attribute_type_id)
    getNodeAttributeByAttributeID(nodeID, attributeID) {
        return this.database.query('SELECT value FROM node_attribute WHERE node_id = ? AND attribute_type_id = ?', [
            nodeID,
            attributeID
        ]).then(rows => rows.length > 0 ? rows[0].value : undefined);
    }

    // sets a node's attribute: a row already there for the node and type
    // takes the new value and starts again (status and create_date anew),
    // as the SQLite repository's replace leaves it
    addNodeAttribute(nodeID, attributeType, attributeValue) {
        return this.addNodeAttributeType(attributeType)
                   .then(attributeTypeID => this.database.query('INSERT INTO node_attribute (node_id, attribute_type_id, value) VALUES (?, ?, ?) AS new ON DUPLICATE KEY UPDATE value = new.value, status = DEFAULT(status), create_date = UNIX_TIMESTAMP()', [
                       nodeID,
                       attributeTypeID,
                       attributeValue
                   ]))
                   .then(() => undefined);
    }

    // the nodes heard from in the last day, hour and minute: only the last
    // day's rows, read by node's update_date
    getConnectionStatistics() {
        return this.database.query('SELECT COUNT(*) AS peer_connection_count_day, ' +
                                   'COUNT(CASE WHEN update_date > UNIX_TIMESTAMP() - 3600 THEN 1 END) AS peer_connection_count_hour, ' +
                                   'COUNT(CASE WHEN update_date > UNIX_TIMESTAMP() - 60 THEN 1 END) AS peer_connection_count_minute ' +
                                   'FROM node WHERE update_date > UNIX_TIMESTAMP() - 86400')
                   .then(rows => rows[0]);
    }

    // node_attribute rows with their type's name, the value as JSON where it
    // is JSON: by the type's unique key, then node_attribute's
    // attribute_type_id; a node's by node_attribute's primary key
    listNodeAttribute(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT nat.attribute_type, node_attribute.* FROM node_attribute INNER JOIN node_attribute_type AS nat ON node_attribute.attribute_type_id = nat.attribute_type_id', where, orderBy, limit);
        return this.database.query(sql, parameters).then(rows => {
            rows.forEach(row => {
                try {
                    row.value = JSON.parse(row.value);
                }
                catch (e) {
                }
            });
            return rows;
        });
    }

    // the nodes, by node's status (a random one: RAND() where the caller
    // asks SQLite's RANDOM())
    listNodes(where, orderBy, limit) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM node', where, mysqlOrderBy(orderBy), limit);
        return this.database.query(sql, parameters).catch(() => undefined);
    }

    // one node, by node's primary key
    getNode(where) {
        const {
                  sql,
                  parameters
              } = Database.buildQuery('SELECT * FROM node', where);
        return this.database.query(sql, parameters).then(rows => rows[0], () => undefined);
    }

    // every node, with each of its attributes and their type's name: the
    // attributes by node_attribute's primary key (node_id first), the type
    // by node_attribute_type's
    listNodesExtended() {
        return this.database.query('SELECT node.*, ' +
                                   'node_attribute.attribute_type_id, node_attribute.value, node_attribute.status AS attribute_status, node_attribute.create_date AS attribute_create_date, ' +
                                   'node_attribute_type.attribute_type FROM node ' +
                                   'LEFT JOIN node_attribute ON node.node_id = node_attribute.node_id ' +
                                   'LEFT JOIN node_attribute_type ON node_attribute_type.attribute_type_id = node_attribute.attribute_type_id')
                   .catch(() => []);
    }

    // adds a node, or (it is there already) updates it: one call of
    // node_add_node (scripts/mysql/procedures/node.sql)
    addNode(node) {
        const given = value => value === undefined ? null : value;
        return this.database.call('node_add_node', [
            given(node.node_id),
            given(node.node_prefix),
            given(node.node_address),
            given(node.node_port),
            given(node.node_port_api),
            given(node.status),
            Math.floor(ntp.now().getTime() / 1000)
        ]).then(() => undefined);
    }

    // a node's row takes the values given and the update_date, by node's
    // primary key; resolves whether or not it was written, as on SQLite
    updateNode(node) {
        const set          = _.pick(node, [
            'status',
            'node_prefix',
            'node_address',
            'node_port',
            'node_api_port'
        ]);
        set['update_date'] = Math.floor(ntp.now().getTime() / 1000);
        const {
                  sql,
                  parameters
              }            = Database.buildUpdate('UPDATE node', set, {node_id: node.node_id});
        return this.database.query(sql, parameters).then(() => undefined, () => undefined);
    }

    // every node active again: every row of node, by its nature
    resetNodeState() {
        return this.database.query('UPDATE node SET status = 1').then(() => undefined, () => undefined);
    }

    // node_attribute rows of a type that is gone are deleted: every row of
    // node_attribute against node_attribute_type's primary key
    checkup() {
        return this.database.query('DELETE FROM node_attribute WHERE attribute_type_id NOT IN (SELECT attribute_type_id FROM node_attribute_type)')
                   .then(() => undefined, err => console.log(err));
    }
}

// an order a caller wrote for SQLite, for MySQL: RANDOM() is RAND()
function mysqlOrderBy(orderBy) {
    return orderBy && orderBy.replace(/\bRANDOM\(\)/gi, 'RAND()');
}

