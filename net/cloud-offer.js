import _ from 'lodash';
import base58 from 'bs58';
import network from './network';
import eventBus from '../core/event-bus';
import config from '../core/config/config';
import database from '../database/database';
import wallet from '../core/wallet/wallet';
import walletUtils from '../core/wallet/wallet-utils';
import objectHash from '../core/crypto/object-hash';
import ntp from '../core/ntp';
import task from '../core/task';
import console from '../core/console';
import vpnExit from './vpn/vpn-exit';
import broker from './broker/broker';
import cloudPass from './broker/cloud-pass';
import {forwardServer} from './vpn/forward';
import cloudNotice from './cloud-notice';

export const CLOUD_OFFER_VERSION = 1;

const OFFER_KEY_LIST    = [
    'version',
    'address_key_identifier',
    'address_public_key',
    'node_id',
    'node_public_key',
    'service',
    'location',
    'upload_speed_kbps',
    'endpoint',
    'broker_list',
    'create_date',
    'end_date',
    'offer_id',
    'signature',
    'address_signature'
].sort();
// optional: escrow, the price of each portion of data for services paid
// through an escrow (required for vpn_exit); broker, the terms of a broker
// signed by the broker key (required for broker); storage, the terms of a
// storage host (see STORAGE_KEY_LIST); sync, the terms of a cloud sync host
// (required for ledger_sync): {address, the wallet address to pay, a full
// address that is not an escrow address; price, CLOUD_SYNC_PRICE}
const OFFER_OPTIONAL_KEY_LIST    = [
    'escrow',
    'broker',
    'storage',
    'sync'
];
const ENDPOINT_KEY_LIST          = [
    'node_prefix',
    'node_address',
    'node_port',
    'node_port_api'
].sort();
// optional: service_port, the port of the service itself (required for
// vpn_exit, broker and vpn_forward, and for storage_host with its storage
// terms); forward, the forwarding node {node_id, node_address,
// service_port} of a host that cannot be reached directly
const ENDPOINT_OPTIONAL_KEY_LIST = [
    'service_port',
    'forward'
];
// the terms of a storage host, all required when storage is present:
// price_gb_hour, millix for a GB (CLOUD_STORAGE_GB_BYTES) kept an hour,
// integer above 0; price_fetch_gb, millix for a GB fetched, integer from 0
// (fetches are free); address, the wallet address to pay, a full address
// (base, version, key identifier) that is not an escrow address; free_gb,
// the whole GB still on offer, integer from 0; accept_new, whether the host
// takes new files, true or false; rental_period_min, the shortest rental in
// seconds, integer from 1 to CLOUD_STORAGE_RENTAL_PERIOD_MAX. the storage
// service listens on the endpoint's service_port (1 to 65535), not on a
// node port.
const STORAGE_KEY_LIST           = [
    'price_gb_hour',
    'price_fetch_gb',
    'address',
    'free_gb',
    'accept_new',
    'rental_period_min'
].sort();


/**
 * a cloud offer is a signed record a node publishes about a tangled cloud
 * service it offers (vpn exit node, storage host). offers are immutable: to
 * change its terms a node publishes a new offer for the same service, which
 * replaces the older one. an offer past its end date stops counting.
 *
 * the host is named by the key identifier of its wallet
 * (address_key_identifier, with address_public_key, the key of that key
 * identifier): an escrow pays that key, receipts, notices and the broker
 * name it, and it signs the offer (address_signature). the node id and its
 * public key only say which node serves the endpoint, the identity its tls
 * certificate carries; the node key signs the offer too (signature), so an
 * offer cannot name a node that did not publish it. a wallet has one offer
 * for each service.
 *
 * a storage_host offer signed before the storage terms existed has no
 * storage key and no service port. it is still verified, stored, listed and
 * sent on, so a network of older and newer nodes keeps working, but it
 * names the node only: it cannot be paid or used (isNodeOnly).
 *
 * offers travel over the peer websocket connections: a node sends the offers
 * it knows to every new peer, and forwards every offer that is new to it to
 * all its peers, so they reach nodes that are not directly connected to the
 * publisher. publishing does not create a transaction.
 */
