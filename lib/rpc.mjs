import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { NETWORKS, resolveNetwork, formatOctRaw } from './networks.mjs';
import { b58Encode, CIRCLE_RE, normalizeWallet, pkcs8FromRawEd25519 } from './crypto.mjs';

export function defaultStateDir() {
  return process.env.OCTRA_HOME || process.env.OCTRA_CLOUD_HOME || path.join(os.homedir(), '.octra');
}

export function writeAtomic(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    try { fs.chmodSync(tmp, 0o600); } catch {}
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.unlinkSync(tmp); } catch {}
    throw err;
  }
}

export function readWasmUpgradePayload(wasmPath) {
  const bytes = fs.readFileSync(wasmPath);
  if (bytes.length < 8 || bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new Error(`invalid WASM binary: ${wasmPath}`);
  }
  const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
  const m = bytes.toString('latin1').match(/octracloud-wasm\/\d+\.\d+/);
  const version = m ? m[0] : '';
  const codeB64 = bytes.toString('base64');
  const fallbackOu = Math.max(200000, codeB64.length * 16 + 4096);
  return { codeB64, fallbackOu, sha256, version, bytes: bytes.length, path: wasmPath };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function h256(tag, parts) {
  const h = crypto.createHash('sha256');
  h.update(Buffer.from(tag, 'utf8'));
  h.update(Buffer.from([0]));
  for (const p of parts) {
    const buf = Buffer.isBuffer(p) ? p : Buffer.from(p, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(buf.length, 0);
    h.update(len);
    h.update(buf);
  }
  return h.digest();
}

function frameV2(domain, fields) {
  return domain + fields.map((f) => `|${Buffer.byteLength(f, 'utf8')}:${f}`).join('');
}

export function deriveCircleId(deployer, nonce, deployBody) {
  const payloadHash = h256('octra:circle_deploy_payload:v1', [deployBody]).toString('hex');
  const nonceBe = Buffer.alloc(8);
  nonceBe.writeBigUInt64BE(BigInt(nonce), 0);
  const seed = h256('octra:circle_deploy_id:v1', [deployer, nonceBe, payloadHash]);
  let b58 = b58Encode(seed);
  if (!b58) b58 = '1'.repeat(44);
  while (b58.length < 44) b58 += b58;
  return 'oct' + b58.slice(0, 44);
}

const VALID_PRIVACY_CLASSES = new Set(['scoped', 'sealed', 'circle', 'public']);

export function normalizePrivacyClass(raw = 'scoped') {
  if (raw === undefined || raw === null || raw === '') return 'scoped';
  const cls = String(raw).trim().toLowerCase();
  if (!VALID_PRIVACY_CLASSES.has(cls)) {
    throw new Error(`unsupported privacy class "${raw}" (expected scoped, sealed, circle, or public)`);
  }
  return cls;
}

export function resolvePrivacyForNetwork(requestedPrivacy, networkId = 'devnet', { explicit = false } = {}) {
  const net = String(networkId || 'devnet').trim().toLowerCase();
  const hasExplicit = explicit || (requestedPrivacy !== undefined && requestedPrivacy !== null && String(requestedPrivacy).trim() !== '');
  if (!hasExplicit) {
    return net === 'mainnet' ? 'public' : 'scoped';
  }
  const cls = normalizePrivacyClass(requestedPrivacy);
  if (net === 'mainnet' && cls !== 'public') {
    throw new Error(`mainnet requires public circle images for WASM programs (received "${cls}"). contents remain encrypted end-to-end (AES-256-GCM) with blinded slot names. omit --privacy or pass --privacy public for mainnet.`);
  }
  return cls;
}

export function deployPayloadJson(codeB64, { privacyClass = 'scoped' } = {}) {
  const cls = normalizePrivacyClass(privacyClass);
  const isPublic = cls === 'public';
  return JSON.stringify({
    runtime: 'wasm_v1',
    privacy_class: cls,
    browser_mode: isPublic ? 'gateway_allowed' : 'native_sealed',
    resource_mode: isPublic ? 'public_resources' : 'sealed_read',
    code_b64: codeB64,
    policy_hash: null,
    members_root: null,
    export_policy: null,
    limits: {
      max_stable_bytes: '33554432',
      max_assets_bytes: '33554432',
      max_inline_value: '65536',
      max_wasm_bytes: '33554432'
    }
  });
}

export function formatTimestamp(ts) {
  const s = String(ts);
  return /[.eE]/.test(s) ? s : `${s}.0`;
}

function canonicalTx(tx) {
  let s = `{"from":${JSON.stringify(tx.from)},"to_":${JSON.stringify(tx.to_)},"amount":${JSON.stringify(tx.amount)},"nonce":${tx.nonce},"ou":${JSON.stringify(tx.ou)},"timestamp":${formatTimestamp(tx.timestamp)},"op_type":${JSON.stringify(tx.op_type || 'standard')}`;
  if (tx.encrypted_data) s += `,"encrypted_data":${JSON.stringify(tx.encrypted_data)}`;
  if (tx.message) s += `,"message":${JSON.stringify(tx.message)}`;
  return s + '}';
}

function oce1Frame(fields) {
  const chunks = [];
  for (const f of fields) {
    const b = Buffer.from(String(f), 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(b.length, 0);
    chunks.push(len, b);
  }
  return Buffer.concat(chunks);
}

export function txSigningPayload(tx, runtime = null) {
  const body = canonicalTx(tx);
  if (runtime?.tx_signing?.mode !== 'opening') {
    return Buffer.from(body, 'utf8');
  }
  const chain = String(runtime.chain_id || '');
  const domain = String(runtime.tx_signing.domain || chain);
  if (!chain || !domain) throw new Error('missing chain_id or signing domain from RPC runtimeVersion');
  const op = tx.op_type || 'standard';
  const isCircle = op === 'deploy_circle' || op.startsWith('circle_');
  if (isCircle) return oce1Frame(['octra:transaction:circle', chain, domain, body]);
  if (chain === domain) return oce1Frame(['octra:transaction:network', chain, body]);
  return oce1Frame(['octra:transaction:scope', chain, domain, body]);
}

export function estimateCircleCallWork(method, meta = null, payloadBytes = 0) {
  const e = BigInt(Math.max(0, Math.trunc(Number(meta?.kv_entries) || 0)));
  const b = BigInt(Math.max(0, Math.trunc(Number(meta?.kv_bytes) || 0)));
  const p = BigInt(Math.max(0, Math.trunc(Number(payloadBytes) || 0)));
  const m = String(method || '');
  let base;
  let floor;
  if (m === 'spawn_next') {
    base = 2000000n + e * 3000n + b * 2n + p * 8n;
    floor = 4000000n;
  } else if (m === 'put_blob' || m === 'put_context') {
    base = 950000n + (e + 1n) * 2600n + ((b + p) * 9n) / 5n;
    floor = 2200000n;
  } else {
    base = 900000n + e * 2600n + (b * 3n) / 2n + p * 3n;
    floor = 2000000n;
  }
  const scaled = (base * 16n + 9n) / 10n;
  const need = scaled > floor ? scaled : floor;
  return need > 20000000n ? 20000000n : need;
}

const MAX_OCTRA_RPC_BYTES = 8 * 1024 * 1024;
const BLOCKED_METADATA_HOSTS = new Set([
  '169.254.169.254', '169.254.170.2', '100.100.100.200', '192.0.0.192',
  'fd00:ec2::254', 'fd20:ce::254',
  'metadata.google.internal', 'metadata.goog', 'metadata'
]);

function isMetadataIpv4(a, b, c, d) {
  if (a === 169 && b === 254) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  if (a === 192 && b === 0 && c === 0) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

export function canonicalizeHost(rawHost) {
  let host = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (host.includes('%')) host = host.slice(0, host.indexOf('%'));
  return host;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function parseIpv6Words(addr) {
  let s = addr;
  const lastColon = s.lastIndexOf(':');
  if (lastColon !== -1 && s.slice(lastColon + 1).includes('.')) {
    const v4 = s.slice(lastColon + 1).split('.').map(Number);
    if (v4.length !== 4 || v4.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    s = s.slice(0, lastColon + 1) + (((v4[0] << 8) | v4[1]).toString(16)) + ':' + (((v4[2] << 8) | v4[3]).toString(16));
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - left.length - right.length : 0;
  if (fill < 0 || (halves.length === 1 && left.length !== 8)) return null;
  const groups = [...left, ...new Array(fill).fill('0'), ...right];
  if (groups.length !== 8) return null;
  const words = groups.map(g => parseInt(g, 16));
  if (words.some(w => Number.isNaN(w) || w < 0 || w > 0xffff)) return null;
  return words;
}

export function extractEmbeddedIpv4(w) {
  const firstFourZero = w[0] === 0 && w[1] === 0 && w[2] === 0 && w[3] === 0;
  if (firstFourZero && w[4] === 0 && (w[5] === 0xffff || w[5] === 0)) {
    return [(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff];
  }
  if (firstFourZero && w[4] === 0xffff && w[5] === 0) {
    return [(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff];
  }
  if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 0 && w[3] === 0 && w[4] === 0 && w[5] === 0) {
    return [(w[6] >> 8) & 0xff, w[6] & 0xff, (w[7] >> 8) & 0xff, w[7] & 0xff];
  }
  if (w[0] === 0x2002) {
    return [(w[1] >> 8) & 0xff, w[1] & 0xff, (w[2] >> 8) & 0xff, w[2] & 0xff];
  }
  return null;
}

function isBlockedMetadataHost(host) {
  if (!host || BLOCKED_METADATA_HOSTS.has(host)) return true;
  const fam = net.isIP(host);
  if (fam === 4) {
    const [a, b, c, d] = host.split('.').map(Number);
    return isMetadataIpv4(a, b, c, d);
  }
  if (fam === 6) {
    const w = parseIpv6Words(host);
    if (!w) return true;
    if ((w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0) return true;
    if ((w[0] === 0xfd00 && w[1] === 0x0ec2) || (w[0] === 0xfd20 && w[1] === 0x00ce)) return true;
    if (w[0] === 0x0064 && w[1] === 0xff9b && w[2] === 1) return true;
    if (w[0] === 0x2001 && w[1] === 0) return true;
    const v4 = extractEmbeddedIpv4(w);
    if (v4) return isMetadataIpv4(v4[0], v4[1], v4[2], v4[3]);
  }
  return false;
}

export function assertSafeRpcEndpoint(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl || '').trim()); } catch { throw new Error('invalid RPC URL'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('RPC URL must use http:// or https://');
  }
  if (u.username || u.password) {
    throw new Error('RPC URL must not include embedded credentials');
  }
  const host = canonicalizeHost(u.hostname);
  if (isBlockedMetadataHost(host)) {
    throw new Error(`blocked RPC endpoint host: ${host || 'empty'}`);
  }
  return u.toString();
}

export async function readBoundedBuffer(res, maxBytes, label = 'response') {
  const cl = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    await res.body?.cancel?.().catch(() => {});
    throw new Error(`${label} exceeds ${maxBytes} byte cap`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`${label} exceeds ${maxBytes} byte cap`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks, total);
  }
  if (typeof res.arrayBuffer === 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw new Error(`${label} exceeds ${maxBytes} byte cap`);
    return buf;
  }
  if (typeof res.text === 'function') {
    const buf = Buffer.from(await res.text(), 'utf8');
    if (buf.length > maxBytes) throw new Error(`${label} exceeds ${maxBytes} byte cap`);
    return buf;
  }
  const buf = Buffer.from(JSON.stringify(await res.json()), 'utf8');
  if (buf.length > maxBytes) throw new Error(`${label} exceeds ${maxBytes} byte cap`);
  return buf;
}

export async function readBoundedText(res, maxBytes, label = 'response') {
  return (await readBoundedBuffer(res, maxBytes, label)).toString('utf8');
}

export async function readBoundedJson(res, maxBytes = MAX_OCTRA_RPC_BYTES, label = 'RPC response') {
  return JSON.parse(await readBoundedText(res, maxBytes, label));
}

export function checkSigningNetwork(runtime, network) {
  const profile = Object.hasOwn(NETWORKS, network) && NETWORKS[network];
  if (!profile) throw new Error('select mainnet or devnet explicitly before signing on a custom RPC');
  if (runtime?.chain_id !== profile.chain_id) throw new Error('RPC network does not match the selected chain. no transaction signed');
  if (network === 'devnet' && runtime.tx_signing === undefined) return;
  if (runtime.tx_signing?.mode !== 'opening' || runtime.tx_signing.domain !== profile.chain_id) {
    throw new Error('unexpected transaction signing mode or domain. no transaction signed');
  }
}

export function checkFee(opType, ou) {
  const cap = opType === 'deploy_circle' || opType === 'circle_program_update' ? 1000000n : 50000n;
  if (!/^[1-9]\d{0,6}$/.test(String(ou)) || BigInt(ou) > cap) {
    throw new Error('invalid fee or fee above the local limit of ' + formatOctRaw(cap) + ' OCT. no transaction signed');
  }
  return String(ou);
}

function isRetryableRpcError(err) {
  if (!err || typeof err !== 'object') return false;
  const code = Number(err.code);
  if (code === -32012 || code === -32005) return true;
  return code === 110 && /relay unavailable/i.test(`${err.message || ''} ${err.data || ''}`);
}

export class Rpc {
  constructor(urls, network = '') {
    this.urls = (Array.isArray(urls) ? urls : [urls]).filter(Boolean).map(assertSafeRpcEndpoint);
    if (!this.urls.length) throw new Error('at least one rpc url required');
    this.network = network || resolveNetwork({ rpcUrl: this.urls[0] }).id;
    this._runtime = null;
    this._runtimeTs = 0;
    this._metaCache = new Map();
    this._authCircles = new Set();
    this._retryDelayMs = 400;
  }

  async runtimeVersion(fresh = false) {
    const now = Date.now();
    if (!fresh && this._runtime && now - this._runtimeTs < 60000) return this._runtime;
    const r = await this.call('octra_runtimeVersion', []);
    if (r.error || !r.result) throw new Error(`octra_runtimeVersion failed: ${JSON.stringify(r.error || r)}`);
    this._runtime = r.result;
    this._runtimeTs = now;
    return this._runtime;
  }

  async cachedMeta(circleId, signer = null) {
    if (!CIRCLE_RE.test(circleId || '')) return null;
    const now = Date.now();
    const hit = this._metaCache.get(circleId);
    if (hit && now - hit.ts < 15000) return hit.val;
    try {
      const m = await this.viewJson(circleId, 'get_meta', [], signer);
      if (m && typeof m === 'object') {
        this._metaCache.set(circleId, { ts: now, val: m });
        return m;
      }
    } catch {}
    return hit ? hit.val : null;
  }

  async resolveFee(opType, fallbackOu, callCtx = null) {
    return checkFee(opType, await this._quoteFee(opType, fallbackOu, callCtx));
  }

  async _quoteFee(opType, fallbackOu, callCtx) {
    const rt = await this.runtimeVersion();
    const workNeed = opType === 'circle_call'
      ? estimateCircleCallWork(callCtx?.method, callCtx?.meta, callCtx?.payloadBytes || 0)
      : 0n;
    if (rt?.tx_signing?.mode !== 'opening') {
      if (opType === 'circle_call') {
        const fb = BigInt(fallbackOu || 0);
        const floor = (workNeed + 999n) / 1000n;
        return (fb > floor ? fb : floor).toString();
      }
      return String(fallbackOu);
    }
    const r = await this.call('octra_recommendedFee', [opType]);
    if (r.error || !r.result || typeof r.result !== 'object') {
      throw new Error(`octra_recommendedFee(${opType}) failed: ${JSON.stringify(r.error || r)}`);
    }
    const q = r.result;
    const min = BigInt(q.minimum || 0);
    const rec = BigInt(q.recommended || min);
    const lim = q.limit ? BigInt(q.limit) : 0n;
    let want = rec;
    if (opType === 'circle_call') {
      const wpr = q.work_per_raw ? BigInt(q.work_per_raw) : 1000n;
      const cap = q.work_cap ? BigInt(q.work_cap) : 0n;
      const cappedWork = cap > 0n && workNeed > cap ? cap : workNeed;
      const workFloor = wpr > 0n ? ((cappedWork + wpr - 1n) / wpr) : 2000n;
      if (want < workFloor) want = workFloor;
    } else if (opType === 'deploy_circle' || opType === 'circle_program_update') {
      const fb = BigInt(fallbackOu || 0);
      if (want < fb) want = fb;
      return (want < min ? min : want).toString();
    }
    if (want < min) want = min;
    if (lim > 0n && want > lim) want = lim;
    return want.toString();
  }

  async call(method, params = [], retries = 5) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const isSubmit = method === 'octra_submit';
    const transportLimit = isSubmit ? Math.min(retries, this.urls.length) : retries;
    const maxAttempts = isSubmit ? Math.min(retries, Math.max(this.urls.length, 4)) : retries;
    const baseDelay = Number.isFinite(this._retryDelayMs) && this._retryDelayMs >= 0 ? this._retryDelayMs : 400;
    let transportErrs = 0;
    let retriedRelay = false;
    let lastErr;
    for (let i = 0; i < maxAttempts; i++) {
      const url = this.urls[i % this.urls.length];
      try {
        const res = await fetch(url, {
          method: 'POST', redirect: 'error',
          headers: { 'Content-Type': 'application/json' },
          body,
          signal: AbortSignal.timeout(30000)
        });
        if (res.status === 429 || res.status >= 500) {
          transportErrs += 1;
          if (transportErrs < transportLimit && i + 1 < maxAttempts) {
            await res.body?.cancel?.().catch(() => {});
            const ra = Number(res.headers.get('retry-after') || 0);
            await sleep(ra > 0 ? Math.min(ra * 1000, 10000) : Math.min(2500, baseDelay * (2 ** i)));
            continue;
          }
          const bodyData = await readBoundedJson(res);
          return retriedRelay ? { ...bodyData, _retried_relay: true, _retried_http_error: true } : bodyData;
        }
        const data = await readBoundedJson(res);
        if (res.ok && isRetryableRpcError(data.error) && i + 1 < maxAttempts) {
          if (isSubmit && Number(data.error?.code) === 110) retriedRelay = true;
          await sleep(Math.min(2500, baseDelay * (2 ** i)));
          continue;
        }
        return retriedRelay ? { ...data, _retried_relay: true } : data;
      } catch (err) {
        lastErr = err;
        transportErrs += 1;
        if (transportErrs < transportLimit && i + 1 < maxAttempts) {
          await sleep(Math.min(2500, baseDelay * (2 ** i)));
          continue;
        }
        if (retriedRelay) {
          return { error: { code: -32000, message: err?.message || 'rpc failed after relay retry' }, _retried_relay: true };
        }
        break;
      }
    }
    throw lastErr || new Error('rpc failed');
  }

  async view(circleId, method, params = [], signer = null) {
    let r;
    if (signer && (this._authCircles.has(circleId) || method === 'get_secret' || method === 'get_secrets')) {
      r = await signer.viewAuthRaw(circleId, method, params);
    } else {
      r = await this.call('circle_view', [circleId, method, params]);
      if (r.error && signer) {
        const auth = await signer.viewAuthRaw(circleId, method, params);
        if (!auth.error) this._authCircles.add(circleId);
        r = auth;
      }
    }
    if (r.error) throw new Error(`circle_view ${method}: ${JSON.stringify(r.error)}`);
    return r.result && typeof r.result === 'object' && 'result' in r.result ? r.result.result : r.result;
  }

  async viewJson(circleId, method, params = [], signer = null) {
    const val = await this.view(circleId, method, params, signer);
    return typeof val === 'string' ? JSON.parse(val) : val;
  }

  async circleInfo(circleId, signer = null) {
    let r;
    if (signer && this._authCircles.has(circleId)) {
      r = await signer.infoAuthRaw(circleId);
    } else {
      r = await this.call('octra_circleInfo', [circleId], 2);
      if (r.error && signer) {
        const auth = await signer.infoAuthRaw(circleId);
        if (!auth.error) this._authCircles.add(circleId);
        r = auth;
      }
    }
    if (r.error) throw new Error(`octra_circleInfo: ${JSON.stringify(r.error)}`);
    return r.result;
  }

  async walkShards(rootCircle, maxHops = 64, signer = null) {
    const out = [];
    const seen = new Set();
    let cur = rootCircle;
    for (let i = 0; i < maxHops && cur && !seen.has(cur); i++) {
      seen.add(cur);
      const meta = await this.viewJson(cur, 'get_meta', [], signer);
      out.push({ circle: cur, meta });
      cur = meta.next_circle || '';
    }
    return out;
  }
}

export class Signer {
  constructor(rpc, wallet) {
    const norm = normalizeWallet(wallet);
    this.rpc = rpc;
    this.address = norm.address;
    this.pubB64 = norm.public_key;
    this.privB64 = norm.private_key;
    this.key = pkcs8FromRawEd25519(norm.private_key);
    this._submitBusy = false;
    this._submitHighQueue = [];
    this._submitLowQueue = [];
    this._lastSubmittedNonce = 0;
  }

  async _acquireSubmitLock(priority = 'high') {
    if (!this._submitBusy) {
      this._submitBusy = true;
      return;
    }
    await new Promise((resolve) => {
      if (priority === 'low') this._submitLowQueue.push(resolve);
      else this._submitHighQueue.push(resolve);
    });
  }

  _releaseSubmitLock() {
    const next = this._submitHighQueue.shift() || this._submitLowQueue.shift();
    if (next) next();
    else this._submitBusy = false;
  }

  static fromFile(rpc, filePath, account = null) {
    let raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    if (account !== null && account !== undefined && account !== '') {
      const key = String(account);
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
        throw new Error(`invalid account name: ${key}`);
      }
      if (!Object.hasOwn(raw, key)) throw new Error(`account "${key}" not found in wallet file`);
      raw = raw[key];
    }
    return new Signer(rpc, raw);
  }

  signCircleAuth(op, circleId, subject = '') {
    const msg = frameV2('octra_circle_auth_v2', [op, circleId, this.address, subject]);
    return crypto.sign(null, Buffer.from(msg, 'utf8'), this.key).toString('base64');
  }

  async viewAuthRaw(circleId, method, params = []) {
    const pJson = JSON.stringify(params);
    const pHash = crypto.createHash('sha256').update(pJson, 'utf8').digest('hex');
    const sig = this.signCircleAuth('octra_circle_view', circleId, `${method}|${pHash}|0`);
    return this.rpc.call('octra_circleViewAuth', [circleId, method, params, this.address, this.pubB64, sig, false]);
  }

  async infoAuthRaw(circleId) {
    const sig = this.signCircleAuth('octra_circle_info', circleId, '');
    return this.rpc.call('octra_circleInfoAuth', [circleId, this.address, this.pubB64, sig]);
  }

  async balance() {
    const r = await this.rpc.call('octra_balance', [this.address]);
    if (r.error || !r.result) throw new Error(`octra_balance failed: ${JSON.stringify(r.error || r)}`);
    return r.result;
  }

  async nextNonce() {
    const b = await this.balance();
    return Math.max(Number(b.nonce || 0), Number(b.pending_nonce || 0)) + 1;
  }

  async submit(to, amount, ou, opType = 'standard', encryptedData = null, message = null, nonce = null, explicitOu = false, callCtx = null, onSubmitted = null, submitOpts = null) {
    const t0 = Date.now();
    const priority = submitOpts?.priority === 'low' ? 'low' : 'high';
    const strictJournal = Boolean(submitOpts?.strictJournal);
    const method = opType === 'circle_call' && typeof encryptedData === 'string' ? encryptedData : '';
    const needMeta = !explicitOu && opType === 'circle_call' && !callCtx && method && method !== 'init';
    const [rt, meta] = await Promise.all([
      this.rpc.runtimeVersion(),
      needMeta ? this.rpc.cachedMeta(to, this) : Promise.resolve(null)
    ]);
    const ctx = callCtx || (needMeta ? {
      method,
      meta,
      payloadBytes: message ? Buffer.byteLength(String(message), 'utf8') : 0
    } : null);
    checkSigningNetwork(rt, this.rpc.network);
    const useOu = checkFee(opType, explicitOu ? ou : await this.rpc.resolveFee(opType, ou, ctx));

    let txHash = '';
    let useNonce = 0;
    let journalError = '';
    await this._acquireSubmitLock(priority);
    try {
      const resolvedNonce = nonce === null || nonce === undefined
        ? Math.max(await this.nextNonce(), this._lastSubmittedNonce + 1)
        : Number(nonce);
      useNonce = resolvedNonce;
      const nowMs = Date.now();
      const tx = {
        from: this.address,
        to_: to,
        amount: String(amount),
        nonce: useNonce,
        ou: useOu,
        timestamp: (nowMs % 1000 === 0 ? nowMs + 1 : nowMs) / 1000,
        op_type: opType
      };
      if (encryptedData) tx.encrypted_data = encryptedData;
      if (message) tx.message = message;
      submitOpts?.beforeSubmit?.({ ou: useOu });
      const sig = crypto.sign(null, txSigningPayload(tx, rt), this.key).toString('base64');
      const env = { ...tx, signature: sig, public_key: this.pubB64 };
      const sub = await this.rpc.call('octra_submit', [env]);
      if (sub.error) {
        const code = Number(sub.error.code);
        if (code === 102) this._lastSubmittedNonce = 0;
        const uncertain = Boolean(sub._retried_relay) && (Boolean(sub._retried_http_error) || code === 102 || code === -32000 || /nonce|duplicate|already/i.test(`${sub.error.message || ''} ${sub.error.data || ''}`));
        const errObj = uncertain
          ? { ...sub.error, message: `${sub.error.message || 'submit status uncertain after relay retry'} (check balance or history before resending)` }
          : sub.error;
        return { ok: false, stage: 'submit', state: uncertain ? 'unknown' : 'failed', error: errObj, elapsed_ms: Date.now() - t0 };
      }
      txHash = sub.result?.tx_hash || sub.result?.hash;
      if (!txHash) return { ok: false, stage: 'submit', state: sub._retried_relay ? 'unknown' : 'failed', result: sub.result, elapsed_ms: Date.now() - t0 };
      this._lastSubmittedNonce = Math.max(this._lastSubmittedNonce, useNonce);
      if (typeof onSubmitted === 'function') {
        try {
          await onSubmitted({ tx_hash: txHash, nonce: useNonce, ou: useOu, op_type: opType, to });
        } catch (err) {
          journalError = err?.message || String(err);
          if (strictJournal) {
            return {
              ok: false,
              stage: 'journal',
              state: 'unknown',
              tx_hash: txHash,
              nonce: useNonce,
              ou: useOu,
              op_type: opType,
              journal_error: journalError,
              error: { message: 'journal persistence failed after submit: ' + journalError },
              elapsed_ms: Date.now() - t0
            };
          }
        }
      }
    } finally {
      this._releaseSubmitLock();
    }

    let last = {};
    let rcpt = null;
    for (let i = 0; i < 110; i++) {
      await sleep(1000);
      if (opType === 'circle_call') {
        const [txResp, rcptResp] = await Promise.all([
          this.rpc.call('octra_transaction', [txHash]).catch(() => ({})),
          this.rpc.call('contract_receipt', [txHash]).catch(() => ({}))
        ]);
        last = txResp?.result || {};
        const r = rcptResp?.result;
        if (r && typeof r === 'object' && typeof r.success === 'boolean') {
          rcpt = r;
          if (!last.status || last.status === 'pending') last = { status: r.success ? 'confirmed' : 'rejected', epoch: r.epoch };
          break;
        }
        if (last.status && last.status !== 'pending' && last.status !== 'confirmed') break;
      } else {
        last = (await this.rpc.call('octra_transaction', [txHash]).catch(() => ({}))).result || {};
        if (last.status && last.status !== 'pending') break;
      }
    }

    const out = {
      ok: false,
      state: 'unknown',
      tx_hash: txHash,
      nonce: useNonce,
      ou: useOu,
      op_type: opType,
      status: last.status || 'pending',
      epoch: last.epoch,
      tx_error: last.error,
      ...(journalError ? { journal_error: journalError } : {}),
      elapsed_ms: Date.now() - t0
    };

    if (opType === 'circle_call') {
      if (rcpt && typeof rcpt.success === 'boolean') {
        out.receipt_success = rcpt.success;
        out.receipt_return = rcpt.return_value;
        out.receipt_events = Array.isArray(rcpt.events) ? rcpt.events : [];
        out.receipt_effort = rcpt.effort;
        out.receipt_error = rcpt.error;
        out.ok = rcpt.success === true;
        out.state = out.ok ? 'confirmed' : 'failed';
      } else if (last.status && last.status !== 'pending' && last.status !== 'confirmed') {
        out.ok = false;
        out.state = 'failed';
      } else {
        out.ok = false;
        out.state = 'unknown';
        out.receipt_error = 'execution receipt unavailable';
      }
    } else {
      out.ok = last.status === 'confirmed';
      out.state = out.ok ? 'confirmed' : (last.status && last.status !== 'pending' ? 'failed' : 'pending');
    }
    return out;
  }

  async transferOct(to, amountRaw) {
    return this.submit(to, String(amountRaw), 1000, 'standard');
  }

  async circleCall(circleId, method, params = [], ou = 10000, explicitOu = false, onSubmitted = null, submitOpts = null) {
    const msg = JSON.stringify(params);
    const meta = !explicitOu && method !== 'init' ? await this.rpc.cachedMeta(circleId, this) : null;
    const res = await this.submit(circleId, '0', ou, 'circle_call', method, msg, null, explicitOu, {
      method,
      meta,
      payloadBytes: Buffer.byteLength(msg, 'utf8')
    }, onSubmitted, submitOpts);
    if (res.ok) this.rpc._metaCache.delete(circleId);
    return res;
  }

  async deployWasmCircle(wasmPath, { privacyClass = 'scoped', onSubmitted = null } = {}) {
    const cls = normalizePrivacyClass(privacyClass);
    const codeB64 = fs.readFileSync(wasmPath).toString('base64');
    const body = deployPayloadJson(codeB64, { privacyClass: cls });
    const nonce = await this.nextNonce();
    const circleId = deriveCircleId(this.address, nonce, body);
    const ou = Math.max(200000, codeB64.length * 16 + 4096);
    const res = await this.submit(
      circleId, '0', ou, 'deploy_circle', null, body, nonce, false, null,
      onSubmitted ? info => onSubmitted({ ...info, circle_id: circleId, privacy_class: cls }) : null
    );
    if (res.ok && cls !== 'public') this.rpc._authCircles.add(circleId);
    return { ...res, circle_id: circleId, privacy_class: cls };
  }

  async upgradeProgram(circleId, wasmPathOrPayload) {
    const { codeB64, fallbackOu } = typeof wasmPathOrPayload === 'object' && wasmPathOrPayload?.codeB64
      ? wasmPathOrPayload
      : readWasmUpgradePayload(wasmPathOrPayload);
    return this.submit(circleId, '0', fallbackOu, 'circle_program_update', null, JSON.stringify({ code_b64: codeB64 }));
  }
}
