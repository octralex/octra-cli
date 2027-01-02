import crypto from 'node:crypto';
import { CIRCLE_RE, ensure, openGcm, pkcs8FromRawEd25519, sealGcm, useAndWipe } from './crypto-kdf.js';
import { CryptoError, errorMessage, ProtocolError, RpcError, ValidationError } from './errors.js';
import { formatOctRaw } from './networks.js';
import { Rpc } from './rpc-core.js';
import { assertSafeRpcEndpoint, isLoopbackUrl, pinnedFetch, readBoundedJson } from './ssrf.js';
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const FIELD_P = (1n << 255n) - 19n;
const [STEALTH_ENVELOPE_BYTES, MAX_STEALTH_PAGES] = [68, 5];
const [PVAC_OPS, MAX_PVAC_REPLY_BYTES] = [['encrypt', 'decrypt', 'stealth', 'claim'], 1024 * 1024];
const isKey32 = buf => Buffer.isBuffer(buf) && buf.length === 32;
let pvacEngineAdapter = null;
export function registerPvacEngine(engine) {
  pvacEngineAdapter = engine || null;
}
export const getPvacEngine = () => pvacEngineAdapter;
export function rpcReader(rpc, rpcUrl) {
  if (typeof rpc?.call === 'function') return (method, params) => rpc.call(method, params);
  const direct = new Rpc(rpcUrl);
  return (method, params) => direct.call(method, params, 1);
}
export function requireResult(reply, method) {
  const failure = reply?.error;
  ensure(!failure, String(failure?.message || JSON.stringify(failure)), RpcError);
  ensure(reply?.result && typeof reply.result === 'object', `invalid ${method} reply`, RpcError);
  return reply.result;
}
function modPow(base, exp, mod) {
  let [res, b, e] = [1n, ((base % mod) + mod) % mod, exp];
  while (e > 0n) {
    if (e & 1n) res = (res * b) % mod;
    b = (b * b) % mod;
    e >>= 1n;
  }
  return res;
}
export function ed25519PubToX25519(edPub32) {
  ensure(isKey32(edPub32), 'Ed25519 public key must be 32 bytes', CryptoError);
  let y = 0n;
  for (let i = 31; i >= 0; i--) y = (y << 8n) | BigInt(i === 31 ? edPub32[i] & 0x7f : edPub32[i]);
  ensure(y < FIELD_P && y !== 1n, 'invalid Ed25519 public key point', CryptoError);
  const oneMinusY = (1n - y + FIELD_P) % FIELD_P;
  const u = ((1n + y) * modPow(oneMinusY, FIELD_P - 2n, FIELD_P)) % FIELD_P;
  ensure(u !== 0n, 'degenerate X25519 public key rejected', CryptoError);
  const out = Buffer.alloc(32);
  let cur = u;
  for (let i = 0; i < 32; i++) {
    out[i] = Number(cur & 0xffn);
    cur >>= 8n;
  }
  return out;
}
export function ed25519SeedToX25519Private(seed32) {
  const raw = Buffer.isBuffer(seed32) ? Buffer.from(seed32) : Buffer.from(String(seed32 || ''), 'base64');
  return useAndWipe(raw, seed => {
    ensure(seed.length >= 32, 'Ed25519 seed must be 32 bytes', CryptoError);
    return useAndWipe(crypto.createHash('sha512').update(seed.subarray(0, 32)).digest(), digest => {
      const xSk = Buffer.from(digest.subarray(0, 32));
      xSk[0] &= 248;
      xSk[31] = (xSk[31] & 127) | 64;
      return xSk;
    });
  });
}
const x25519PrivateKey = xSk32 =>
  useAndWipe(Buffer.concat([PKCS8_X25519_PREFIX, xSk32]), key => crypto.createPrivateKey({ key, format: 'der', type: 'pkcs8' }));
