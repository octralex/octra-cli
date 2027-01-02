import { isChatSyncSlot, LOCAL_ONLY_TAG } from './agent-names.js';
import { AuthError, ValidationError, errorMessage } from './errors.js';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { CIRCLE_RE, createVaultV2, openVaultV2 } from './crypto.js';
import { AGENTS_PLAYBOOK_SLOT } from './playbook.js';
import { parseRecoveryFile, buildRecoveryRecord } from './recovery.js';
import { readWasmUpgradePayload, writeAtomic, expandHomePath } from './fs-safe.js';
import { saveWorkspaceConfig, sessionCall } from './session.js';
import { loadSettings, setSetting } from './settings.js';
import { findWorkspace } from './workspace-registry.js';
import { matchesWorkspace } from './daemon-local.js';
export { matchesWorkspace };
import { buildModelPromptParams } from './compute.js';
import { parseOctRaw, formatOctRaw } from './networks.js';
import { buildOctraDocsReference } from './octra-docs.js';
import { queryDocsCache, syncOctraDocs, getDocsCacheStatus, listCachedDocs } from './docs-sync.js';
export const invalid = (message, ErrorType = ValidationError) => {
  throw new ErrorType(message);
};
export const escapeTo = (escapeValue, escapeLabel = escapeValue) => ({ escapeValue, escapeLabel });
export const isPresent = value => value !== null && value !== undefined;
export const reviewTitle = kind =>
  kind === 'sign'
    ? 'review signature'
    : kind === 'compute'
      ? 'review compute quote'
      : kind === 'privacy'
        ? 'review privacy operation'
        : 'review transaction';
export const option = (value, label, hint = '', danger = false) => ({ value, label, hint, danger });
export const labels = fields => Object.entries(fields).flatMap(([key, label]) => (label ? [option(key, label)] : []));
export const items = keys => keys.split(' ').map(key => option(key, key));
export const reviewOption = (value, label, hint = '') => ({ ...option(value, label, hint), review: true });
export const parseList = (value, delimiter = ',') =>
  (value ? String(value).split(delimiter) : []).map(s => s.trim()).filter(Boolean);
export const checkSlot = slot => isChatSyncSlot(slot) && invalid('chat sync slots are managed by /chat sync');
export async function readContext(slot, get) {
  checkSlot(slot);
  const current = await get(slot);
  if (current) checkSlot(current.slot);
  return current;
}
export function noteFields(opts, slot, body, agent, title = '') {
  checkSlot(slot);
  const tags = parseList(opts.tags);
  if (opts.private && !tags.includes(LOCAL_ONLY_TAG)) tags.push(LOCAL_ONLY_TAG);
  return { slot, title: opts.title || title, body, summary: opts.summary || '', tags, agent, pin: Boolean(opts.pin) };
}
export const archiveNote = ({ slot, title, body, tags, rev }, agent) => ({
  slot,
  title,
  body,
  ...(Array.isArray(tags) && { tags }),
  agent,
  expectedRev: rev,
  archive: true
});
export function handoffFields(opts, title, body, agent) {
  const { from: fromAgent = agent, to: toAgent = 'any', summary = '', ctx: ctxSlot = '', priority = 'normal' } = opts;
  return { fromAgent, toAgent, title, body, summary, ctxSlot, priority, isPrivate: !!opts.private };
}
export function secretFields(opts, name, value) {
  const { kind = 'secret', policy = 'owner-only', desc: description = '' } = opts;
  return { name, kind, policy, value, description, tags: parseList(opts.tags) };
}
export const archiveSecret = ({ name, kind, chain, address, policy, rpc_url: rpcUrl, rev }) => {
  const id = { name, kind, chain, address, policy, rpcUrl };
  return { ...id, value: '', expectedRev: rev, archive: true };
};
export const walletFields = (opts, name, chain) => {
  return { name, chain, rpcUrl: opts.rpc || '', description: opts.desc || '', overwrite: Boolean(opts.force) };
};
export function storeModel(key, spec) {
  setSetting(key, spec || null);
}
export function storeComputeModel(spec, template) {
  if (template) buildModelPromptParams('test', template);
  const saved = { ...spec, params_template: template };
  return (storeModel('compute_model', saved), saved);
}
export const DEFAULT_WASM = fileURLToPath(new URL('../dist/agent-cloud.wasm', import.meta.url));
export const workspaceDescription =
  'encrypted octra circle for intents, shared memory, handoffs, secrets, and multi-chain wallets';
