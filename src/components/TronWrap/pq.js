// Post-quantum (TIP-899) transaction signing: FN-DSA-512 (Falcon-512) and ML-DSA-44.
// TRON carries keys without noble's Falcon header byte and accepts only compressed Falcon signatures
// of at most 667 bytes; the witness goes in the transaction's pq_auth_sig field next to `signature`.
const { createHash } = require('crypto');
const { TronWeb, utils: tronUtils } = require('tronweb');

const SCHEMES = {
  FN_DSA_512: {
    publicKeyLength: 896,
    secretKeyLength: 1280,
    // The Java wallet-cli saves f ‖ g ‖ F ‖ h: the secret key followed by the public key.
    persistedKeyLength: 1280 + 896,
    signatureMinLength: 617,
    signatureMaxLength: 667,
    chainParameter: 'getAllowFnDsa512'
  },
  ML_DSA_44: {
    publicKeyLength: 1312,
    secretKeyLength: 2560,
    persistedKeyLength: 2560,
    signatureMinLength: 2420,
    signatureMaxLength: 2420,
    chainParameter: 'getAllowMlDsa44'
  }
};

const FALCON_PK_HEADER = 0x09;
const FALCON_SK_HEADER = 0x59;
const FALCON_SIG_HEADER = 0x39;
// Oversized Falcon signatures are re-signed; nodes reject anything above signatureMaxLength.
const FALCON_SIGN_ATTEMPTS = 16;

let noble;
function lib() {
  // Loaded on first use so ECDSA-only projects never pay for the PQ code.
  noble ??= {
    falcon512: require('@noble/post-quantum/falcon.js').falcon512,
    ml_dsa44: require('@noble/post-quantum/ml-dsa.js').ml_dsa44
  };
  return noble;
}

function spec(scheme) {
  const s = SCHEMES[scheme];
  if (!s) {
    throw new Error(`Unsupported post-quantum scheme "${scheme}"; expected FN_DSA_512 or ML_DSA_44.`);
  }
  return s;
}

function prefixed(header, body) {
  const out = new Uint8Array(body.length + 1);
  out[0] = header;
  out.set(body, 1);
  return out;
}

function publicKeyOf(scheme, secretKey) {
  const { falcon512, ml_dsa44 } = lib();
  if (scheme === 'ML_DSA_44') return ml_dsa44.getPublicKey(secretKey);
  const pk = falcon512.getPublicKey(prefixed(FALCON_SK_HEADER, secretKey));
  if (pk.length !== SCHEMES.FN_DSA_512.publicKeyLength + 1 || pk[0] !== FALCON_PK_HEADER) {
    throw new Error('Unexpected Falcon-512 public key encoding.');
  }
  return pk.slice(1);
}

/**
 * Key from config: `{ scheme, key }`, where `key` is hex (with or without 0x) of the bare secret key
 * or the bytes the Java wallet-cli saves. The public key is always recomputed from the secret key.
 */
function parsePqKey(config) {
  if (!config || typeof config !== 'object') {
    throw new Error('`pqKey` must be an object: { scheme: "FN_DSA_512" | "ML_DSA_44", key: "<hex>" }.');
  }
  const scheme = config.scheme;
  const s = spec(scheme);
  const hex = typeof config.key === 'string' ? config.key.trim().replace(/^0x/i, '') : '';
  if (!/^(?:[0-9a-fA-F]{2})+$/.test(hex)) {
    throw new Error('`pqKey.key` must be a non-empty hex string.');
  }
  const bytes = Uint8Array.from(Buffer.from(hex, 'hex'));
  if (bytes.length !== s.secretKeyLength && bytes.length !== s.persistedKeyLength) {
    throw new Error(
      `A ${scheme} key is ${s.secretKeyLength} bytes, or ${s.persistedKeyLength} as the Java wallet-cli saves it; got ${bytes.length}.`
    );
  }
  const secretKey = bytes.slice(0, s.secretKeyLength);
  const publicKey = publicKeyOf(scheme, secretKey);
  const stored = bytes.subarray(s.secretKeyLength);
  if (stored.length > 0 && Buffer.compare(Buffer.from(stored), Buffer.from(publicKey)) !== 0) {
    throw new Error(`The saved ${scheme} public key does not belong to its secret key.`);
  }
  return { scheme, publicKey, secretKey, address: addressOf(publicKey) };
}