class CloudOffer {

    _now() {
        return Math.floor(ntp.now().getTime() / 1000);
    }

    _getOfferBody(offer) {
        return _.omit(offer, [
            'offer_id',
            'signature',
            'address_signature'
        ]);
    }

    _isPositiveInteger(value) {
        return Number.isInteger(value) && value > 0;
    }

    _isNonEmptyString(value, maxLength = 255) {
        return typeof value === 'string' && value.length > 0 && value.length <= maxLength;
    }

    _verifyBroker(broker) {
        if (!_.isPlainObject(broker) || !_.isEqual(_.keys(broker).sort(), [
            'address',
            'public_key'
        ]) || !this._isNonEmptyString(broker.address) || !this._isNonEmptyString(broker.public_key)) {
            return false;
        }

        try {
            const {address: addressBase} = database.getRepository('address').getAddressComponent(broker.address);
            return walletUtils.isValidAddress(addressBase) &&
                   walletUtils.getAddressFromPublicKey(base58.decode(broker.public_key)) === addressBase;
        }
        catch (e) {
            return false;
        }
    }

    _isNonNegativeInteger(value) {
        return Number.isSafeInteger(value) && value >= 0;
    }

    /**
     * a wallet address that can be paid: its base and key identifier are
     * addresses of this network and its version is not the escrow's
     */
    _isWalletAddress(address) {
        if (!this._isNonEmptyString(address)) {
            return false;
        }

        try {
            const {
                      address: addressBase,
                      version,
                      identifier
                  } = database.getRepository('address').getAddressComponent(address);
            return version !== config.ADDRESS_VERSION_ESCROW && walletUtils.isValidAddress(addressBase) && walletUtils.isValidAddress(identifier);
        }
        catch (e) {
            return false;
        }
    }

    _isValidStorage(storage) {
        return _.isPlainObject(storage) && _.isEqual(_.keys(storage).sort(), STORAGE_KEY_LIST) &&
               this._isNonNegativeInteger(storage.price_gb_hour) && storage.price_gb_hour > 0 &&
               this._isNonNegativeInteger(storage.price_fetch_gb) &&
               this._isWalletAddress(storage.address) &&
               this._isNonNegativeInteger(storage.free_gb) &&
               typeof storage.accept_new === 'boolean' &&
               this._isNonNegativeInteger(storage.rental_period_min) && storage.rental_period_min > 0 &&
               storage.rental_period_min <= config.CLOUD_STORAGE_RENTAL_PERIOD_MAX;
    }

    _isValidSync(sync) {
        return _.isPlainObject(sync) && _.isEqual(_.keys(sync).sort(), ['address', 'price']) &&
               this._isWalletAddress(sync.address) && sync.price === config.CLOUD_SYNC_PRICE;
    }

    /**
     * true for a storage_host offer without storage terms: it names the
     * node only and cannot be paid or used
     */
    isNodeOnly(offer) {
        return offer.service === 'storage_host' && offer.storage === undefined;
    }

    _isValidForward(forward, nodeID) {
        return _.isPlainObject(forward) && _.isEqual(_.keys(forward).sort(), [
                'node_address',
                'node_id',
                'service_port'
            ]) && walletUtils.isValidAddress(forward.node_id) && forward.node_id !== nodeID &&
               this._isNonEmptyString(forward.node_address, 255) && this._isPositiveInteger(forward.service_port);
    }

