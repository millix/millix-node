import ecdsa from 'secp256k1';
import base58 from 'bs58';
import objectHash from './object-hash';

// Choose once at startup. Only the public verification operations use the
// optional addon. A failed check must never trigger a second verifier.
let nativeVerifier;
try {
    nativeVerifier = require('secp256k1-verify/bindings');
}
catch {
    // The existing library also works on hosts without a matching addon.
}
export const validationVerifier = nativeVerifier ? 'secp256k1-verify/native' : 'secp256k1';


export function signWithPrivateKeyObject(messageBuffer, exPrivKey) {
    const privateKey    = exPrivKey.privateKey;
    const privKeyBuffer = privateKey.toBuffer({size: 32});
    const result        = ecdsa.sign(objectHash.getHashBuffer(messageBuffer, true), privKeyBuffer);
    return base58.encode(result.signature);
}

export function sign(hash, privKey, format) {
    const result = ecdsa.sign(hash, privKey);
    if(format === 'hex'){
        return result.signature.toString('hex');
    } else if(format === 'buffer'){
        return result.signature;
    }
    return base58.encode(result.signature);
}


export function publicKeyVerify(publicKey, forValidation = false) {
    return (forValidation && nativeVerifier ? nativeVerifier : ecdsa).publicKeyVerify(publicKey);
}

export function verifyBuffer(hash, signature, publicKey, forValidation = false) {
    try {
        if (forValidation && nativeVerifier) {
            return nativeVerifier.ecdsaVerify(signature, hash, publicKey);
        }
        return ecdsa.verify(hash, signature, publicKey);
    }
    catch (e) {
        console.log('signature verification exception: ' + e.toString());
        return false;
    }
}

export function verify(hash, b58Signature, b58PublicKey, forValidation = false) {
    return verifyBuffer(hash, base58.decode(b58Signature), base58.decode(b58PublicKey), forValidation);
}

export default {
    sign,
    signWithPrivateKeyObject,
    publicKeyVerify,
    verify,
    verifyBuffer
};