export function upgradeCandidate(wasmPath) {
  const payload = readWasmUpgradePayload(wasmPath);
  if (!payload.version) invalid(`candidate WASM has no octracloud-wasm version tag (${wasmPath})`);
  return payload;
}
export async function syncRotatedKeyToSession(client, sessionId, ownerToken, epoch) {
  const key = client.keysByEpoch?.get?.(epoch);
  const extra = key ? { epoch, enc_key_b64: Buffer.from(key.buffer, key.byteOffset, key.byteLength).toString('base64') } : {};
  await sessionCall('sync_keys', { session_id: sessionId, owner_token: ownerToken, ...extra });
}
function vaultMatchesClient(vaultV2, signer, password, warn) {
  if (!vaultV2) return false;
  if (!password) return true;
  try {
    return openVaultV2(vaultV2, password).address === signer?.address;
  } catch (err) {
    warn?.('skipping unreadable vault candidate: ' + errorMessage(err));
    return false;
  }
}
export async function workspaceVault(client, cfg, handle, warn) {
  const { circleId, signer, password } = client;
  const regVault = findWorkspace(circleId)?.vault_v2 || '';
  const cached = regVault || (cfg.circle_id === circleId && cfg.vault_v2 ? cfg.vault_v2 : '');
  const sameOwner = !cfg.owner || !signer?.address || cfg.owner === signer.address;
  if (cached && (password ? vaultMatchesClient(cached, signer, password, warn) : sameOwner)) return cached;
  if (client.rpc?.viewJson) {
    for (const query of new Set([signer?.address, handle].filter(Boolean))) {
      try {
        const v = await client.rpc.viewJson(circleId, 'get_vault', [query], signer);
        const ownerOk = !v?.addr || !signer?.address || v.addr === signer.address;
        if (v?.exists && v.vault && ownerOk && vaultMatchesClient(v.vault, signer, password, warn)) return v.vault;
      } catch (err) {
        warn('vault lookup failed: ' + errorMessage(err));
      }
    }
  }
  return '';
}
const vaultConfig = ({ vault_v2 }) => (vault_v2 ? { vault_v2 } : {});
export function saveJoin(net, { client, status, owner }, fallback = {}) {
  const [privacy, cloud_name] = [livePrivacy(client, status), status?.info?.name || ''];
  const handle = client.handle || fallback.handle;
  const rootCircleId = Array.isArray(client.shardChain) && client.shardChain.length ? client.shardChain[0] : client.circleId;
  const ids = {
    workspace_mode: 'circle',
    workspace_id: client.circleId,
    root_circle_id: rootCircleId,
    workspace_name: cloud_name || handle || client.circleId
  };
  const target = { ...ids, network: net.id, rpc_url: net.rpc_url, circle_id: client.circleId, cloud_name, handle };
  const joined = {
    owner: owner || status.meta.owner,
    signer_address: client.signer.address,
    privacy_class: privacy,
    joined_at: new Date().toISOString()
  };
  const matchIds = Array.isArray(client.shardChain) ? client.shardChain : [];
  saveWorkspaceConfig({ ...target, ...joined, ...vaultConfig(fallback), setup_complete: true }, { matchIds });
  return { ...target, address: client.signer.address, key_epoch: client.keyEpoch };
}
export function saveDeployment(net, deployed, { cloudName, handle, owner }, pending = false) {
  const { circle_id, vault_v2 } = deployed,
    network = net.id;
  const privacy = livePrivacy(deployed.client, deployed.privacy_class || deployed.privacy_error ? deployed : undefined);
  const ids = { workspace_mode: 'circle', workspace_id: circle_id, workspace_name: cloudName || handle || circle_id };
  const target = { ...ids, network, rpc_url: net.rpc_url, circle_id, privacy_class: privacy, ...vaultConfig(deployed) };
  const metadata = {
    cloud_name: cloudName,
    handle,
    owner,
    signer_address: owner,
    deployed_at: new Date().toISOString(),
    setup_complete: !pending
  };
  const resume = pending ? { pending_setup_circle: circle_id, pending_setup_network: network } : {};
  saveWorkspaceConfig({ ...target, ...metadata, ...resume });
  return { network, rpcUrl: net.rpc_url, circleId: circle_id, handle, owner, privacyClass: privacy, vaultV2: vault_v2 || '' };
}
export function pendingSetup(cfg, circleId, network) {
  const pendingNet = cfg.pending_setup_network || cfg.network;
  const same = (cfg.pending_setup_circle || cfg.circle_id) === circleId;
  return cfg.setup_complete === false && same && (!pendingNet || !network || pendingNet === network);
}
export function livePrivacy(client, status) {
  if (client?.privacyError || client?.privacy_error || status?.privacy_error) return '';
  return (status === undefined ? (client?.privacyClass ?? client?.privacy_class) : status?.privacy_class) || '';
}
export function exclusive(fn, fallback, done) {
  let active = false;
  return async (...args) => {
    if (active) return fallback;
    active = true;
    try {
      return await fn(...args);
    } finally {
      active = false;
      done?.();
    }
  };
}
export function parseSyncCapOu(value) {
  const cap = BigInt(parseOctRaw(value));
  if (cap < 1000n || cap > BigInt(Number.MAX_SAFE_INTEGER)) invalid('cap must be at least 0.001 OCT and fit in safe integer OU');
  return Number(cap);
}
export const redactError = err => errorMessage(err).replace(/(?:0x)?[a-f0-9]{64,}|[A-Za-z0-9+/]{43,}={0,2}/gi, '[redacted]');
export function saveRecovery(file, record) {
  const [target, parsed] = [path.resolve(expandHomePath(file)), parseRecoveryFile(record)];
  if (!parsed.privacy_class) delete parsed.privacy_class;
  return (writeAtomic(target, JSON.stringify(parsed, null, 2) + '\n', 0o600, { secureParent: false }), target);
}
export const rows = fields => Object.entries(fields).map(([k, v]) => [k, String(v ?? '')]);
export function computeReceipt({ request_id, certificate, quote }) {
  const { root, signer_count, selected_count } = certificate || {};
  const quorum = certificate ? signer_count + '/' + selected_count + ' validators' : '';
  return rows({ 'request ID': request_id, certificate: root, quorum, 'quote used': quote?.used, 'quote unused': quote?.unused });
}
export const syncConsent = cap =>
  rows({
    encrypted: 'circle key holders can read synced messages. providers see what you send them.',
    public: 'wallet, circle, timing, sizes and fees stay visible onchain after a reset.',
    'on this device': 'old chat stays here. turn sync off to read it.',
    excluded: '@local, local-only and /dir turns, errors and drafts. keep secrets in the vault.',
    'device cap': formatOctRaw(cap) + ' OCT (' + cap + ' OU)'
  });