    /**
     * checks that the offer is well formed, that it was signed by the key of
     * the wallet key identifier and by the key of the node it names, that
     * its id matches its content and that it has not ended.
     * @param offer
     * @return {{valid: boolean, reason?: string}}
     */
    verifyOffer(offer) {
        if (!_.isPlainObject(offer)) {
            return {
                valid : false,
                reason: 'offer_invalid_format'
            };
        }

        if (JSON.stringify(offer).length > config.CLOUD_OFFER_SIZE_MAX) {
            return {
                valid : false,
                reason: 'offer_too_large'
            };
        }

        if (offer.version !== CLOUD_OFFER_VERSION || !_.isEqual(_.without(_.keys(offer), ...OFFER_OPTIONAL_KEY_LIST).sort(), OFFER_KEY_LIST)) {
            return {
                valid : false,
                reason: 'offer_invalid_format'
            };
        }

        if (!config.CLOUD_OFFER_SERVICE_LIST.includes(offer.service)) {
            return {
                valid : false,
                reason: 'offer_invalid_service'
            };
        }

        const location = offer.location;
        if (!_.isPlainObject(location) || !/^[A-Z]{2}$/.test(location.country) ||
            _.some(_.keys(location), key => !['country', 'city'].includes(key)) ||
            (location.city !== undefined && !this._isNonEmptyString(location.city, 100))) {
            return {
                valid : false,
                reason: 'offer_invalid_location'
            };
        }

        if (!this._isPositiveInteger(offer.upload_speed_kbps)) {
            return {
                valid : false,
                reason: 'offer_invalid_upload_speed'
            };
        }

        const endpoint = offer.endpoint;
        if (!_.isPlainObject(endpoint) || !_.isEqual(_.without(_.keys(endpoint), ...ENDPOINT_OPTIONAL_KEY_LIST).sort(), ENDPOINT_KEY_LIST) ||
            !this._isNonEmptyString(endpoint.node_prefix, 10) || !this._isNonEmptyString(endpoint.node_address, 255) ||
            !this._isPositiveInteger(endpoint.node_port) || !this._isPositiveInteger(endpoint.node_port_api) ||
            (endpoint.service_port !== undefined && !this._isPositiveInteger(endpoint.service_port)) ||
            (['vpn_exit', 'broker', 'vpn_forward'].includes(offer.service) && endpoint.service_port === undefined) ||
            (offer.storage !== undefined && (endpoint.service_port === undefined || endpoint.service_port > 65535)) ||
            (endpoint.forward !== undefined && !this._isValidForward(endpoint.forward, offer.node_id))) {
            return {
                valid : false,
                reason: 'offer_invalid_endpoint'
            };
        }

        const escrowTerms = offer.escrow;
        if ((escrowTerms !== undefined && (!_.isPlainObject(escrowTerms) || !_.isEqual(_.keys(escrowTerms).sort(), [
            'portion_amount',
            'portion_bytes'
        ]) || !this._isPositiveInteger(escrowTerms.portion_bytes) || escrowTerms.portion_bytes < config.ESCROW_PORTION_BYTES_MIN ||
                                         !this._isPositiveInteger(escrowTerms.portion_amount))) ||
            (offer.service === 'vpn_exit' && escrowTerms === undefined)) {
            return {
                valid : false,
                reason: 'offer_invalid_escrow'
            };
        }

        // only a storage host offer carries storage terms. without them it
        // is an offer of an older node, accepted as it is
        if (offer.storage !== undefined && (offer.service !== 'storage_host' || !this._isValidStorage(offer.storage))) {
            return {
                valid : false,
                reason: 'offer_invalid_storage'
            };
        }

        // a cloud sync offer carries its terms, and only it does
        if ((offer.sync !== undefined || offer.service === 'ledger_sync') &&
            (offer.service !== 'ledger_sync' || !this._isValidSync(offer.sync))) {
            return {
                valid : false,
                reason: 'offer_invalid_sync'
            };
        }

        // a broker offer carries the broker's terms signed by the broker key
        // for this wallet
        if ((offer.broker !== undefined || offer.service === 'broker') &&
            (offer.service !== 'broker' || !cloudPass.isValidBrokerTerms(offer.broker, offer.address_key_identifier))) {
            return {
                valid : false,
                reason: 'offer_invalid_broker'
            };
        }

        if (!Array.isArray(offer.broker_list) || offer.broker_list.length === 0 ||
            offer.broker_list.length > config.CLOUD_OFFER_BROKER_MAX || !_.every(offer.broker_list, broker => this._verifyBroker(broker))) {
            return {
                valid : false,
                reason: 'offer_invalid_broker_list'
            };
        }

        const now = this._now();
        if (!this._isPositiveInteger(offer.create_date) || !this._isPositiveInteger(offer.end_date) ||
            offer.create_date > now + config.CLOUD_OFFER_CLOCK_SKEW_TOLERANCE ||
            offer.end_date <= offer.create_date ||
            offer.end_date - offer.create_date > config.CLOUD_OFFER_DURATION_MAX) {
            return {
                valid : false,
                reason: 'offer_invalid_date'
            };
        }

        if (offer.end_date <= now) {
            return {
                valid : false,
                reason: 'offer_expired'
            };
        }

        let body;
        try {
            body = this._getOfferBody(offer);
            if (objectHash.getCHash288(body) !== offer.offer_id) {
                return {
                    valid : false,
                    reason: 'offer_invalid_id'
                };
            }
        }
        catch (e) {
            return {
                valid : false,
                reason: 'offer_invalid_format'
            };
        }

        // the host's wallet: the key of the key identifier signed the offer
        if (!cloudPass.isValidKeyIdentity(offer.address_key_identifier, offer.address_public_key, body, offer.address_signature)) {
            return {
                valid : false,
                reason: 'offer_invalid_address_signature'
            };
        }

        // the node id is derived from the public key the node certificate
        // carries, the same check the handshake does for a node identity
        if (!this._isNonEmptyString(offer.signature) || !walletUtils.isValidNodeIdentity(offer.node_id, offer.node_public_key, body, offer.signature)) {
            return {
                valid : false,
                reason: 'offer_invalid_signature'
            };
        }

        return {valid: true};
    }

