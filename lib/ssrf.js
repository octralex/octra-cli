import dns from 'node:dns';
import net from 'node:net';
import { errorMessage, isTransientNetworkError, OctraError, parseJson, RpcError, ValidationError } from './errors.js';
export const MAX_OCTRA_RPC_BYTES = 8 * 1024 * 1024;
const [DNS_TTL_MS, MAX_DNS_CACHE, MAX_AGENTS] = [30000, 128, 16];
const [DNS_CACHE, PINNED_AGENTS] = [new Map(), new Map()];
let httpMods = null;
const loadHttpMods = async () => (httpMods ??= await Promise.all([import('node:http'), import('node:https')]));
function pinnedAgent(isHttps, host, addr, http, https) {
  const key = `${isHttps ? 's' : 'h'}:${host}:${addr.address}:${addr.family}`;
  let agent = PINNED_AGENTS.get(key);
  if (agent) return (PINNED_AGENTS.delete(key), PINNED_AGENTS.set(key, agent), agent);
  const lookup = (_h, opts, cb) => (opts?.all ? cb(null, [addr]) : cb(null, addr.address, addr.family));
  const opts = { keepAlive: true, keepAliveMsecs: 15000, maxSockets: 8, maxFreeSockets: 4, lookup };
  agent = new (isHttps ? https : http).Agent(opts);
  if (PINNED_AGENTS.size >= MAX_AGENTS) {
    const [k, old] = PINNED_AGENTS.entries().next().value;
    if (!Object.keys(old.sockets || {}).length) old.destroy();
    PINNED_AGENTS.delete(k);
  }
  return (PINNED_AGENTS.set(key, agent), agent);
}
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);
const METADATA_HOSTS =
  'metadata metadata.google.internal metadata.goog metadata.azure.com metadata.tencentyun.com instance-data instance-data.ec2.internal'.split(
    ' '
  );
