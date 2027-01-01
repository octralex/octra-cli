import { NETWORKS } from './networks.js';
import path from 'node:path';
import { CIRCLE_RE } from './crypto-kdf.js';
import { Rpc } from './rpc.js';
import { assertSafeRpcEndpoint, pinnedFetch, readBoundedBuffer } from './ssrf.js';
import { errorMessage, parseJson, ProtocolError, RpcError, ValidationError } from './errors.js';
import { writeAtomic, removeIfExists } from './fs-safe.js';
import {
  buildDocsManifest,
  DEFAULT_DOCS_BASE_URL,
  diffDocsManifest,
  getDocsCacheDir,
  loadCachedDocsManifest
} from './docs-cache.js';
import { MAX_PAGE_BYTES, pageFilePath, parseLlmsTxt, resolveConfiguredDocsCircle, SHA256_RE } from './docs-cache.js';
import { sha256Buf, validateDocsManifest, verifyLocalPage } from './docs-cache.js';
export * from './docs-cache.js';
export const DEFAULT_DOCS_SYNC_INTERVAL_MS = 6 * 3600 * 1000;
const [MAX_RELEASE_BYTES, MAX_LLMS_BYTES] = [256 * 1024, 4 * 1024 * 1024];
async function fetchCircleAssetUtf8(rpc, circleId, assetPath) {
  const res = await rpc.call('circle_asset', [circleId, assetPath], 2);
  if (res.error) throw new RpcError(`circle_asset ${assetPath}: ${res.error.message || JSON.stringify(res.error)}`);
  const obj = res.result;
  if (typeof obj?.body_b64 !== 'string') throw new ProtocolError(`circle_asset ${assetPath}: missing body_b64`);
  const buf = Buffer.from(obj.body_b64, 'base64');
  if (buf.length > MAX_PAGE_BYTES) throw new ProtocolError(`circle_asset ${assetPath}: exceeds ${MAX_PAGE_BYTES} byte cap`);
  if (obj.blob_hash !== undefined && obj.blob_hash !== null && String(obj.blob_hash).trim() !== '') {
    const expectedHash = String(obj.blob_hash).trim().toLowerCase();
    if (!SHA256_RE.test(expectedHash)) throw new ProtocolError(`circle_asset ${assetPath}: malformed blob_hash`);
    if (sha256Buf(buf) !== expectedHash) throw new ProtocolError(`circle_asset ${assetPath}: blob_hash verification failed`);
  }
  return { buf, text: buf.toString('utf8'), meta: obj };
}
function loadLocalSafe(stateDir, force) {
  try {
    return loadCachedDocsManifest(stateDir);
  } catch (err) {
    if (force) return null;
    throw new ValidationError(`${errorMessage(err)} (rerun with --force to rebuild the docs cache)`, { cause: err });
  }
}
export async function syncDocsFromCircle(opts = {}) {
  const { circleId, rpcUrl = NETWORKS.mainnet.rpc_url, rpc = null, stateDir = '', force = false } = opts;
  if (!CIRCLE_RE.test(String(circleId || ''))) throw new ValidationError(`invalid docs circle ID: ${circleId}`);
  const [client, cacheDir] = [rpc || new Rpc(rpcUrl), getDocsCacheDir(stateDir)];
  const local = loadLocalSafe(stateDir, force);
  const { text: manifestText } = await fetchCircleAssetUtf8(client, circleId, '/manifest.json');
  const remote = validateDocsManifest(parseJson(manifestText, 'invalid circle docs manifest JSON'));
  const next = { ...remote, source: 'circle', circle_id: circleId, rpc_url: rpcUrl || client.urls?.[0] || '' };
  const read = async slug => (await fetchCircleAssetUtf8(client, circleId, '/pages/' + slug + '.md')).buf;
  return update(cacheDir, local, next, read);
}
function report({ source, circle_id, base_url, commit, pages }, fetched = 0, removed = 0) {
  const total_pages = pages.length,
    unchanged = total_pages - fetched;
  const counts = { total_pages, unchanged, fetched, removed, updated: !!(fetched || removed) };
  return { ok: true, source, commit, ...(source === 'circle' ? { circle_id } : { base_url }), ...counts };
}
async function update(dir, local, next, read) {
  const diff = diffDocsManifest(next, local, { verifyPageFn: p => verifyLocalPage(dir, p) });
  const [changed, staged] = [[...diff.added, ...diff.updated], []];
  for (const page of changed) {
    if (!read) throw new ProtocolError('docs cache changed during verification');
    const buf = await read(page.slug);
    if (buf.length !== page.bytes || sha256Buf(buf) !== page.sha256)
      throw new ProtocolError('docs integrity mismatch for /pages/' + page.slug + '.md');
    staged.push([page.slug, buf]);
  }
  for (const [slug, buf] of staged) writeAtomic(pageFilePath(dir, slug), buf);
  const saved = { ...next, synced_at: new Date().toISOString() };
  writeAtomic(path.join(dir, 'manifest.json'), JSON.stringify(saved, null, 2) + '\n');
  for (const p of diff.removed) removeIfExists(pageFilePath(dir, p.slug));
  return report(saved, changed.length, diff.removed.length);
}
const SAFE_ETAG_RE = /^(?:W\/)?"[\x21\x23-\x7e]{0,192}"$/;
const cleanEtag = v => (SAFE_ETAG_RE.test(String(v || '').trim()) ? String(v).trim() : '');
export async function syncDocsFromHttp(opts = {}) {
  const { baseUrl, stateDir = '', force = false, timeoutMs = 15000 } = opts;
  const { fetchFn = null, lookupFn = null, allowCustomOrigin = false } = opts;
  const cleanBase = String(baseUrl || DEFAULT_DOCS_BASE_URL).replace(/\/+$/, '');
  if (!allowCustomOrigin && cleanBase !== DEFAULT_DOCS_BASE_URL)
    throw new ValidationError(`docs sync only allows official origin ${DEFAULT_DOCS_BASE_URL}`);
  if (allowCustomOrigin) {
    assertSafeRpcEndpoint(cleanBase);
    const parsedBase = new URL(cleanBase);
    if (parsedBase.search || parsedBase.hash) throw new ValidationError('docs base URL must not contain query or fragment');
  }
  const [cacheDir, local] = [getDocsCacheDir(stateDir), loadLocalSafe(stateDir, force)];
  const intact = () => Boolean(local && local.pages.every(p => verifyLocalPage(cacheDir, p)));
  const sameOrigin = local?.source === 'http' && (local?.base_url || DEFAULT_DOCS_BASE_URL).replace(/\/+$/, '') === cleanBase;
  const localEtag = cleanEtag(local?.etag);
  const headers = !force && sameOrigin && localEtag && intact() ? { 'If-None-Match': localEtag } : {};
  const fetchFile = (name, hdrs, maxBytes = MAX_LLMS_BYTES) => {
    const cfg = {
      allowPrivate: allowCustomOrigin,
      requireHttps: !allowCustomOrigin,
      maxBytes,
      label: `docs ${name}`,
      fetchFn,
      lookupFn
    };
    return pinnedFetch(cleanBase + '/' + name, { headers: hdrs, signal: AbortSignal.timeout(timeoutMs) }, cfg);
  };
  const relRes = await fetchFile('release.json', headers, MAX_RELEASE_BYTES);
  if (relRes.status === 304 && headers['If-None-Match'] && intact()) return update(cacheDir, local, local);
  if (!relRes.ok) throw new RpcError(`docs release check failed: HTTP ${relRes.status}`);
  const etag = cleanEtag(relRes.headers?.get?.('etag') || '');
  const relBuf = await readBoundedBuffer(relRes, MAX_RELEASE_BYTES, 'docs release.json');
  const release = parseJson(relBuf.toString('utf8'), 'docs release.json is not valid JSON');
  const commit = String(release?.commit || '').trim();
  const expectedLlmsSha = `${release?.files?.['llms.txt'] || ''}`.trim().toLowerCase();
  if (!SHA256_RE.test(expectedLlmsSha)) throw new ProtocolError('docs release.json contains invalid llms.txt SHA-256');
  if (!force && sameOrigin && local?.llms_sha256 === expectedLlmsSha && intact())
    return update(cacheDir, local, { ...local, commit: commit || local.commit, ...(etag && { etag }) });
  const llmsRes = await fetchFile('llms.txt');
  if (!llmsRes.ok) throw new RpcError(`docs llms.txt fetch failed: HTTP ${llmsRes.status}`);
  const llmsBuf = await readBoundedBuffer(llmsRes, MAX_LLMS_BYTES, 'docs llms.txt');
  const actualSha = sha256Buf(llmsBuf);
  if (actualSha !== expectedLlmsSha) throw new ProtocolError('docs llms.txt SHA-256 mismatch against release.json');
  const pages = parseLlmsTxt(llmsBuf.toString('utf8'), { baseUrl: cleanBase });
  if (!pages.length) throw new ProtocolError('docs llms.txt contained no parseable pages');
  const nextManifest = buildDocsManifest(pages, { baseUrl: cleanBase, commit, llmsSha256: actualSha, etag });
  const bodies = new Map(pages.map(p => [p.slug, p.body]));
  return update(cacheDir, local, nextManifest, slug => Buffer.from(bodies.get(slug)));
}
export async function syncOctraDocs(opts = {}) {
  const { stateDir, docsCircleId, minIntervalMs = DEFAULT_DOCS_SYNC_INTERVAL_MS, force } = opts;
  const [cacheDir, local] = [getDocsCacheDir(stateDir), loadLocalSafe(stateDir, force)];
  const localIntact = Boolean(local && local.pages.every(p => verifyLocalPage(cacheDir, p)));
  const age = Date.now() - Date.parse(local?.synced_at);
  if (!force && localIntact && age >= 0 && age < minIntervalMs) return { ...report(local), skipped: true };
  const circleId = String(docsCircleId || resolveConfiguredDocsCircle(stateDir) || '').trim();
  let circleError = '';
  if (circleId) {
    try {
      return await syncDocsFromCircle({ ...opts, circleId });
    } catch (err) {
      circleError = err?.message || String(err);
    }
  }
  try {
    const httpRes = await syncDocsFromHttp(opts);
    return circleError ? { ...httpRes, circle_fallback_reason: circleError } : httpRes;
  } catch (err) {
    const failure = { ok: false, fallback: local ? 'stale_cache' : 'bundled', error: err?.message || String(err) };
    if (circleError) failure.circle_error = circleError;
    return { ...failure, total_pages: local?.pages?.length || 0, commit: local?.commit || '' };
  }
}
export function estimateCircleAssetFeeFloor(rawBytes) {
  const bound = 3 * Math.ceil(Math.max(0, Number(rawBytes || 0)) / 3);
  return 5000 * 2 ** [4096, 16384, 32768, 131072, 524288, 2097152, 8388608].filter(n => bound > n).length;
}
export function planDocsCircleSync({ pages = [], onchainManifest = null, commit = '', baseUrl } = {}) {
  const manifest = buildDocsManifest(pages, { source: 'circle', commit, baseUrl }),
    diff = diffDocsManifest(manifest, onchainManifest);
  const [bodies, uploads] = [new Map(pages.map(p => [p.slug, p.body])), []];
  function upload(path, slug, type, body, sha256 = sha256Buf(body)) {
    const bytes = Buffer.byteLength(body),
      content_type = type + '; charset=utf-8',
      fee_floor_ou = estimateCircleAssetFeeFloor(bytes);
    uploads.push({ path, slug, content_type, bytes, sha256, fee_floor_ou, body });
  }
  for (const { slug, sha256 } of [...diff.added, ...diff.updated])
    upload('/pages/' + slug + '.md', slug, 'text/markdown', bodies.get(slug) || '', sha256);
  if (uploads.length || diff.removed.length || onchainManifest?.commit !== manifest.commit)
    upload('/manifest.json', '_manifest', 'application/json', JSON.stringify(manifest, null, 2) + '\n');
  const total = field => uploads.reduce((sum, u) => sum + u[field], 0);
  const costs = { total_uploads: uploads.length, total_bytes: total('bytes'), total_fee_floor_ou: total('fee_floor_ou') };
  return { manifest, diff, uploads, ...costs, unchanged_count: diff.unchanged.length };
}
