const { expect } = require('chai');
const { createHash } = require('crypto');
const { TronWeb, utils: tronUtils } = require('tronweb');
const pq = require('../src/components/TronWrap/pq');
// java-tron's FNDSA512 logic on BouncyCastle: keys, address and a signature as a TRON node makes them.
const tron = require('./pq/falcon512-bc.json');

const { ml_dsa44 } = require('@noble/post-quantum/ml-dsa.js');

function unsignedTransfer(ownerBase58) {
  const raw_data = {
    contract: [
      {
        parameter: {
          value: {
            amount: 1,
            owner_address: TronWeb.address.toHex(ownerBase58),
            to_address: '41e552f6487585c2b58bc2c9bb4492bc1f17132cd0'
          },
          type_url: 'type.googleapis.com/protocol.TransferContract'
        },
        type: 'TransferContract'
      }
    ],
    ref_block_bytes: '0a1b',
    ref_block_hash: 'c1e5f0a1d2b3c4d5',
    expiration: 1753180800000,
    timestamp: 1753180740000
  };
  const pb = tronUtils.transaction.txJsonToPb({ raw_data });
  return {
    raw_data,
    raw_data_hex: tronUtils.transaction.txPbToRawDataHex(pb).toLowerCase(),
    txID: tronUtils.transaction.txPbToTxID(pb).replace(/^0x/, '')
  };
}

describe('post-quantum signing (TIP-899)', () => {
  const persisted = tron.privateKeyHex + tron.publicKeyHex;

  it("loads java-tron's Falcon key as the bare secret key or the Java CLI's saved bytes", () => {
    for (const key of [tron.privateKeyHex, persisted, '0x' + persisted]) {
      const k = pq.parsePqKey({ scheme: 'FN_DSA_512', key });
      expect(k.address).to.equal(tron.addressBase58);
      expect(Buffer.from(k.publicKey).toString('hex')).to.equal(tron.publicKeyHex);
    }
  });

  it('verifies a signature made by java-tron', () => {
    const ok = pq.verifyDigest(
      'FN_DSA_512',
      Buffer.from(tron.publicKeyHex, 'hex'),
      Buffer.from(tron.txIdHex, 'hex'),
      Buffer.from(tron.signatureHex, 'hex')
    );
    expect(ok).to.equal(true);
  });

  it('refuses a saved key whose public key does not match, an unknown scheme and bad lengths', () => {
    const wrongPk = tron.privateKeyHex + 'ab'.repeat(896);
    expect(() => pq.parsePqKey({ scheme: 'FN_DSA_512', key: wrongPk })).to.throw(/does not belong/);
    expect(() => pq.parsePqKey({ scheme: 'RSA', key: tron.privateKeyHex })).to.throw(/Unsupported/);
    expect(() => pq.parsePqKey({ scheme: 'FN_DSA_512', key: '00'.repeat(32) })).to.throw(/1280 bytes/);
  });

  for (const scheme of ['FN_DSA_512', 'ML_DSA_44']) {
    it(`adds a ${scheme} witness over the txID and keeps the transaction otherwise unchanged`, () => {
      const key =
        scheme === 'FN_DSA_512'
          ? pq.parsePqKey({ scheme, key: tron.privateKeyHex })
          : pq.parsePqKey({ scheme, key: Buffer.from(ml_dsa44.keygen().secretKey).toString('hex') });
      const tx = unsignedTransfer(key.address);
      const signed = pq.signTransaction(tx, key);
      expect(signed.txID).to.equal(tx.txID);
      expect(signed.signature).to.deep.equal([]);
      expect(signed.pq_auth_sig).to.have.length(1);
      const [w] = signed.pq_auth_sig;
      expect(w.scheme).to.equal(scheme);
      expect(w.public_key).to.equal(Buffer.from(key.publicKey).toString('hex'));
      const digest = createHash('sha256').update(Buffer.from(tx.raw_data_hex, 'hex')).digest();
      expect(pq.verifyDigest(scheme, key.publicKey, digest, Buffer.from(w.signature, 'hex'))).to.equal(true);
      expect(Buffer.from(w.signature, 'hex').length).to.be.at.most(pq.SCHEMES[scheme].signatureMaxLength);
    });
  }

  it('keeps only Falcon signatures the node accepts: 617-667 bytes with the compressed header', () => {
    const sig = (length, header = 0x39) => Uint8Array.from({ length }, (_, i) => (i === 0 ? header : 0));
    expect(pq.fitsFalconWire(sig(616))).to.equal(false);
    expect(pq.fitsFalconWire(sig(617))).to.equal(true);
    expect(pq.fitsFalconWire(sig(667))).to.equal(true);
    expect(pq.fitsFalconWire(sig(668))).to.equal(false);
    expect(pq.fitsFalconWire(sig(640, 0x29))).to.equal(false);
  });

  it('refuses to sign when the txID does not match raw_data_hex', () => {
    const key = pq.parsePqKey({ scheme: 'FN_DSA_512', key: tron.privateKeyHex });
    const tx = { ...unsignedTransfer(key.address), txID: '00'.repeat(32) };
    expect(() => pq.signTransaction(tx, key)).to.throw(/txID does not match/);
  });

  it('checks the chain parameter before signing', async () => {
    const node = value => ({ trx: { getChainParameters: async () => [{ key: 'getAllowFnDsa512', value }] } });
    await pq.assertSchemeEnabled(node(1), 'FN_DSA_512');
    let error;
    try {
      await pq.assertSchemeEnabled(node(0), 'FN_DSA_512');
    } catch (e) {
      error = e;
    }
    expect(error && error.message).to.match(/getAllowFnDsa512 is 0/);
  });
});