    /**
     * creates, signs, stores and propagates an offer for this node and its
     * wallet
     * @param service
     * @param location {country, city}
     * @param uploadSpeedKbps
     * @param brokerList [{address, public_key}]
     * @param endDate unix time in seconds
     * @param storage storage_host only, required: {service_port,
     *     price_gb_hour, price_fetch_gb, address, free_gb, accept_new,
     *     rental_period_min}
     * @return {Promise<Object>} the signed offer
     */
    publishOffer(service, location, uploadSpeedKbps, brokerList, endDate, storage) {
        if (!network.initialized || !network.nodePrivateKey) {
            return Promise.reject('network_not_initialized');
        }
        // this node signs no storage offer that cannot be paid or used
        if ((service === 'storage_host') !== _.isPlainObject(storage)) {
            return Promise.reject('offer_invalid_storage');
        }
        if (service === 'vpn_exit' && !vpnExit.isRunning()) {
            return Promise.reject('vpn_exit_not_running');
        }
        if (service === 'broker' && !broker.isRunning()) {
            return Promise.reject('broker_not_running');
        }
        if (service === 'vpn_forward' && !forwardServer.isRunning()) {
            return Promise.reject('forward_not_running');
        }

        let walletKey;
        try {
            walletKey = wallet.getKeyIdentifierKey();
        }
        catch (e) {
            return Promise.reject(e.message || e);
        }

        const cloudOfferRepository = database.getRepository('cloud_offer');
        return cloudOfferRepository.getOffer(walletKey.address_key_identifier, service)
                                   .then(previousOffer => {
                                       let createDate = this._now();
                                       // the new offer must be newer than
                                       // the one it replaces
                                       if (previousOffer && previousOffer.create_date >= createDate) {
                                           createDate = previousOffer.create_date + 1;
                                       }

                                       const endpoint = {
                                           node_prefix  : config.WEBSOCKET_PROTOCOL,
                                           node_address : network.nodePublicIp,
                                           node_port    : config.NODE_PORT,
                                           node_port_api: config.NODE_PORT_API
                                       };
                                       const body     = {
                                           version               : CLOUD_OFFER_VERSION,
                                           address_key_identifier: walletKey.address_key_identifier,
                                           address_public_key    : walletKey.public_key,
                                           node_id               : network.nodeID,
                                           node_public_key       : network.nodePublicKey,
                                           service,
                                           location              : _.omitBy({
                                               country: location.country,
                                               city   : location.city
                                           }, _.isNil),
                                           upload_speed_kbps     : uploadSpeedKbps,
                                           endpoint,
                                           broker_list           : brokerList,
                                           create_date           : createDate,
                                           end_date              : endDate
                                       };
                                       if (service === 'vpn_exit') {
                                           endpoint.service_port = config.NODE_PORT_VPN;
                                           // behind a router: clients reach
                                           // this node through its
                                           // forwarding node
                                           const forward         = vpnExit.getForwardEndpoint();
                                           if (forward) {
                                               endpoint.forward = forward;
                                           }
                                           body.escrow           = {
                                               portion_bytes : config.VPN_ESCROW_PORTION_BYTES,
                                               portion_amount: config.VPN_ESCROW_PORTION_AMOUNT
                                           };
                                       }
                                       else if (service === 'vpn_forward') {
                                           endpoint.service_port = config.NODE_PORT_FORWARD;
                                       }
                                       else if (service === 'storage_host') {
                                           // the storage service is not
                                           // part of the node: its port
                                           // and terms come from the
                                           // caller
                                           _.assign(endpoint, _.pick(storage, ['service_port']));
                                           body.storage = _.omit(storage, ['service_port']);
                                       }
                                       else if (service === 'ledger_sync') {
                                           // paid to this wallet's own
                                           // address; served by the node
                                           // api (serve_cloud_sync)
                                           const addressVersion = database.getRepository('address').getDefaultAddressVersion().version;
                                           body.sync            = {
                                               address: `${walletKey.address_key_identifier}${addressVersion}${walletKey.address_key_identifier}`,
                                               price  : config.CLOUD_SYNC_PRICE
                                           };
                                       }
                                       else if (service === 'broker') {
                                           endpoint.service_port = config.NODE_PORT_BROKER;
                                           try {
                                               body.broker = broker.getTerms();
                                           }
                                           catch (e) {
                                               return Promise.reject(e.message || e);
                                           }
                                       }

                                       let offer;
                                       try {
                                           offer = {
                                               ...body,
                                               offer_id         : objectHash.getCHash288(body),
                                               signature        : walletUtils.signMessage(network.nodePrivateKey, body),
                                               address_signature: cloudPass.signKeyIdentityMessage(body, walletKey.private_key)
                                           };
                                       }
                                       catch (e) {
                                           return Promise.reject('offer_invalid_format');
                                       }

                                       const {
                                                 valid,
                                                 reason
                                             } = this.verifyOffer(offer);
                                       if (!valid) {
                                           return Promise.reject(reason);
                                       }

                                       return cloudOfferRepository.addOffer(offer)
                                                                  .then(stored => {
                                                                      if (!stored) {
                                                                          return Promise.reject('offer_not_stored');
                                                                      }
                                                                      console.log(`[cloud-offer] published offer ${offer.offer_id} for service ${service}`);
                                                                      cloudNotice.recordHost(offer).catch(_ => _);
                                                                      this.propagateOfferList([offer]);
                                                                      return offer;
                                                                  });
                                   });
    }

