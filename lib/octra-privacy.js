import crypto from 'node:crypto';
import { CIRCLE_RE, ensure, openGcm, pkcs8FromRawEd25519, useAndWipe } from './crypto-kdf.js';
import { CryptoError, errorMessage, ProtocolError, RpcError, ValidationError } from './errors.js';
import { formatOctRaw } from './networks.js';
import { Rpc } from './rpc-core.js';
import { assertSafeRpcEndpoint, isLoopbackUrl, pinnedFetch, readBoundedJson } from './ssrf.js';
const PKCS8_X25519_PREFIX = Buffer.from('302e020100300506032b656e04220420', 'hex');
const SPKI_X25519_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const [STEALTH_ENVELOPE_BYTES, MAX_STEALTH_PAGES] = [68, 5];
const [PVAC_OPS, MAX_PVAC_REPLY_BYTES] = [['encrypt', 'decrypt', 'stealth', 'claim'], 1024 * 1024];
const isKey32 = buf => Buffer.isBuffer(buf) && buf.length === 32;
function rpcReader(rpc, rpcUrl) {
  if (typeof rpc?.call === 'function') return (method, params) => rpc.call(method, params);
  const direct = new Rpc(rpcUrl);
  return (method, params) => direct.call(method, params, 1);
}
function requireResult(reply, method) {
  const failure = reply?.error;
  ensure(!failure, String(failure?.message || JSON.stringify(failure)), RpcError);
  ensure(reply?.result && typeof reply.result === 'object', `invalid ${method} reply`, RpcError);
  return reply.result;
}
export function ed25519SeedToX25519Private(seed32) {
  return useAndWipe(Buffer.from(seed32 || '', 'base64'), seed => {
    ensure(seed.length === 32, 'Ed25519 seed must be 32 bytes', CryptoError);
    return useAndWipe(crypto.createHash('sha512').update(seed).digest(), digest => {
      const xSk = Buffer.from(digest.subarray(0, 32));
      xSk[0] &= 248;
      xSk[31] = (xSk[31] & 127) | 64;
      return xSk;
    });
  });
}
const x25519PrivateKey = xSk32 =>
  useAndWipe(Buffer.concat([PKCS8_X25519_PREFIX, xSk32]), key => crypto.createPrivateKey({ key, format: 'der', type: 'pkcs8' }));
function x25519Agree(privateKey, peerPub32) {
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
  return x25519Agree(x25519PrivateKey(xSk32), peerPub32);
}
export function computeStealthTag(shared32) {
  ensure(isKey32(shared32), 'stealth shared secret must be 32 bytes', CryptoError);
  const digest = crypto.createHash('sha256').update(shared32).update('OCTRA_STEALTH_TAG_V1', 'ascii').digest();
  return digest.subarray(0, 16).toString('hex');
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
  const sig = signEncryptedBalanceRequest(address, privateKeyB64);
  const reply = await rpcReader(rpc, rpcUrl)('octra_encryptedBalance', [address, sig, publicKeyB64]);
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
  const locked = { ...found, status: 'pvac_locked', cipher_present: true };
  const bridgeUrl = `${pvacUrl || process.env.OCTRA_PVAC_URL || ''}`.trim();
  if (!bridgeUrl) return locked;
  try {
    const balance = await readPvacBalance(bridgeUrl, allowRemotePvac);
    return { ...locked, status: 'decrypted', encrypted_balance: balance, source: 'pvac_bridge' };
  } catch (err) {
    return { ...locked, pvac_error: errorMessage(err) };
  }
}
function openStealthOutput(privKey, out) {
  const shared = x25519Agree(privKey, Buffer.from(String(out.eph_pub || ''), 'base64'));
  return useAndWipe(shared, () => {
    if (computeStealthTag(shared) !== String(out.stealth_tag || '').toLowerCase()) return null;
    const { amount, amount_raw } = openStealthAmount(shared, out.enc_amount);
    const epoch = out.epoch_id ?? out.epoch ?? null;
    return { id: out.id, amount, amount_raw, epoch, sender: out.sender_addr || '', tx_hash: out.tx_hash || '' };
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
      const reply = await read('octra_stealthOutputsPage', [fromEpoch, found.next_before_id, Math.min(100, limit)]);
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
  `${op} requires octra's native PVAC-HFHE zero-knowledge prover (hfhe_v1 / rp_v1 / zkzp_v2), which cannot be generated in pure JS. complete ${op} in octra_wallet / webcli, or point OCTRA_PVAC_URL at your local PVAC wallet engine.`;
