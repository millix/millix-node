const path       = require('path');
const webpack    = require('webpack');
const CopyPlugin = require('copy-webpack-plugin');

// the version that is built: 'sqlite', the normal version (npm run dist, in
// ./dist), or 'mysql', the enterprise version (npm run dist:enterprise, in
// ./dist-enterprise). it is the engine the built node starts with when
// nothing else is said (core/config/config.js DATABASE_ENGINE).
const databaseEngine = process.env.MILLIX_BUILD_DATABASE_ENGINE || 'sqlite';
if (!['sqlite', 'mysql'].includes(databaseEngine)) {
    throw new Error(`MILLIX_BUILD_DATABASE_ENGINE: sqlite or mysql, not ${databaseEngine}`);
}

module.exports = {
    target : 'node',
    mode   : 'development',
    entry  : './index.js',
    output : {
        filename: 'index.dist.js',
        path    : path.resolve(__dirname, databaseEngine === 'mysql' ? './dist-enterprise' : './dist')
    },
    devtool: 'inline-source-map',
    watch  : false,
    resolve: {
        alias: {
            [path.join(__dirname, 'node_modules/sqlite3/lib/sqlite3-binding.js')]: path.join(__dirname, 'database/sqlite3/sqlite3-binding.js')
        }
    },
    module : {
        rules: [
            {
                test   : /\.m?js$/,
                exclude: /node_modules/,
                use    : {
                    loader : 'babel-loader',
                    options: {
                        presets    : [
                            '@babel/preset-env'
                        ],
                        plugins    : [
                            [
                                '@babel/plugin-transform-runtime',
                                {
                                    'regenerator': true
                                }
                            ]
                        ],
                        sourceMaps : 'inline',
                        retainLines: true
                    }
                },
                resolve: {
                    extensions: [
                        '.js',
                        '.mjs'
                    ]
                }
            }
        ]
    },
    plugins: [
        new webpack.DefinePlugin({__MILLIX_DATABASE_ENGINE__: JSON.stringify(databaseEngine)}),
        new CopyPlugin({
            patterns: [
                {
                    from: 'node_modules/sqlite3/build/**/node_sqlite3.node',
                    to  : 'build/node_sqlite3.node'
                },
                // the enterprise version makes its databases at its first
                // start from these, read beside the built file: each
                // database's schema, the stored procedures and the indexes
                // (scripts/mysql), and its schema changes
                // (scripts/migration/mysql)
                ...(databaseEngine === 'mysql' ? [
                    {
                        from: 'scripts/mysql/schema',
                        to  : 'scripts/mysql/schema'
                    },
                    {
                        from: 'scripts/mysql/procedures',
                        to  : 'scripts/mysql/procedures'
                    },
                    {
                        from: 'scripts/mysql/indexes',
                        to  : 'scripts/mysql/indexes'
                    },
                    {
                        from: 'scripts/migration/mysql',
                        to  : 'scripts/migration/mysql'
                    }
                ] : [])
            ]
        })
    ]
};
