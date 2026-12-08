<h1 align="center">
  <br>
  <a href="#"><img src="https://github.com/millix/millix-wallet/blob/master/app/icon.png?raw=true" alt="millix node" width="200"></a>
  <br>
  millix node <small>v1.26.4</small>
  <br>
</h1>

## Main Features

- DAG-backed cryptocurrency
- Multiple wallet creation and management in-app
- Easy to send and receive transactions
- [BIP32](https://github.com/bitcoin/bips/blob/master/bip-0032.mediawiki) Hierarchical deterministic (HD) address generation and wallet backups
- Device-based security: all private keys are stored locally, not in the cloud
- Support for testnet
- Mnemonic ([BIP39](https://github.com/bitcoin/bips/blob/master/bip-0039.mediawiki)) support for wallet backups
- Support [macOS](?#), [Linux](?#), [Windows](?#) devices

## About millix

### Principles

- Currencies should not be created with debt.
- Currencies should operate at infinite scale.
- Currencies should work the same throughout the entire spectrum of transaction values.
- Currencies should be exchanged with no fee. 
- Currencies should be functional without carrying the weight of every previous transaction.
- Modern currencies should be at least as simple to use as primitive currencies.
- Implementing a digital currency into a process should be nearly the same effort as implementing paper cash into a process, where any additional difficulty implementing a digital currency is indisputably offset by benefits. 
- Simplicity at the edge is the only possible with equal simplicity in the foundation.
- Currencies are a product chosen by customers and supported by professionals. Customers and professionals require services and support.
- The cost of securing value can't exceed the value it secures.
- Decreasing a currency's value with inflation should not dilute the value of savers.
- Increasing a currency's market value should be proportionate to increases in its' fundamental value.
- Participants that increase fundamental value should be algorithmically incentivized. 


## Installation


## Install nodejs 16
```
 sudo apt update
 sudo apt -y install curl dirmngr apt-transport-https lsb-release ca-certificates build-essential
 curl -sL https://deb.nodesource.com/setup_16.x | sudo -E bash -
 sudo apt-get -y install nodejs
 node --version (check version: should be 16.x.x)
 ```
 
## Clone millix-node code
```
git clone https://github.com/millix/millix-node.git
````

## Run millix-node
```
npm install
sudo chmod +x run-millix-node.sh
sh run-millix-node.sh
```

## Normal and enterprise version

millix-node comes in two versions. They are the same node and speak the same protocol; they differ in where the ledger is kept.

| | normal version | enterprise version |
|---|---|---|
| ledger | SQLite files in the data folder | a MySQL server (8.0.19 or newer) |
| build | `npm run dist` → `dist/` | `npm run dist:enterprise` → `dist-enterprise/` |
| needs | nothing else | a MySQL server the node can reach |
| made for | a wallet, a node on a desktop or a small server | a large ledger, many clients at once, a database on a machine of its own |

The engine is one setting, `DATABASE_ENGINE` (`sqlite` or `mysql`). Each build starts with its own engine; a node run from source (`npm start`, `run-millix-node.sh`) starts with `sqlite`. Either can be told otherwise at start, by environment or by argument:

| environment | argument | |
|---|---|---|
| `MILLIX_DATABASE_ENGINE` | `--database-engine` | `sqlite` or `mysql` |
| `MILLIX_DATABASE_HOST` | `--database-host` | the MySQL server (default `127.0.0.1`) |
| `MILLIX_DATABASE_PORT` | `--database-port` | default `3306` |
| `MILLIX_DATABASE_SOCKET` | `--database-socket` | a socket file, in place of host and port |
| `MILLIX_DATABASE_USER` | `--database-user` | default `millix` |
| `MILLIX_DATABASE_PASSWORD_FILE` | `--database-password-file` | a file that holds the password and that only the node's user can read |
| `MILLIX_DATABASE_PASSWORD` | (none) | the password itself; it is never taken on the command line and never written to a log |
| `MILLIX_DATABASE_NAME` | `--database-name` | the main database (default `millix`, on the test network `millix_testnet`) |
| `MILLIX_DATABASE_SSL` | `--database-ssl` | `true`: an encrypted connection; `false`: none. A server on the same computer is reached encrypted by default |
| `MILLIX_DATABASE_SSL_CA` | `--database-ssl-ca` | the certificate authority's file: encrypted, and the server's certificate is checked |
| `MILLIX_DATABASE_CONNECTION_LIMIT` | `--database-connection-limit` | connections to each database (default twice the processor cores, 64 at most) |
| `MILLIX_DATABASE_READ_HOST`, `MILLIX_DATABASE_READ_PORT` | `--database-read-host`, `--database-read-port` | a replica for reads that may lag |

### Setting up the enterprise version

On the MySQL server, once (the node's user may make and use every database whose name begins with `millix`, and nothing else):
```
CREATE USER 'millix'@'%' IDENTIFIED BY '<a password>';
GRANT ALL PRIVILEGES ON `millix%`.* TO 'millix'@'%';
```
Then start the node:
```
npm install
npm run dist:enterprise
cp -R dist-enterprise ~/millix-enterprise && echo '{"private": true}' > ~/millix-enterprise/package.json
echo '<a password>' > ~/millix-database-password && chmod 600 ~/millix-database-password
node ~/millix-enterprise/index.dist.js --database-host <server> --database-password-file ~/millix-database-password
```
The built folder runs on its own, as `dist/` does; the `package.json` marks its root, where the node finds its SQLite addon (`build/node_sqlite3.node`, for the work queues it keeps in the data folder).

Or from source: `MILLIX_DATABASE_ENGINE=mysql MILLIX_DATABASE_HOST=<server> MILLIX_DATABASE_PASSWORD_FILE=~/millix-database-password sh run-millix-node.sh`

At its first start the node makes its databases, tables, indexes and stored procedures itself: the main database (`millix`), one for each shard (`millix_shard_…`) and one for the job engine (`millix_job_engine`). The node's keys and its work queues stay in the data folder, as in the normal version. One node uses one set of databases: do not point two nodes at the same ones.

`docker/docker-compose.enterprise.yml` starts a MySQL server and a node that uses it.

A node does not move its ledger from one engine to the other: a node started on an empty MySQL server syncs its ledger from the network, as a new node does.

### What the enterprise version does differently

- A transaction is stored by one stored procedure in one database transaction (`scripts/mysql/procedure.sql`); the normal version sends some thirty statements for it. Transactions that have nothing to do with each other are stored at the same time, each on a connection of its own.
- The shards are databases on one server, so one statement can read across them.
- The indexes are MySQL's own (`scripts/initialize-millix-mysql.sql`, `scripts/initialize-millix-shard-mysql.sql`). A wallet's balance, its spendable outputs and its transaction list read covering indexes (every column they need is in the index, so no row is read), and on MySQL those statements name their index (`database/mysql/index-hint.js`): MySQL's planner, left to itself, takes a narrower index for a busy wallet and reads every row behind it.
- Changes to its schema are in `scripts/migration/mysql`, in MySQL's own SQL, beside the normal version's in `scripts/migration`.

### Tests and benchmark

`npm test` runs on SQLite. The same tests run on MySQL with `MILLIX_DATABASE_ENGINE=mysql` and the settings above pointing at a test server; each test makes a database of its own (`millix_t_…`) and drops it.

`npm run benchmark -- --folder <a folder of its own>` runs the same ledger workload on the engine the settings name and writes its figures to a file (`benchmark/ledger-benchmark.js` says what it measures). On MySQL it wants `MILLIX_DATABASE_NAME` set to a database of its own.

## How to Contribute

Anyone and everyone is welcome to contribute. Please take a moment to review the [guidelines for contributing](CONTRIBUTING.md).

- [bug reports](CONTRIBUTING.md#bugs)
- [feature requests](CONTRIBUTING.md#features)
- [pull requests](CONTRIBUTING.md#pull-requests)

### getting started 

1. Clone repo and create a new branch: `$ git checkout git@github.com:millix/millix-node.git -b <<name_for_new_branch>>`.
2. Make changes and test
3. Submit Pull Request with comprehensive description of changes

## run in testnet
update core/config/environment.js and set test mode to true
```
environment['MODE_TEST_NETWORK']          = false;
```

## Release Schedules

Copay uses the `MAJOR.MINOR.BATCH` convention for versioning. Any release that adds features should modify the MINOR or MAJOR number.

### Bug Fixing Releases

We release bug fixes as soon as possible for all platforms. There is no coordination so all platforms are updated at the same time.

## Support

Please see [Support requests](CONTRIBUTING.md#support)

## License

Copay is released under the MIT License. Please refer to the [LICENSE](LICENSE) file that accompanies this project for more information including complete terms and conditions.
