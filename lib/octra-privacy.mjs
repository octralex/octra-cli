import crypto from 'node:crypto';
import { pkcs8FromRawEd25519 } from './crypto.mjs';
import { formatOctRaw } from './networks.mjs';

const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export function ed25519SeedToX25519Private(seed32) {
  const seed = Buffer.isBuffer(seed32) ? seed32 : Buffer.from(seed32, 'base64');
  if (seed.length !== 32) throw new Error('Ed25519 seed must be 32 bytes');
  const h = crypto.createHash('sha512').update(seed).digest();
  const xSk = Buffer.from(h.subarray(0, 32));
  xSk[0] &= 248;
  xSk[31] &= 127;
  xSk[31] |= 64;
  return xSk;
}

export function x25519SharedSecret(xSk32, peerPub32) {
  const priv = crypto.createPrivateKey({
    key: Buffer.concat([PKCS8_X25519_PREFIX, xSk32]),
    format: 'der',
    type: 'pkcs8'
  });
  const pub = crypto.createPublicKey({
    key: Buffer.concat([SPKI_X25519_PREFIX, peerPub32]),
    format: 'der',
    type: 'spki'
  });
  return crypto.diffieHellman({ privateKey: priv, publicKey: pub });
}

export function computeStealthTag(shared32) {
  return crypto.createHash('sha256')
    .update(Buffer.concat([shared32, Buffer.from('OCTRA_STEALTH_TAG_V1', 'ascii')]))
    .digest()
    .subarray(0, 16)
    .toString('hex');
}

export function decryptStealthAmount(shared32, encB64) {
  try {
    const raw = Buffer.from(String(encB64 || ''), 'base64');
    if (raw.length !== 68) return null;
    const nonce = raw.subarray(0, 12);
    const ct = raw.subarray(12, 52);
    const tag = raw.subarray(52, 68);
    const dec = crypto.createDecipheriv('aes-256-gcm', shared32, nonce);
    dec.setAuthTag(tag);
    const pt = Buffer.concat([dec.update(ct), dec.final()]);
    if (pt.length < 8) return null;
    const amountRaw = pt.readBigUInt64LE(0);
    const blinding = pt.subarray(8, 40);
    return { amount_raw: amountRaw.toString(), amount: formatOctRaw(amountRaw), blinding_hex: blinding.toString('hex') };
  } catch {
    return null;
  }
}

export function signEncryptedBalanceRequest(address, privateKeyB64) {
  const seed = Buffer.from(String(privateKeyB64 || ''), 'base64');
  const key = pkcs8FromRawEd25519(seed);
  return crypto.sign(null, Buffer.from(`octra_encryptedBalance|${address}`, 'utf8'), key).toString('base64');
}

export async function fetchOctraEncryptedBalance({ rpc, rpcUrl = '', address, privateKeyB64, publicKeyB64, pvacUrl = '' }) {
  const sig = signEncryptedBalanceRequest(address, privateKeyB64);
  let reply;
  if (rpc && typeof rpc.call === 'function') {
    reply = await rpc.call('octra_encryptedBalance', [address, sig, publicKeyB64]);
  } else {
    const r = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'octra_encryptedBalance', params: [address, sig, publicKeyB64] }),
      signal: AbortSignal.timeout(12000)
    });
    reply = await r.json();
  }
  if (reply?.error) {
    return {
      ok: false,
      status: 'unavailable',
      encrypted_balance: null,
      cipher_present: false,
      has_pvac_pubkey: false,
      error: reply.error.message || JSON.stringify(reply.error)
    };
  }
  const res = reply?.result || {};
  const cipher = String(res.cipher || '');
  const hasPvac = Boolean(res.has_pvac_pubkey);
  if (!cipher || cipher === '0') {
    return {
      ok: true,
      status: 'zero',
      encrypted_balance: '0',
      cipher_present: false,
      has_pvac_pubkey: hasPvac
    };
  }
  const bridge = String(pvacUrl || process.env.OCTRA_PVAC_URL || '').trim().replace(/\/+$/, '');
  if (bridge) {
    try {
      const br = await fetch(`${bridge}/api/balance`, { signal: AbortSignal.timeout(4000) });
      if (br.ok) {
        const bj = await br.json();
        if (bj?.encrypted_balance != null) {
          return {
            ok: true,
            status: 'decrypted',
            encrypted_balance: String(bj.encrypted_balance),
            cipher_present: true,
            has_pvac_pubkey: hasPvac,
            source: 'pvac_bridge'
          };
        }
      }
    } catch {}
  }
  return {
    ok: true,
    status: 'pvac_locked',
    encrypted_balance: null,
    cipher_present: true,
    has_pvac_pubkey: hasPvac
  };
}

export async function scanOctraStealthOutputs({ rpc, rpcUrl = '', privateKeyB64, fromEpoch = 0, limit = 100 }) {
  const xSk = ed25519SeedToX25519Private(Buffer.from(String(privateKeyB64 || ''), 'base64'));
  const callPage = async (beforeId) => {
    if (rpc && typeof rpc.call === 'function') {
      return rpc.call('octra_stealthOutputsPage', [fromEpoch, beforeId, Math.min(100, limit)]);
    }
    const r = await fetch(rpcUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'octra_stealthOutputsPage', params: [fromEpoch, beforeId, Math.min(100, limit)] }),
      signal: AbortSignal.timeout(15000)
    });
    return r.json();
  };

  const claimable = [];
  let scanned = 0;
  let beforeId = 0;
  for (let page = 0; page < 5; page++) {
    const reply = await callPage(beforeId);
    if (reply?.error) throw new Error(reply.error.message || JSON.stringify(reply.error));
    const res = reply?.result || {};
    const outputs = Array.isArray(res.outputs) ? res.outputs : [];
    scanned += outputs.length;
    for (const out of outputs) {
      if (Number(out.claimed || 0) !== 0) continue;
      const ephRaw = Buffer.from(String(out.eph_pub || ''), 'base64');
      if (ephRaw.length !== 32) continue;
      let shared;
      try { shared = x25519SharedSecret(xSk, ephRaw); } catch { continue; }
      if (computeStealthTag(shared) !== String(out.stealth_tag || '').toLowerCase()) continue;
      const dec = decryptStealthAmount(shared, out.enc_amount);
      if (!dec) continue;
      claimable.push({
        id: out.id,
        amount: dec.amount,
        amount_raw: dec.amount_raw,
        epoch: out.epoch_id ?? out.epoch ?? null,
        sender: out.sender_addr || '',
        tx_hash: out.tx_hash || ''
      });
    }
    if (!res.has_more || !res.next_before_id) break;
    beforeId = res.next_before_id;
  }
  return { scanned, claimable };
}

export function pvacRequirementMessage(op) {
  return `${op} requires octra's native PVAC-HFHE zero-knowledge prover (hfhe_v1 / rp_v1 / zkzp_v2), which cannot be generated in pure JS. complete ${op} in octra_wallet / webcli, or point OCTRA_PVAC_URL at your local PVAC wallet engine.`;
}
