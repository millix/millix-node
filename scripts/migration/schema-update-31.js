import Migration from './migration';

// migrations 24 to 28 named the parties of the escrow and tangled cloud tables
// by node id (node_id) when they were first written, and were rewritten in
// place to name them by wallet key identifier. a database that ran a first
// version keeps the old column, since the rewrites only create a table that is
// not there. this migration renames the old column of each such table to the
// name the node uses, on whatever mix of first and rewritten versions a
// database ran.
//
// the rows a node copies from the network (offers, notices, the first and last
// offer date of a host) were signed in the old format, which the node now
// refuses: they are dropped, and come again from the network. the node's own
// records (its escrows, a broker's receipts, hosts, payouts and trial block
// list) are kept as they are.
export const RENAME_LIST = [
    {
        table : 'cloud_offer',
        column: 'address_key_identifier',
        copy  : true,
        index : {
            drop  : 'idx_cloud_offer_node_id_service',
            create: 'CREATE UNIQUE INDEX IF NOT EXISTS idx_cloud_offer_address_key_identifier_service ON cloud_offer (address_key_identifier, service);'
        }
    },
    {
        table : 'escrow',
        column: 'payee_key_identifier'
    },
    {
        table : 'cloud_broker_receipt',
        column: 'address_key_identifier',
        index : {
            drop  : 'idx_cloud_broker_receipt_node_id',
            create: 'CREATE INDEX IF NOT EXISTS idx_cloud_broker_receipt_address_key_identifier ON cloud_broker_receipt (address_key_identifier);'
        }
    },
    {
        table : 'cloud_broker_host',
        column: 'address_key_identifier'
    },
    {
        table : 'cloud_broker_payout',
        column: 'address_key_identifier',
        index : {
            drop  : 'idx_cloud_broker_payout_node_id',
            create: 'CREATE INDEX IF NOT EXISTS idx_cloud_broker_payout_address_key_identifier ON cloud_broker_payout (address_key_identifier);'
        }
    },
    {
        table : 'cloud_notice',
        column: 'address_key_identifier',
        copy  : true
    },
    {
        table : 'cloud_host',
        column: 'address_key_identifier',
        copy  : true
    },
    {
        table : 'cloud_broker_trial_block',
        column: 'address_key_identifier'
    }
];

export default new (class Migrate extends Migration {

    // the statements for one table whose columns are columnList
    static renameStatements({table, column, copy, index}, columnList) {
        if (!columnList.includes('node_id') || columnList.includes(column)) {
            return [];
        }
        const statementList = [];
        if (copy) {
            statementList.push(`DELETE FROM ${table};`);
        }
        if (index) {
            statementList.push(`DROP INDEX IF EXISTS ${index.drop};`);
        }
        statementList.push(`ALTER TABLE ${table} RENAME COLUMN node_id TO ${column};`);
        if (index) {
            statementList.push(index.create);
        }
        return statementList;
    }

    columnList(db, table) {
        return new Promise((resolve, reject) => {
            db.all(`PRAGMA table_info(${table})`, (err, rows) => {
                if (err) {
                    return reject(err);
                }
                resolve(rows.map(row => row.name));
            });
        });
    }

    async migrate(db, migrationFile) {
        const statementList = [];
        for (const rename of RENAME_LIST) {
            statementList.push(...Migrate.renameStatements(rename, await this.columnList(db, rename.table)));
        }
        return this.runMigrateScript(db, migrationFile, {rename: statementList.join('\n')});
    }
});
