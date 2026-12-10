// The repositories on MySQL, by the same names as ../repositories.js
import API from './api';
import Address from './address';
import CloudBroker from './cloud-broker';
import CloudNotice from './cloud-notice';
import CloudOffer from './cloud-offer';
import CloudPass from './cloud-pass';
import Config from './config';
import Escrow from './escrow';
import Job from './job';
import Keychain from './keychain';
import Node from './node';
import Normalization from './normalization';
import Schema from './schema';
import Shard from './shard';
import Transaction from './transaction';
import Wallet from './wallet';

// the file each comes from (the start's log names it)
export const REPOSITORY_FILES = {
    API           : 'database/repositories/mysql/api.js',
    Address       : 'database/repositories/mysql/address.js',
    CloudBroker   : 'database/repositories/mysql/cloud-broker.js',
    CloudNotice   : 'database/repositories/mysql/cloud-notice.js',
    CloudOffer    : 'database/repositories/mysql/cloud-offer.js',
    CloudPass     : 'database/repositories/mysql/cloud-pass.js',
    Config        : 'database/repositories/mysql/config.js',
    Escrow        : 'database/repositories/mysql/escrow.js',
    Job           : 'database/repositories/mysql/job.js',
    Keychain      : 'database/repositories/mysql/keychain.js',
    Node          : 'database/repositories/mysql/node.js',
    Normalization : 'database/repositories/mysql/normalization.js',
    Schema        : 'database/repositories/mysql/schema.js',
    Shard         : 'database/repositories/mysql/shard.js',
    Transaction   : 'database/repositories/mysql/transaction.js',
    Wallet        : 'database/repositories/mysql/wallet.js'
};

export {
    API, Address, CloudBroker, CloudNotice, CloudOffer, CloudPass, Config, Escrow, Job, Keychain, Node, Normalization, Schema, Shard, Transaction, Wallet
};
