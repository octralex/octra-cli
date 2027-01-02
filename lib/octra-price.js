import { CIRCLE_RE } from './crypto-kdf.js';
import { errorMessage } from './errors.js';
import { NETWORKS } from './networks.js';
import { isRetryableRpcError, Rpc } from './rpc-core.js';
export const ARKENSTONE_ORACLE_PROGRAM = 'oct3y7BqVLAJQ1y8koGdDwEAxkpnRtknh7MZFUrm6h1SN48';
export const PRICE_TTL_MS = 5 * 60 * 1000;
export const FAIL_COOLDOWN_MS = 55 * 1000;
const ORACLE_DECIMALS = 1e8;
let cache = null;
let lastFailure = null;
let inflight = null;
export function clearOctPriceCache() {
  cache = null;
  lastFailure = null;
  inflight = null;
}
export function getOctPriceDiagnostics() {
  return { cached: cache, lastFailure };
}
export function parseArkenstonePrice(reply) {
  if (!reply || reply.error) return null;
  const raw = reply?.result?.result ?? reply?.result;
  if (raw === null || raw === undefined) return null;
  const text = String(raw)
    .trim()
    .replace(/^"(.*)"$/, '$1');
  if (!/^\d+$/.test(text)) return null;
  const n = BigInt(text);
  if (n <= 0n || n > 100000000000000n) return null;
  const priceUsd = Number(n) / ORACLE_DECIMALS;
  return Number.isFinite(priceUsd) && priceUsd > 0 && priceUsd < 1e6 ? priceUsd : null;
}
export function getCachedOctPrice(now = Date.now()) {
  if (cache && now - cache.fetchedAt < PRICE_TTL_MS) return cache;
  return null;
}
export function formatUsdPrice(usd) {
  const n = Number(usd);
  if (!Number.isFinite(n) || n <= 0) return '';
  if (n < 0.1) return '$' + n.toFixed(4);
  if (n < 10) return '$' + n.toFixed(3);
  return '$' + n.toFixed(2);
}
export function formatOctUsd(octAmount, priceUsd) {
  const [oct, px] = [Number(octAmount), Number(priceUsd)];
  if (!Number.isFinite(oct) || oct < 0 || !Number.isFinite(px) || px <= 0) return '';
  const total = oct * px;
  return total > 0 && total < 0.01 ? '~$' + total.toFixed(4) : '~$' + total.toFixed(2);
}
export async function fetchOctPrice(opts = {}) {
  const { network = 'mainnet', rpc = null, rpcUrl = '', timeoutMs = 6500, force = false } = opts;
  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const now = nowFn();
  if (String(network).trim().toLowerCase() !== 'mainnet') return null;
  const hit = !force && getCachedOctPrice(now);
  if (hit) return hit;
  if (!force && lastFailure && now - lastFailure.at < FAIL_COOLDOWN_MS) return null;
  const envOracle = typeof opts.oracleAddress === 'string' ? opts.oracleAddress : process.env.OCTRA_PRICE_ORACLE || '';
  const program = envOracle.trim() || ARKENSTONE_ORACLE_PROGRAM;
  if (!CIRCLE_RE.test(program)) return null;
  if (inflight && !force) return inflight;
  const run = (async () => {
    const ctrl = new AbortController();
    const ms = Math.min(10000, Math.max(250, Number(timeoutMs) || 6500));
    const timer = setTimeout(() => ctrl.abort(), ms);
    timer.unref?.();
    try {
      const client = rpc || new Rpc(rpcUrl || NETWORKS.mainnet.rpc_url, 'mainnet');
      if (typeof client?.call !== 'function') return null;
      const reply = await client.call('octra_programCall', [program, 'get_price', ['oct-usd', 60]], 3, ctrl.signal);
      const priceUsd = parseArkenstonePrice(reply);
      if (priceUsd === null) {
        const retryable = Boolean(reply?.error && isRetryableRpcError(reply.error));
        if (!retryable) lastFailure = { at: nowFn(), error: reply?.error ? JSON.stringify(reply.error) : 'invalid oracle quote' };
        return null;
      }
      cache = { priceUsd, source: 'arkenstone', program, fetchedAt: nowFn() };
      lastFailure = null;
      return cache;
    } catch (err) {
      const msg = errorMessage(err);
      const transient =
        ctrl.signal.aborted ||
        err?.name === 'AbortError' ||
        isRetryableRpcError(err) ||
        /abort|timed out|program view busy|-32005|-32012/i.test(msg);
      if (!transient) lastFailure = { at: nowFn(), error: msg };
      return null;
    } finally {
      clearTimeout(timer);
    }
  })();
  inflight = run;
  return run.finally(() => {
    if (inflight === run) inflight = null;
  });
}