/** 0x41 ‖ Keccak-256(publicKey)[12..32], Base58Check: the ECDSA rule applied to the PQ public key. */
function addressOf(publicKey) {
  const hash = tronUtils.ethersUtils.keccak256(publicKey).slice(2);
  return TronWeb.address.fromHex('41' + hash.slice(24));
}

// What a node accepts: the compressed header and a length inside the scheme's band. noble can emit
// signatures outside the band, so the signer re-signs until one fits.
function fitsFalconWire(sig) {
  const { signatureMinLength, signatureMaxLength } = SCHEMES.FN_DSA_512;
  return sig.length >= signatureMinLength && sig.length <= signatureMaxLength && sig[0] === FALCON_SIG_HEADER;
}

function signDigest(key, digest) {
  const { falcon512, ml_dsa44 } = lib();
  if (key.scheme === 'ML_DSA_44') return ml_dsa44.sign(digest, key.secretKey);
  const sk = prefixed(FALCON_SK_HEADER, key.secretKey);
  try {
    for (let i = 0; i < FALCON_SIGN_ATTEMPTS; i++) {
      const sig = falcon512.sign(digest, sk);
      if (fitsFalconWire(sig)) return sig;
    }
  } finally {
    sk.fill(0);
  }
  throw new Error(`No Falcon-512 signature of 617-667 bytes after ${FALCON_SIGN_ATTEMPTS} attempts.`);
}

function verifyDigest(scheme, publicKey, digest, signature) {
  const s = spec(scheme);
  if (signature.length < s.signatureMinLength || signature.length > s.signatureMaxLength) return false;
  const { falcon512, ml_dsa44 } = lib();
  try {
    if (scheme === 'ML_DSA_44') return ml_dsa44.verify(signature, digest, publicKey);
    if (signature[0] !== FALCON_SIG_HEADER) return false;
    return falcon512.verify(signature, digest, prefixed(FALCON_PK_HEADER, publicKey));
  } catch {
    return false;
  }
}

/**
 * Adds a pq_auth_sig witness over the txID. The txID is recomputed from raw_data_hex first, so a
 * transaction whose ID does not match its bytes is never signed.
 */
function signTransaction(transaction, key) {
  const rawDataHex = transaction && transaction.raw_data_hex;
  if (typeof rawDataHex !== 'string' || typeof transaction.txID !== 'string') {
    throw new Error('Transaction must carry raw_data_hex and txID to be signed with a post-quantum key.');
  }
  const digest = createHash('sha256').update(Buffer.from(rawDataHex, 'hex')).digest();
  if (digest.toString('hex') !== transaction.txID.toLowerCase()) {
    throw new Error('Transaction txID does not match sha256(raw_data_hex); refusing to sign.');
  }
  const signature = signDigest(key, digest);
  if (!verifyDigest(key.scheme, key.publicKey, digest, signature)) {
    throw new Error(`${key.scheme} signature did not verify; not used.`);
  }
  const witness = {
    scheme: key.scheme,
    public_key: Buffer.from(key.publicKey).toString('hex'),
    signature: Buffer.from(signature).toString('hex')
  };
  return {
    ...transaction,
    // TronWeb's broadcast requires a signature array; a pure-PQ transaction has an empty one.
    signature: transaction.signature || [],
    pq_auth_sig: [...(transaction.pq_auth_sig || []), witness]
  };
}

/** Throws unless the network's chain parameter enables the scheme; nodes reject the witness otherwise. */
async function assertSchemeEnabled(tronWeb, scheme) {
  const { chainParameter } = spec(scheme);
  const params = await tronWeb.trx.getChainParameters();
  const value = (params || []).find(p => p.key === chainParameter)?.value;
  if (value !== 1) {
    throw new Error(
      `This network does not accept ${scheme} signatures: chain parameter ${chainParameter} is ${value ?? 'unset'}.`
    );
  }
}

module.exports = {
  SCHEMES,
  parsePqKey,
  addressOf,
  signTransaction,
  assertSchemeEnabled,
  verifyDigest,
  fitsFalconWire
};
