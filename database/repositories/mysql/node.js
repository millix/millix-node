// The node repository on MySQL. Each method written here, by hand for MySQL,
// takes the place of the SQLite one it inherits; an inherited method sends
// SQLite text and the pool refuses it, naming it.
import Node from '../node';
import {Database} from '../../database';
import cache from '../../../core/cache';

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
}