function x25519AgreeRaw(privateKey, peerPub32) {
  ensure(isKey32(peerPub32), 'X25519 keys must be 32 bytes', CryptoError);
  try {
    const der = { key: Buffer.concat([SPKI_X25519_PREFIX, peerPub32]), format: 'der', type: 'spki' };
    const shared = crypto.diffieHellman({ privateKey, publicKey: crypto.createPublicKey(der) });
    ensure(!shared.every(b => b === 0), 'X25519 low-order point rejected', CryptoError);
    return shared;
  } catch (err) {
    if (err instanceof CryptoError) throw err;
    throw new CryptoError('X25519 key agreement failed', { cause: err });
  }
}
export function x25519SharedSecret(xSk32, peerPub32) {
  ensure(isKey32(xSk32) && isKey32(peerPub32), 'X25519 keys must be 32 bytes', CryptoError);
  return x25519AgreeRaw(x25519PrivateKey(xSk32), peerPub32);
}
export function stealthSharedSecret(xSk32, peerPub32) {
  return useAndWipe(x25519SharedSecret(xSk32, peerPub32), raw => crypto.createHash('sha256').update(raw).digest());
}
export function generateEphemeralX25519() {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('x25519');
  const xSk32 = useAndWipe(privateKey.export({ format: 'der', type: 'pkcs8' }), der => Buffer.from(der.subarray(-32)));
  const pubRaw = publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
  return { xSk32, xPub32: Buffer.from(pubRaw) };
}
export function computeStealthTag(shared32) {
  ensure(isKey32(shared32), 'stealth shared secret must be 32 bytes', CryptoError);
  const digest = crypto.createHash('sha256').update(shared32).update('OCTRA_STEALTH_TAG_V1', 'ascii').digest();
  return digest.subarray(0, 16).toString('hex');
}
export function computeClaimSecret(shared32) {
  ensure(isKey32(shared32), 'stealth shared secret must be 32 bytes', CryptoError);
  return crypto.createHash('sha256').update(shared32).update('OCTRA_CLAIM_SECRET_V1', 'ascii').digest();
}
export function computeClaimPub(claimSecret32, address) {
  ensure(isKey32(claimSecret32), 'claim secret must be 32 bytes', CryptoError);
  ensure(CIRCLE_RE.test(address), 'valid Octra address required for claim_pub');
  return crypto
    .createHash('sha256')
    .update(claimSecret32)
    .update(address, 'utf8')
    .update('OCTRA_CLAIM_BIND_V1', 'ascii')
    .digest();
}
export function encryptStealthAmount(shared32, amountRaw, blinding32) {
  ensure(isKey32(shared32) && isKey32(blinding32), 'shared secret and blinding must be 32 bytes', CryptoError);
  const units = BigInt(amountRaw);
  ensure(units > 0n && units <= 1000000000000000n, 'invalid stealth raw amount');
  const plain = Buffer.alloc(40);
  plain.writeBigUInt64LE(units, 0);
  blinding32.copy(plain, 8);
  return useAndWipe(plain, () => {
    const nonce = crypto.randomBytes(12);
    const sealed = sealGcm(shared32, nonce, plain);
    return Buffer.concat([nonce, sealed]).toString('base64');
  });
}
function openStealthAmount(shared32, encB64) {
  ensure(isKey32(shared32), 'stealth shared secret must be 32 bytes');
  const raw = Buffer.from(String(encB64 || ''), 'base64');
  const sized = raw.length === STEALTH_ENVELOPE_BYTES;
  ensure(sized, `encrypted stealth amount must be ${STEALTH_ENVELOPE_BYTES} bytes, got ${raw.length}`, CryptoError);
  return useAndWipe(openGcm(shared32, raw.subarray(0, 12), raw.subarray(12)), plain => {
    const units = plain.readBigUInt64LE(0);
    return { amount_raw: units.toString(), amount: formatOctRaw(units), blinding_hex: plain.toString('hex', 8) };
  });
}
export function decryptStealthAmount(shared32, encB64, onReject = null) {
  try {
    return openStealthAmount(shared32, encB64);
  } catch (err) {
    if (!(err instanceof CryptoError)) throw err;
    return (onReject?.(err), null);
  }
}
export function signEncryptedBalanceRequest(address, privateKeyB64) {
  ensure(CIRCLE_RE.test(address), 'valid Octra address required for an encrypted balance request');
  const key = pkcs8FromRawEd25519(String(privateKeyB64 || ''));
  return crypto.sign(null, Buffer.from(`octra_encryptedBalance|${address}`, 'utf8'), key).toString('base64');
}
async function callPvacBridge(bridgeUrl, route, allowRemote, options) {
  const safeUrl = assertSafeRpcEndpoint(String(bridgeUrl || '').trim());
  const parsed = new URL(safeUrl);
  ensure(!parsed.search && !parsed.hash, 'PVAC bridge URL must not include query parameters or fragments');
  const loopback = isLoopbackUrl(safeUrl);
  ensure(allowRemote || loopback, 'PVAC bridge must run on this computer (use a localhost or 127.0.0.1 URL)');
  ensure(loopback || parsed.protocol === 'https:', 'remote PVAC bridge must use https://');
  const cfg = { allowPrivate: loopback, requireHttps: !loopback, maxBytes: MAX_PVAC_REPLY_BYTES, label: 'PVAC response' };
  let res = null;
  let reply;
  try {
    res = await pinnedFetch(`${safeUrl.replace(/\/+$/, '')}/api/${route}`, options, cfg);
    reply = await readBoundedJson(res, MAX_PVAC_REPLY_BYTES, 'PVAC response');
  } catch (err) {
    if (err instanceof ValidationError) throw err;
    const reason = res ? `invalid reply (HTTP ${res.status})` : errorMessage(err);
    const advice = options.method === 'POST' ? '. check the wallet history before trying again' : '';
    throw new RpcError(`PVAC bridge ${route} request failed: ${reason}${advice}`, { cause: err });
  }
  const failure = reply?.error?.message || reply?.error;
  ensure(res.ok && !failure, String(failure || `PVAC bridge answered HTTP ${res.status}`), RpcError);
  return reply;
}
async function readPvacBalance(bridgeUrl, allowRemote) {
  const { encrypted_balance: b } =
    (await callPvacBridge(bridgeUrl, 'balance', allowRemote, { signal: AbortSignal.timeout(4000) })) || {};
  const text = typeof b === 'string' ? b.trim() : typeof b === 'number' && Number.isFinite(b) ? String(b) : '';
  ensure(/^\d+(?:\.\d+)?$/.test(text), 'PVAC bridge returned invalid encrypted balance', RpcError);
  return text;
}
export async function submitPvacAction(bridgeUrl, op, body, { allowRemote = false } = {}) {
  ensure(PVAC_OPS.includes(op), `unsupported PVAC operation (expected ${PVAC_OPS.join(', ')})`);
  const headers = { 'Content-Type': 'application/json' };
  const request = { method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(60000) };
  return callPvacBridge(bridgeUrl, op, allowRemote, request);
}
export async function fetchOctraEncryptedBalance(options) {
  const { rpc, rpcUrl = '', address, privateKeyB64, publicKeyB64, pvacUrl = '', allowRemotePvac = false } = options;
  const read = rpcReader(rpc, rpcUrl);
  const sig = signEncryptedBalanceRequest(address, privateKeyB64);
  const reply = await read('octra_encryptedBalance', [address, sig, publicKeyB64]);
  const hidden = { encrypted_balance: null, cipher_present: false, has_pvac_pubkey: false };
  let result;
  try {
    result = requireResult(reply, 'octra_encryptedBalance');
    const ok = Object.hasOwn(result, 'cipher') && (result.cipher === null || ['string', 'number'].includes(typeof result.cipher));
    ensure(ok, 'octra_encryptedBalance returned malformed cipher', RpcError);
  } catch (err) {
    return { ok: false, status: 'unavailable', ...hidden, error: errorMessage(err) };
  }
  const found = { ...hidden, ok: true, has_pvac_pubkey: Boolean(result.has_pvac_pubkey) };
  if (!result.cipher || String(result.cipher) === '0') return { ...found, status: 'zero', encrypted_balance: '0' };
  const cipher = String(result.cipher);
  const locked = { ...found, status: 'pvac_locked', cipher_present: true, cipher };
  const explicitUrl = `${pvacUrl || ''}`.trim();
  const bridgeUrl = explicitUrl || (options.pvacEngine ? '' : `${process.env.OCTRA_PVAC_URL || ''}`.trim());
  if (bridgeUrl) {
    try {
      const balance = await readPvacBalance(bridgeUrl, allowRemotePvac);
      return { ...locked, status: 'decrypted', encrypted_balance: balance, source: 'pvac_bridge' };
    } catch (err) {
      return { ...locked, pvac_error: errorMessage(err) };
    }
  }
  const engine = options.pvacEngine ?? pvacEngineAdapter;
  if (!engine) return locked;
  try {
    let remotePubkey = '';
    if (result.has_pvac_pubkey) {
      const pkRes = await read('octra_pvacPubkey', [address]).catch(err => ({ error: errorMessage(err) }));
      if (typeof pkRes?.result?.pvac_pubkey === 'string') remotePubkey = pkRes.result.pvac_pubkey;
    }
    const dec = await engine.decryptBalance(privateKeyB64, cipher, remotePubkey);
    if (!dec?.ok || dec.raw === null) return { ...locked, pvac_error: 'unable to decrypt PVAC balance with this key' };
    const extra = { encrypted_balance_raw: dec.raw, base_layers: dec.base_layers, has_key_proof: dec.has_key_proof };
    return { ...locked, ...extra, status: 'decrypted', encrypted_balance: formatOctRaw(dec.raw), source: engine.name };
  } catch (err) {
    return { ...locked, pvac_error: errorMessage(err) };
  }
}
function openStealthOutput(privKey, out) {
  const raw = x25519AgreeRaw(privKey, Buffer.from(String(out.eph_pub || ''), 'base64'));
  const shared = useAndWipe(raw, r => crypto.createHash('sha256').update(r).digest());
  return useAndWipe(shared, () => {
    if (computeStealthTag(shared) !== String(out.stealth_tag || '').toLowerCase()) return null;
    const { amount, amount_raw, blinding_hex } = openStealthAmount(shared, out.enc_amount);
    const epoch = out.epoch_id ?? out.epoch ?? null;
    const extra = { eph_pub: out.eph_pub, enc_amount: out.enc_amount, amount_commitment: out.amount_commitment || '' };
    return {
      id: out.id,
      amount,
      amount_raw,
      blinding_hex,
      epoch,
      sender: out.sender_addr || '',
      tx_hash: out.tx_hash || '',
      ...extra
    };
  });
}
const stealthKey = out => (out?.id !== undefined && out.id !== null ? `${out.id}:${out.tx_hash || ''}` : '');
function assertStealthCursor(next, prev) {
  const ok = Number.isSafeInteger(next) && next > 0 && (prev === 0 || next < prev);
  ensure(ok, 'stealth output cursor did not advance', ProtocolError);
}
export async function scanOctraStealthOutputs({ rpc, rpcUrl = '', privateKeyB64, fromEpoch = 0, beforeId = 0, limit = 100 }) {
  const read = rpcReader(rpc, rpcUrl);
  const found = { scanned: 0, claimable: [], skipped: [], has_more: true, next_before_id: beforeId };
  const [seen, xSk] = [new Set(), ed25519SeedToX25519Private(privateKeyB64)];
  try {
    const privKey = x25519PrivateKey(xSk);
    for (let page = 0; found.has_more && page < MAX_STEALTH_PAGES; page++) {
      const prevCursor = Number(found.next_before_id || 0);
      const rpcCursor = prevCursor > 0 ? prevCursor : null;
      const reply = await read('octra_stealthOutputsPage', [fromEpoch, rpcCursor, Math.min(100, limit)]);
      const result = requireResult(reply, 'octra_stealthOutputsPage');
      ensure(Array.isArray(result.outputs), 'invalid octra_stealthOutputsPage reply', RpcError);
      for (const out of result.outputs) {
        found.scanned += 1;
        if (Number(out?.claimed || 0) !== 0) continue;
        const key = stealthKey(out);
        if (key && seen.has(key)) continue;
        try {
          const mine = openStealthOutput(privKey, out);
          if (mine) {
            if (key) seen.add(key);
            found.claimable.push(mine);
          }
        } catch (err) {
          found.skipped.push({ id: out?.id, reason: errorMessage(err) });
        }
      }
      const next = Number(result.next_before_id || 0);
      if (result.has_more) assertStealthCursor(next, prevCursor);
      found.has_more = Boolean(result.has_more);
      found.next_before_id = found.has_more ? next : null;
    }
    return found;
  } finally {
    xSk.fill(0);
  }
}
export async function scanAllStealthOutputs(scanPage, { fromEpoch = 0, limit = 100, maxRounds = 20 } = {}) {
  const [claimable, skipped, seen] = [[], [], new Set()];
  let [beforeId, scanned, hasMore, last] = [0, 0, false, null];
  for (let round = 0; round < maxRounds; round++) {
    const res = await scanPage({ fromEpoch, beforeId, limit });
    last = res;
    scanned += Number(res.scanned || 0);
    for (const item of Array.isArray(res.claimable) ? res.claimable : []) {
      const key = stealthKey(item);
      if (key && seen.has(key)) continue;
      if (key) seen.add(key);
      claimable.push(item);
    }
    if (Array.isArray(res.skipped)) skipped.push(...res.skipped);
    if (!(hasMore = Boolean(res.has_more))) break;
    const next = Number(res.next_before_id || 0);
    assertStealthCursor(next, beforeId);
    beforeId = next;
  }
  const skippedOut = skipped.length || Array.isArray(last?.skipped) ? { skipped } : {};
  return { ...(last || {}), scanned, claimable, ...skippedOut, has_more: hasMore };
}
export const pvacRequirementMessage = op =>
  `${op} uses octra's built-in PVAC-HFHE engine (dist/pvac.wasm). unlock your workspace or point OCTRA_PVAC_URL at a local PVAC engine.`;
