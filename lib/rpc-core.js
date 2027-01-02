import { setTimeout as sleep } from 'node:timers/promises';
import { CIRCLE_RE, ensure } from './crypto-kdf.js';
import { errorMessage, OctraError, parseJson, RpcError } from './errors.js';
import { resolveNetwork } from './networks.js';
import { checkFee, estimateCircleCallWork, normalizePrivacyClass, requireRpcResult } from './rpc-signer.js';
import { assertSafeRpcEndpoint, discardBody, pinnedFetch, readBoundedJson } from './ssrf.js';
export { checkFee, checkSigningNetwork, formatTimestamp, octraTxHash, Signer, txSigningPayload } from './rpc-signer.js';
export { deployPayloadJson, deriveCircleId, estimateCircleCallWork, normalizePrivacyClass } from './rpc-signer.js';
export { parseWasmUpgradePayload } from './rpc-signer.js';
export { assertSafeRpcEndpoint, canonicalizeHost, extractEmbeddedIpv4, isLoopbackUrl, parseIpv6Words } from './ssrf.js';
export { readBoundedBuffer, readBoundedJson, readBoundedText } from './ssrf.js';
export function resolvePrivacyForNetwork(requestedPrivacy, networkId = 'devnet', { explicit = false } = {}) {
  const mainnet = String(networkId).trim().toLowerCase() === 'mainnet';
  if (!explicit && !String(requestedPrivacy ?? '').trim()) return mainnet ? 'public' : 'scoped';
  const cls = normalizePrivacyClass(requestedPrivacy);
  const tail =
    'contents remain encrypted end-to-end (AES-256-GCM) with blinded slot names. omit --privacy or pass --privacy public for mainnet.';
  ensure(!mainnet || cls === 'public', `mainnet requires public circle images for WASM programs (received "${cls}"). ${tail}`);
  return cls;
}
const maxBig = (...values) => values.reduce((a, b) => (a > b ? a : b));
const [ceilDiv, isRecord] = [(a, b) => (a + b - 1n) / b, v => Boolean(v) && typeof v === 'object' && !Array.isArray(v)];
function withTimeoutSignal(signal, ms) {
  const ctrl = new AbortController();
  const abort = () => ctrl.abort(signal.reason);
  if (signal) {
    if (signal.aborted) abort();
    else signal.addEventListener('abort', abort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(new RpcError(`RPC request timed out after ${ms}ms`)), ms);
  return {
    signal: ctrl.signal,
    cleanup() {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', abort);
    }
  };
}
export function isTxNotFoundReply(reply) {
  if (!reply || typeof reply !== 'object') return false;
  if (reply.result?.status === 'not_found') return true;
  const err = reply.error;
  if (!err || typeof err !== 'object') return false;
  const code = Number(err.code);
  return code === 112 || code === -32004 || /\bnot[\s_-]?found\b/i.test(String(err.message || ''));
}
const READ_VIEW_METHODS = new Set([
  'circle_view',
  'contract_call',
  'octra_circleInfo',
  'octra_programCall',
  'octra_circleViewAuth',
  'octra_circleInfoAuth'
]);
export function isRetryableRpcError(err) {
  const code = Number(err?.code);
  const msg = `${err?.message || ''} ${err?.data || ''}`;
  return (
    code === -32012 ||
    code === -32005 ||
    (code === 110 && /relay unavailable/i.test(msg)) ||
    /program view busy|committed state changed during read/i.test(msg)
  );
}
export function isAuthDenialError(err) {
  const code = Number(err?.code);
  const msg = `${err?.message || ''} ${err?.data || ''}`;
  return (
    code === 112 ||
    code === -32004 ||
    code === 190 ||
    code === -32001 ||
    code === -32003 ||
    code === 401 ||
    code === 403 ||
    /(?:auth|unauth|forbidden|denied|private|scoped|sealed|signed|signature|permission|not allowed|not permitted|owner[- ]?only)/i.test(
      msg
    )
  );
}
function circleResult(reply, label) {
  if (reply?.error) throw new RpcError(`${label}: ${JSON.stringify(reply.error)}`);
  ensure(isRecord(reply) && Object.hasOwn(reply, 'result'), `${label}: RPC reply has no result`, RpcError);
  return reply.result;
}
const MAX_RPC_CACHE = 256;
const capMap = (map, key, val) => {
  map.delete(key);
  if (map.size >= MAX_RPC_CACHE) map.delete(map.keys().next().value);
  map.set(key, val);
};
const capSet = (set, key) => {
  if (!set.has(key) && set.size >= MAX_RPC_CACHE) set.delete(set.values().next().value);
  set.add(key);
};
export class Rpc {
  constructor(urls, network = '') {
    this.urls = [urls].flat().filter(Boolean).map(assertSafeRpcEndpoint);
    ensure(this.urls.length, 'at least one rpc url required');
    this.network = network || resolveNetwork({ rpcUrl: this.urls[0] }).id;
    Object.assign(this, { _runtime: null, _runtimeTs: 0, _metaCache: new Map(), _metaGen: new Map() });
    Object.assign(this, { _metaInflight: new Map(), metaErrors: new Map(), _authCircles: new Set(), _retryDelayMs: 400 });
  }
  async runtimeVersion(fresh = false) {
    const now = Date.now();
    if (!fresh && this._runtime && now - this._runtimeTs < 60000) return this._runtime;
    Object.assign(this, { _runtime: null, _runtimeTs: 0 });
    const runtime = requireRpcResult(await this.call('octra_runtimeVersion', []), 'octra_runtimeVersion');
    Object.assign(this, { _runtime: runtime, _runtimeTs: now });
    return runtime;
  }
  invalidateMeta(circleId) {
    this._metaCache.delete(circleId);
    for (const k of this._metaInflight.keys()) if (k.startsWith(circleId + ':')) this._metaInflight.delete(k);
    capMap(this._metaGen, circleId, (this._metaGen.get(circleId) || 0) + 1);
  }
  async cachedMeta(circleId, signer = null, { allowMissing = false } = {}) {
    if (!CIRCLE_RE.test(circleId || '')) return null;
    const [now, hit] = [Date.now(), this._metaCache.get(circleId)];
    if (hit && now - hit.ts < 15000) return hit.val;
    const key = `${circleId}:${signer?.address || ''}`;
    let run = this._metaInflight.get(key);
    if (!run) {
      const gen = this._metaGen.get(circleId) || 0;
      this._metaCache.delete(circleId);
      this.metaErrors.delete(circleId);
      run = (async () => {
        try {
          const meta = await this.viewJson(circleId, 'get_meta', [], signer);
          ensure(isRecord(meta), `get_meta(${circleId}) returned invalid metadata`, RpcError);
          if ((this._metaGen.get(circleId) || 0) === gen) capMap(this._metaCache, circleId, { ts: Date.now(), val: meta });
          return { ok: true, meta };
        } catch (err) {
          const reason = errorMessage(err);
          if ((this._metaGen.get(circleId) || 0) === gen) capMap(this.metaErrors, circleId, reason);
          const missing = /unknown method|method not found|export.*not found|wasm export returned \d+|not initialized/i;
          return { ok: false, err, reason, missing: missing.test(reason) };
        } finally {
          if (this._metaInflight.get(key) === run) this._metaInflight.delete(key);
        }
      })();
      this._metaInflight.set(key, run);
    }
    const res = await run;
    if (res.ok) return res.meta;
    if (allowMissing && res.missing) return null;
    throw res.err instanceof RpcError ? res.err : new RpcError(`get_meta(${circleId}) failed: ${res.reason}`, { cause: res.err });
  }
  async resolveFee(opType, fallbackOu, callCtx = null) {
    return checkFee(opType, await this._quoteFee(opType, fallbackOu, callCtx));
  }
  async _quoteFee(opType, fallbackOu, callCtx) {
    const runtime = await this.runtimeVersion();
    const isCall = opType === 'circle_call';
    const work = isCall ? estimateCircleCallWork(callCtx?.method, callCtx?.meta, callCtx?.payloadBytes || 0) : 0n;
    if (runtime?.tx_signing?.mode !== 'opening')
      return isCall ? maxBig(BigInt(fallbackOu || 0), ceilDiv(work, 1000n)).toString() : String(fallbackOu);
    const reply = await this.call('octra_recommendedFee', [opType]);
    const quote = reply.result;
    if (reply.error || !quote || typeof quote !== 'object')
      throw new RpcError(`octra_recommendedFee(${opType}) failed: ${JSON.stringify(reply.error || reply)}`);
    const minimum = BigInt(quote.minimum || 0);
    let want = maxBig(BigInt(quote.recommended || minimum), minimum);
    if (opType === 'deploy_circle' || opType === 'circle_program_update') return maxBig(want, BigInt(fallbackOu || 0)).toString();
    const [perRaw, cap, limit] = [BigInt(quote.work_per_raw || 1000), BigInt(quote.work_cap || 0), BigInt(quote.limit || 0)];
    if (isCall) want = maxBig(want, perRaw > 0n ? ceilDiv(cap > 0n && work > cap ? cap : work, perRaw) : 2000n);
    return (limit > 0n && want > limit ? limit : want).toString();
  }
  async call(method, params = [], retries = 5, signal = null) {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
    const request = { method: 'POST', redirect: 'error', headers: { 'Content-Type': 'application/json' }, body };
    const isSubmit = method === 'octra_submit';
    const isReadView = READ_VIEW_METHODS.has(method);
    const transportLimit = isSubmit ? Math.min(retries, this.urls.length) : retries;
    const maxAttempts = isSubmit ? Math.min(retries, Math.max(this.urls.length, 4)) : retries;
    const busyMax = isReadView ? Math.max(maxAttempts, 10) : maxAttempts;
    let [transportErrs, busyErrs, retriedRelay, lastErr] = [0, 0, false, null];
    const mayRetry = attempt => ++transportErrs < transportLimit && attempt + 1 < maxAttempts;
    const waitToRetry = (attempt, retryAfter = 0, busy = false) => {
      if (isSubmit) retriedRelay = true;
      const backoff = busy
        ? Math.max(
            1,
            Math.round(
              Math.min(3000, (this._retryDelayMs >= 400 ? 500 : this._retryDelayMs) * 1.5 ** attempt) *
                (0.85 + Math.random() * 0.3)
            )
          )
        : Math.min(2500, this._retryDelayMs * 2 ** attempt);
      return sleep(retryAfter > 0 ? Math.min(retryAfter * 1000, 10000) : backoff, undefined, signal ? { signal } : {});
    };
    for (let i = 0; i < busyMax; i++) {
      if (signal?.aborted) throw signal.reason ?? new RpcError('RPC request aborted');
      let noRetry = false;
      const reqSig = withTimeoutSignal(signal, 30000);
      try {
        const url = this.urls[i % this.urls.length];
        const res = await pinnedFetch(url, { ...request, signal: reqSig.signal }, { allowPrivate: true, label: 'RPC response' });
        const httpFailure = res.status === 408 || res.status === 429 || res.status >= 500;
        if (!isSubmit && httpFailure && mayRetry(i)) {
          const bodyErr = await discardBody(res);
          lastErr = new RpcError(`RPC endpoint returned HTTP ${res.status}`, bodyErr ? { cause: bodyErr } : undefined);
          await waitToRetry(i, Number(res.headers.get('retry-after') || 0));
          continue;
        }
        noRetry = isSubmit || !res.ok;
        let data;
        try {
          data = await readBoundedJson(res);
        } catch (parseErr) {
          throw res.ok ? parseErr : new RpcError(`RPC endpoint returned HTTP ${res.status}`, { cause: parseErr });
        }
        if (res.ok && isRetryableRpcError(data?.error) && ++busyErrs < busyMax) {
          await waitToRetry(busyErrs - 1, 0, isReadView);
          continue;
        }
        ensure(isRecord(data) && (res.ok || data.error), `RPC endpoint returned an invalid reply (HTTP ${res.status})`, RpcError);
        const submitHttpErr = isSubmit && httpFailure;
        if (!retriedRelay && !submitHttpErr) return data;
        return { ...data, ...(retriedRelay && { _retried_relay: true }), ...(httpFailure && { _retried_http_error: true }) };
      } catch (err) {
        if (signal?.aborted) throw err;
        lastErr = err;
        const ok = !noRetry && !(isSubmit && err._noIpFailover) && !(err instanceof OctraError && err.code === 'ERR_VALIDATION');
        if (ok && mayRetry(i)) {
          await waitToRetry(i);
          continue;
        }
        if (!retriedRelay) break;
        return { error: { code: -32000, message: errorMessage(err) }, _retried_relay: true };
      } finally {
        reqSig.cleanup();
      }
    }
    const err =
      lastErr instanceof OctraError
        ? lastErr
        : new RpcError(lastErr ? errorMessage(lastErr) : 'rpc failed', lastErr ? { cause: lastErr } : undefined);
    if (isSubmit && (lastErr?._noIpFailover || retriedRelay)) Object.assign(err, { state: 'unknown', uncertain: true });
    throw err;
  }
  async _circleRead(circleId, signer, authOnly, open, authed) {
    if (signer && (authOnly || this._authCircles.has(circleId))) return authed();
    const reply = await open();
    if (!reply.error || !signer || isRetryableRpcError(reply.error) || !isAuthDenialError(reply.error)) return reply;
    const retried = await authed();
    if (!retried.error) capSet(this._authCircles, circleId);
    return retried;
  }
  async view(circleId, method, params = [], signer = null) {
    const open = () => this.call('circle_view', [circleId, method, params]);
    const authOnly = method === 'get_secret' || method === 'get_secrets';
    const reply = await this._circleRead(circleId, signer, authOnly, open, () => signer.viewAuthRaw(circleId, method, params));
    const result = circleResult(reply, `circle_view ${method}`);
    return isRecord(result) && Object.hasOwn(result, 'result') ? result.result : result;
  }
  async viewJson(circleId, method, params = [], signer = null) {
    const val = await this.view(circleId, method, params, signer);
    return typeof val === 'string' ? parseJson(val, `circle_view ${method} returned invalid JSON`) : val;
  }
  async circleInfo(circleId, signer = null) {
    const open = () => this.call('octra_circleInfo', [circleId], 2);
    const reply = await this._circleRead(circleId, signer, false, open, () => signer.infoAuthRaw(circleId));
    return circleResult(reply, 'octra_circleInfo');
  }
  async walkShards(rootCircle, maxHops = 64, signer = null) {
    const [out, seen] = [[], new Set()];
    let cur = rootCircle;
    for (let i = 0; i < maxHops && cur && !seen.has(cur); i++) {
      seen.add(cur);
      const meta = await this.viewJson(cur, 'get_meta', [], signer);
      out.push({ circle: cur, meta });
      cur = meta?.next_circle || '';
    }
    return out;
  }
}