const METADATA_DOMAINS = ['.metadata.google.internal', '.metadata.goog', '.ec2.internal'];
export const BLOCKED_OUTBOUND_HOSTS = new Set(['localhost', 'localhost.localdomain', ...METADATA_HOSTS]);
export const canonicalizeHost = h =>
  String(h || '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '')
    .split('%', 1)[0];
const parseUrl = rawUrl => (URL.canParse(String(rawUrl || '').trim()) ? new URL(String(rawUrl || '').trim()) : null);
export const isLoopbackUrl = rawUrl => LOOPBACK_HOSTS.has(parseUrl(rawUrl)?.hostname.toLowerCase());
export function parseIpv6Words(addr) {
  let text = String(addr ?? '');
  const tail = text.lastIndexOf(':') + 1;
  if (tail > 0 && text.slice(tail).includes('.')) {
    if (!net.isIPv4(text.slice(tail))) return null;
    const [a, b, c, d] = text.slice(tail).split('.').map(Number);
    text = `${text.slice(0, tail)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = text.split('::').map(half => (half ? half.split(':') : []));
  if (halves.length > 2) return null;
  const [left, right = []] = halves;
  const fill = 8 - left.length - right.length;
  if (halves.length === 2 ? fill < 1 : fill !== 0) return null;
  const groups = [...left, ...new Array(fill).fill('0'), ...right];
  return groups.every(g => /^[0-9a-f]{1,4}$/i.test(g)) ? groups.map(g => parseInt(g, 16)) : null;
}
export function extractEmbeddedIpv4(w) {
  const bytes = i => [(w[i] >> 8) & 0xff, w[i] & 0xff, (w[i + 1] >> 8) & 0xff, w[i + 1] & 0xff];
  const zero = (from, to) => w.slice(from, to).every(x => x === 0);
  const mapped = zero(0, 5) && (w[5] === 0xffff || (w[5] === 0 && (w[6] !== 0 || w[7] > 1)));
  const translated = zero(0, 4) && w[4] === 0xffff && w[5] === 0;
  const nat64 = w[0] === 0x64 && w[1] === 0xff9b && zero(2, 6);
  if (mapped || translated || nat64) return bytes(6);
  return w[0] === 0x2002 ? bytes(1) : null;
}
const isLocalNat64 = w => w[0] === 0x64 && w[1] === 0xff9b && w[2] === 1;
const isTeredo = w => w[0] === 0x2001 && w[1] === 0;
const isLinkOrSiteLocal = w => (w[0] & 0xffc0) === 0xfe80 || (w[0] & 0xffc0) === 0xfec0;
const isCloudMetadata = w =>
  (w[0] === 0xfd00 && (w[1] === 0xec2 || (w[1] === 0x4004 && w[2] === 0x400))) || (w[0] === 0xfd20 && w[1] === 0xce);
const isMetadataIpv4 = ([a, b, c, d]) =>
  (a === 169 && b === 254) ||
  (a === 168 && b === 63 && c === 129 && d === 16) ||
  (a === 100 && b === 100 && c === 100 && d === 200) ||
  (a === 192 && b === 0 && c === 0) ||
  (a === 198 && (b === 18 || b === 19));
const isUnspecifiedOrMetadataIpv4 = octets => octets[0] === 0 || isMetadataIpv4(octets);
const isUnspecifiedOrMetadataV6 = w => w.every(x => x === 0) || isCloudMetadata(w);
export function isPrivateOrReservedIpv4(octets) {
  const [a, b] = octets;
  const rfc = (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  return a === 0 || a === 10 || a === 127 || a >= 224 || isMetadataIpv4(octets) || rfc;
}
function matchesIp(host, isBlockedV4, isBlockedV6) {
  const family = net.isIP(host);
  if (family === 4) return isBlockedV4(host.split('.').map(Number));
  if (family !== 6) return false;
  const words = parseIpv6Words(host);
  if (!words || isLocalNat64(words) || isTeredo(words) || isLinkOrSiteLocal(words) || isBlockedV6(words)) return true;
  const embedded = extractEmbeddedIpv4(words);
  return Boolean(embedded) && isBlockedV4(embedded);
}
export function isPrivateOrReservedIp(ip) {
  const host = canonicalizeHost(ip);
  const isReservedV6 = w => (w[0] & 0xfe00) === 0xfc00 || w[0] >= 0xff00 || (w.slice(0, 7).every(x => x === 0) && w[7] <= 1);
  return !net.isIP(host) || matchesIp(host, isPrivateOrReservedIpv4, isReservedV6);
}
function isMetadataHost(host) {
  if (METADATA_HOSTS.includes(host) || METADATA_DOMAINS.some(domain => host.endsWith(domain))) return true;
  return matchesIp(host, isUnspecifiedOrMetadataIpv4, isUnspecifiedOrMetadataV6);
}
export function assertSafeRpcEndpoint(rawUrl) {
  const url = parseUrl(rawUrl);
  if (!url) throw new ValidationError('invalid RPC URL');
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new ValidationError('RPC URL must use http:// or https://');
  if (url.username || url.password) throw new ValidationError('RPC URL must not include embedded credentials');
  const host = canonicalizeHost(url.hostname);
  if (!host || isMetadataHost(host)) throw new ValidationError(`blocked RPC endpoint host: ${host || 'empty'}`);
  return url.toString();
}
async function cachedLookup(host, lookupFn = null) {
  if (lookupFn) return lookupFn(host);
  const now = Date.now();
  const hit = DNS_CACHE.get(host);
  if (hit && now - hit.ts < DNS_TTL_MS) return (DNS_CACHE.delete(host), DNS_CACHE.set(host, hit), hit.ips);
  const resolved = await dns.promises.lookup(host, { all: true, verbatim: true });
  const ips = Array.isArray(resolved) ? resolved.map(r => ({ address: r.address, family: r.family })) : [];
  if (ips.length) {
    DNS_CACHE.delete(host);
    if (DNS_CACHE.size >= MAX_DNS_CACHE) DNS_CACHE.delete(DNS_CACHE.keys().next().value);
    DNS_CACHE.set(host, { ts: now, ips });
  }
  return ips;
}
export async function resolveSafeEndpoint(rawUrl, opts = {}) {
  const { allowPrivate = false, requireHttps = false, lookupFn = null } = opts;
  const cleanUrl = assertSafeRpcEndpoint(rawUrl);
  const u = new URL(cleanUrl);
  if (requireHttps && u.protocol !== 'https:') throw new ValidationError('outbound chain RPC URL must use https://');
  const host = canonicalizeHost(u.hostname);
  if (!allowPrivate && (BLOCKED_OUTBOUND_HOSTS.has(host) || /\.(local|internal|localhost|metadata\.goog)$/.test(host)))
    throw new ValidationError('blocked outbound RPC host: ' + host);
  const ipFamily = net.isIP(host);
  if (ipFamily) {
    if (!allowPrivate && isPrivateOrReservedIp(host)) throw new ValidationError(`blocked private or loopback RPC IP: ${host}`);
    return { url: cleanUrl, host, ips: [{ address: host, family: ipFamily }] };
  }
  let resolved;
  try {
    resolved = await cachedLookup(host, lookupFn);
  } catch (err) {
    throw new RpcError(`unable to resolve endpoint host: ${host}`, { cause: err });
  }
  if (!Array.isArray(resolved) || !resolved.length) throw new ValidationError(`unable to resolve endpoint host: ${host}`);
  const badIp = allowPrivate ? ip => isMetadataHost(canonicalizeHost(ip)) : isPrivateOrReservedIp;
  if (resolved.some(r => badIp(r.address))) throw new ValidationError(`blocked host resolving to disallowed IP: ${host}`);
  return { url: cleanUrl, host, ips: resolved };
}
async function singlePinnedHttp(url, options, host, addr, maxBytes, label) {
  const [{ default: http }, { default: https }] = await loadHttpMods();
  const [u, isHttps] = [new URL(url), url.startsWith('https:')];
  const lookup = (_h, opts, cb) => (opts?.all ? cb(null, [addr]) : cb(null, addr.address, addr.family));
  const tls = isHttps && !net.isIP(host) ? { servername: host } : {};
  const sig = options.signal ? { signal: options.signal } : {};
  const rawBody = options.body;
  const bodyBuf = rawBody === undefined || rawBody === null ? null : Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(rawBody);
  const entries = options.headers instanceof Headers ? options.headers.entries() : Object.entries(options.headers || {});
  const headers = {};
  for (const [k, v] of entries) {
    const low = k.toLowerCase();
    if (low !== 'host' && (bodyBuf === null || (low !== 'content-length' && low !== 'transfer-encoding'))) headers[k] = v;
  }
  headers.host = u.host;
  if (bodyBuf !== null) headers['content-length'] = String(bodyBuf.length);
  const method = String(options.method || 'GET').toUpperCase();
  const isIdempotent = ['GET', 'HEAD', 'OPTIONS'].includes(method);
  const reqOpts = { method, headers, lookup, agent: pinnedAgent(isHttps, host, addr, http, https), ...tls, ...sig };
  const wrapErr = err => (err instanceof OctraError ? err : new RpcError(errorMessage(err), { cause: err }));
  return new Promise((resolve, reject) => {
    let connected = false;
    const fail = err => {
      const wrapped = wrapErr(err);
      if (connected && !isIdempotent) wrapped._noIpFailover = true;
      reject(wrapped);
    };
    const req = (isHttps ? https : http).request(u, reqOpts, res => {
      const status = res.statusCode || 0;
      if (status >= 300 && status < 400 && status !== 304)
        return (res.destroy(), req.destroy(), fail(new RpcError(`${label} redirect blocked (HTTP ${status})`)));
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        if ((total += chunk.length) > maxBytes) return res.destroy(new RpcError(`${label} exceeds ${maxBytes} byte cap`));
        chunks.push(chunk);
      });
      res.on('error', fail);
      res.on('end', () => {
        const [buf, headers] = [Buffer.concat(chunks, total), new Headers()];
        for (const [k, v] of Object.entries(res.headers || {}))
          if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(', ') : String(v));
        const text = async () => buf.toString('utf8');
        const reply = { ok: status >= 200 && status < 300, status, headers, arrayBuffer: async () => buf, text };
        resolve({ ...reply, json: async () => JSON.parse(buf.toString('utf8')), body: { cancel: async () => {} } });
      });
    });
    req.on('socket', sock =>
      sock.connecting ? sock.once(isHttps ? 'secureConnect' : 'connect', () => (connected = true)) : (connected = true)
    );
    req.on('error', fail);
    req.end(bodyBuf ?? undefined);
  });
}
export async function pinnedFetch(rawUrl, options = {}, cfg = {}) {
  const { allowPrivate = false, requireHttps = false, maxBytes = MAX_OCTRA_RPC_BYTES, label = 'response' } = cfg;
  const { fetchFn = null, lookupFn = null, pinned: givenPinned = null } = cfg;
  const target = givenPinned || (await resolveSafeEndpoint(rawUrl, { allowPrivate, requireHttps, lookupFn }));
  if (fetchFn) return fetchFn(target.url, { ...options, redirect: 'error' });
  if (!target.ips?.length) throw new RpcError(`no resolved IPs for ${target.host || rawUrl}`);
  let lastErr;
  for (const addr of target.ips) {
    try {
      return await singlePinnedHttp(target.url, options, target.host, addr, maxBytes, label);
    } catch (err) {
      lastErr = err;
      if (options.signal?.aborted || err._noIpFailover || !isTransientNetworkError(err)) throw err;
    }
  }
  if (target.host) DNS_CACHE.delete(target.host);
  throw lastErr;
}
export async function discardBody(res) {
  try {
    return (await res.body?.cancel?.(), undefined);
  } catch (err) {
    return new RpcError('could not discard the response body', { cause: err });
  }
}
async function readWholeBody(res) {
  if (typeof res.arrayBuffer === 'function') return Buffer.from(await res.arrayBuffer());
  const text = typeof res.text === 'function' ? await res.text() : JSON.stringify(await res.json());
  return Buffer.from(text, 'utf8');
}
export async function readBoundedBuffer(res, maxBytes, label = 'response') {
  const overCap = `${label} exceeds ${maxBytes} byte cap`;
  if (Number(res.headers?.get?.('content-length') || 0) > maxBytes)
    throw new RpcError(overCap, { cause: await discardBody(res) });
  const [streamed, chunks] = [typeof res.body?.[Symbol.asyncIterator] === 'function', []];
  let total = 0;
  for await (const chunk of streamed ? res.body : [await readWholeBody(res)]) {
    const buf = Buffer.from(chunk);
    if ((total += buf.length) > maxBytes) throw new RpcError(overCap);
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}
export const readBoundedText = async (res, maxBytes, label = 'response') =>
  (await readBoundedBuffer(res, maxBytes, label)).toString('utf8');
export async function readBoundedJson(res, maxBytes = MAX_OCTRA_RPC_BYTES, label = 'RPC response') {
  return parseJson(await readBoundedText(res, maxBytes, label), `invalid JSON in ${label}`, RpcError);
}
export function normalizeLocalBaseUrl(rawUrl) {
  const s = `${rawUrl || ''}`.trim().replace(/\/+$/, '');
  if (!s) throw new ValidationError('local model endpoint URL required (e.g. http://127.0.0.1:11434/v1)');
  const u = new URL(assertSafeRpcEndpoint(s));
  if (u.search || u.hash) throw new ValidationError('local model URL must not contain query parameters or fragments');
  const host = canonicalizeHost(u.hostname);
  if (/\.(internal|metadata\.goog)$/.test(host)) throw new ValidationError('blocked local model host: ' + host);
  const clean = u.toString().replace(/\/+$/, '');
  return clean.replace(/\/chat\/completions$/, '');
}