    /**
     * publishes this wallet's offer for a service again with the same terms,
     * for example when the way to reach the node changed
     */
    republishOffer(service) {
        return Promise.resolve()
                      .then(() => database.getRepository('cloud_offer').getOffer(wallet.getKeyIdentifierKey().address_key_identifier, service))
                      .then(offer => {
                          if (!offer || offer.end_date <= this._now()) {
                              return null;
                          }
                          return this.publishOffer(service, offer.location, offer.upload_speed_kbps, offer.broker_list, offer.end_date, offer.storage && {
                              ...offer.storage,
                              service_port: offer.endpoint.service_port
                          });
                      });
    }

    listOffers(where, orderBy, limit) {
        return database.getRepository('cloud_offer').listOffers(where, orderBy, limit);
    }

    sendOfferList(offerList, ws) {
        _.each(_.chunk(offerList, config.CLOUD_OFFER_LIST_SIZE_MAX), offerListChunk => {
            const payload = {
                type   : 'cloud_offer_list',
                content: {offer_list: offerListChunk}
            };

            eventBus.emit('node_event_log', payload);

            try {
                ws.nodeConnectionReady && ws.send(JSON.stringify(payload));
            }
            catch (e) {
                console.log('[WARN]: try to send data over a closed connection.');
                ws && ws.close();
            }
        });
    }

