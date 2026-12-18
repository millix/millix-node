// Webpack bundles the JS wrapper. Load only its own binary beside the bundle.
const addon = require('bindings')({module_root: __dirname, bindings: 'validation-secp256k1'});
module.exports = require('secp256k1-verify/lib')(new addon.Secp256k1());