export async function workspaceRecovery(client, cfg, network, fallback, warn, circleId, status) {
  const { signer, password, rpcUrl } = client;
  const [handle, owner] = [client.handle || fallback || 'owner', signer?.address || status?.address || ''];
  let vaultV2 = await workspaceVault(client, cfg, handle, warn);
  if (!vaultV2 && password && signer?.privB64)
    vaultV2 = createVaultV2({ address: owner, public_key: signer.pubB64, private_key: signer.privB64 }, password);
  if (!vaultV2) invalid('could not retrieve or create encrypted workspace vault. no recovery file was written', AuthError);
  const privacyClass = livePrivacy(client, status);
  return buildRecoveryRecord({ network, circleId: client.circleId || circleId, handle, owner, rpcUrl, privacyClass, vaultV2 });
}
export function docsCircle(target) {
  if (['clear', 'none'].includes(target)) setSetting('docs_circle_id', '');
  else if (target && CIRCLE_RE.test(target)) setSetting('docs_circle_id', target);
  else if (target) invalid('invalid circle ID');
  return loadSettings().docs_circle_id || null;
}
export function playbookNote(body, agent) {
  const title = 'agents.md workspace playbook';
  const summary = 'shared octra, circle, explorer, handoff, approval, and terminal chat guide for all agents';
  return { slot: AGENTS_PLAYBOOK_SLOT, title, summary, body, tags: ['agents', 'playbook', 'pinned'], agent, pin: true };
}
export const validator =
  (check, describe = errorMessage) =>
  value => {
    try {
      return check(value) || '';
    } catch (err) {
      return describe(err);
    }
  };
export async function runDocsMenu(app, ui, raw = '') {
  const { client, pick, notify, ask, info, busy } = ui;
  const [[sub, ...args], networkId, rpcUrl] = [raw.trim().split(/\s+/), app.network, client?.rpcUrl];
  const [tail, title] = [args.join(' '), 'octra docs · ' + sub];
  if (sub === 'sync' || sub === 'refresh') {
    busy('syncing octra docs');
    const result = await syncOctraDocs({ rpcUrl, force: true, minIntervalMs: 0 });
    return !result.ok ? notify(result.error || 'docs sync failed', true) : info(title, result.source, rows(result));
  }
  if (sub === 'status') return info(title, '', rows(getDocsCacheStatus()));
  if (sub === 'circle') {
    const target = tail || (await ask('official docs circle ID', 'oct... or clear'));
    if (!target) invalid('invalid circle ID');
    docsCircle(target);
    return notify('docs source updated');
  }
  if (['search', 'find', 'ls', 'list', 'browse'].includes(sub)) {
    const query = ['search', 'find'].includes(sub) ? tail || (await ask('search octra docs', 'keyword')) : '';
    const pages = query ? queryDocsCache({ action: 'search', query, networkId }).matches : listCachedDocs({ networkId }).pages;
    if (!pages.length) return info(title, 'no matches');
    return runDocsMenu(
      app,
      ui,
      'get ' +
        (await pick(
          title,
          pages.map(p => option(p.slug, p.title, p.route))
        ))
    );
  }
  if (['get', 'read'].includes(sub)) {
    const doc = queryDocsCache({ action: 'get', page: tail || (await ask('open doc page', 'slug or route')), networkId });
    return info('octra docs · ' + doc.title, doc.body, rows({ url: doc.url, source: doc.source, commit: doc.commit }));
  }
  if (sub === 'ref') return info('octra docs', buildOctraDocsReference({ networkId, rpcUrl, cacheStatus: getDocsCacheStatus() }));
  return runDocsMenu(app, ui, await pick('octra docs', items('sync search browse ref circle status')));
}
export const wipeEvm = session => (session.priv32?.fill(0), (session.priv32 = null));