    propagateOfferList(offerList, excludeWS) {
        if (offerList.length === 0) {
            return;
        }

        network.registeredClients.forEach(ws => {
            if (ws !== excludeWS) {
                this.sendOfferList(offerList, ws);
            }
        });
    }

    _onOfferList(content, ws) {
        eventBus.emit('node_event_log', {
            type: 'cloud_offer_list',
            from: ws.node,
            content
        });

        if (!content || !Array.isArray(content.offer_list)) {
            return;
        }

        const cloudOfferRepository = database.getRepository('cloud_offer');
        const newOfferList         = [];
        const offerList            = content.offer_list.slice(0, config.CLOUD_OFFER_LIST_SIZE_MAX);

        Promise.all(offerList.map(offer => {
            const {
                      valid,
                      reason
                  } = this.verifyOffer(offer);
            if (!valid) {
                console.log(`[cloud-offer] offer ${offer && offer.offer_id} from node ${ws.nodeID} rejected: ${reason}`);
                return Promise.resolve();
            }

            return cloudOfferRepository.hasOffer(offer.offer_id)
                                       .then(isKnown => {
                                           if (isKnown) {
                                               return;
                                           }
                                           return cloudOfferRepository.addOffer(offer)
                                                                      .then(stored => {
                                                                          if (stored) {
                                                                              console.log(`[cloud-offer] new offer ${offer.offer_id} from wallet ${offer.address_key_identifier} (node ${offer.node_id}) for service ${offer.service} received from node ${ws.nodeID}`);
                                                                              newOfferList.push(offer);
                                                                              // how long a node has been a host
                                                                              // counts for its notices
                                                                              return cloudNotice.recordHost(offer);
                                                                          }
                                                                      });
                                       })
                                       .catch(err => console.log(`[cloud-offer] error storing offer ${offer.offer_id}: ${err}`));
        })).then(() => this.propagateOfferList(newOfferList, ws));
    }

    _onNewPeerConnection(ws) {
        if (!ws.nodeConnectionReady) {
            return;
        }

        this.listOffers(undefined, 'create_date desc', 1000)
            .then(offerList => this.sendOfferList(offerList, ws))
            .catch(_ => _);
    }

    _pruneExpiredOffers() {
        return database.getRepository('cloud_offer').removeExpiredOffers();
    }

    initialize() {
        // peer_connection_new has other listeners, keep a reference to
        // remove only this one on stop
        this._newPeerConnectionListener = this._onNewPeerConnection.bind(this);
        eventBus.on('cloud_offer_list', this._onOfferList.bind(this));
        eventBus.on('peer_connection_new', this._newPeerConnectionListener);
        eventBus.on('vpn_exit_forward_update', () => this.republishOffer('vpn_exit')
                                                         .then(offer => offer && console.log(`[cloud-offer] vpn_exit offer published again: ${offer.endpoint.forward ? `through forwarding node ${offer.endpoint.forward.node_id}` : 'direct'}`))
                                                         .catch(error => console.log(`[cloud-offer] vpn_exit offer not published again: ${error}`)));
        task.scheduleTask('cloud_offer_prune', this._pruneExpiredOffers.bind(this), config.CLOUD_OFFER_PRUNE_WAIT_TIME, true);
        return Promise.resolve();
    }

    stop() {
        eventBus.removeAllListeners('cloud_offer_list');
        eventBus.removeAllListeners('vpn_exit_forward_update');
        if (this._newPeerConnectionListener) {
            eventBus.removeListener('peer_connection_new', this._newPeerConnectionListener);
            this._newPeerConnectionListener = null;
        }
        task.removeTask('cloud_offer_prune');
    }
}


export default new CloudOffer();
