import * as sync from './chat-sync-merge.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as fsSafe from './fs-safe.js';
import { AuthError, IoError, ValidationError, isTransientNetworkError } from './errors.js';
import { isLocalWorkspaceId } from './local-store-format.js';
import { isTxNotFoundReply } from './rpc-core.js';
import { loadSettings, readStrictJsonFile, setSetting, withStateLockSync } from './settings.js';
import { findWorkspace, setWorkspaceActiveAgent, updateRegistryVault, upsertWorkspace } from './workspace-registry.js';
const { writeExclusive, defaultStateDir, ensureDirSecure, writeAtomic, writeDurable } = fsSafe;
const { readJsonFileIfExists, removeIfExists } = fsSafe;
const readJson = fsSafe.readJsonOrDefault;
export const getStateDir = defaultStateDir,
  STATE_DIR = getStateDir();
const statePath = file => path.join(getStateDir(), file);
const legacyPath = file => path.join(os.homedir(), '.octra-cloud', file);
export const [getConfigPath, getDefaultSock] = [() => statePath('config.json'), () => statePath('session.sock')];
export const ensureStateDir = () => ensureDirSecure(getStateDir());
export function assertWritableStateDir(stateDir = getStateDir()) {
  const dir = ensureDirSecure(stateDir);
  const cfgPath = path.join(dir, 'config.json');
  const st = fs.lstatSync(cfgPath, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new IoError(`refusing non-regular config file: ${cfgPath}`);
  const probe = path.join(dir, `.write-check.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
  writeExclusive(probe, '', 0o600, { secureParent: true });
  removeIfExists(probe);
  return dir;
}
const allowLegacy = () => !process.env.OCTRA_HOME && !process.env.OCTRA_CLOUD_HOME;
function readConfigRaw() {
  const cur = readStrictJsonFile(getConfigPath(), 'config.json');
  const legacy = !cur.exists && allowLegacy();
  const leg = legacy ? readStrictJsonFile(legacyPath('config.json'), 'config.json') : { exists: false, data: null };
  const data = cur.exists ? cur.data : leg.exists ? leg.data : {};
  if (!cur.exists && !leg.exists) return { data: {}, migrated: false };
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new ValidationError('invalid workspace configuration');
  return { data, migrated: leg.exists && Object.keys(data).length > 0 };
}
export function loadLocalConfig() {
  const { data, migrated } = readConfigRaw();
  if (migrated) saveLocalConfig(data);
  return data;
}
export function legacySocketPath() {
  const sock = legacyPath('session.sock');
  return !process.env.OCTRA_SOCK && !process.env.OCTRA_CLOUD_SOCK && allowLegacy() && fs.existsSync(sock) ? sock : null;
}
const keys =
  'workspace_mode workspace_id workspace_name network rpc_url circle_id root_circle_id privacy_class vault_v2 cloud_name handle owner signer_address deployed_at joined_at';
const WORKSPACE_CONFIG_KEYS = (keys + ' setup_complete pending_setup_circle pending_setup_network').split(' ');
const writeConfigRaw = cfg => (ensureStateDir(), writeDurable(getConfigPath(), JSON.stringify(cfg, null, 2) + '\n', 0o600));
export const saveLocalConfig = cfg => withStateLockSync(() => writeConfigRaw(cfg));
export function saveWorkspaceConfig(fields = {}, opts = {}) {
  const next = { ...loadLocalConfig() };
  for (const k of WORKSPACE_CONFIG_KEYS) delete next[k];
  for (const [k, v] of Object.entries(fields)) if (v !== undefined && v !== null && v !== '') next[k] = v;
  if (next.workspace_mode === 'local') {
    next.circle_id = null;
    delete next.vault_v2;
    delete next.root_circle_id;
  } else if (next.circle_id) {
    next.workspace_mode = 'circle';
    next.workspace_id = next.circle_id;
    if (!next.workspace_name && next.cloud_name) next.workspace_name = next.cloud_name;
  }
  const isLocal = next.workspace_mode === 'local' && isLocalWorkspaceId(next.workspace_id);
  const isCircle = typeof next.circle_id === 'string' && /^oct[1-9A-HJ-NP-Za-km-z]{44}$/.test(next.circle_id);
  const clearMig = Object.hasOwn(fields, 'migrated_circle_id') && !fields.migrated_circle_id ? { migrated_circle_id: '' } : {};
  const matchIds = Array.isArray(opts.matchIds) ? opts.matchIds : [];
  if (isLocal || isCircle)
    upsertWorkspace({ ...next, ...clearMig, workspace_id: isLocal ? next.workspace_id : next.circle_id }, { matchIds });
  return withStateLockSync(() => {
    const fresh = { ...readConfigRaw().data };
    for (const k of WORKSPACE_CONFIG_KEYS) delete fresh[k];
    for (const k of WORKSPACE_CONFIG_KEYS) if (Object.hasOwn(next, k)) fresh[k] = next[k];
    writeConfigRaw(fresh);
    return fresh;
  });
}
export function clearWorkspaceConfig() {
  return withStateLockSync(() => {
    const next = { ...readConfigRaw().data };
    for (const k of WORKSPACE_CONFIG_KEYS) delete next[k];
    writeConfigRaw(next);
    return next;
  });
}
export function updateWorkspaceVault(circleId, vaultV2, shardChain = null) {
  if (!circleId || !vaultV2) return false;
  const regUpdated = updateRegistryVault(circleId, vaultV2, shardChain);
  const chain = Array.isArray(shardChain) ? shardChain : [];
  const cfgUpdated = withStateLockSync(() => {
    const cfg = readConfigRaw().data;
    const linked =
      cfg?.circle_id === circleId || (chain.length > 0 && chain.includes(cfg?.circle_id) && chain.at(-1) === circleId);
    if (!cfg || !linked) return false;
    writeConfigRaw({ ...cfg, workspace_mode: 'circle', workspace_id: circleId, circle_id: circleId, vault_v2: vaultV2 });
    return true;
  });
  return Boolean(regUpdated || cfgUpdated);
}
export function loadActiveAgent(id) {
  if (!id) return '';
  const entry = findWorkspace(id);
  if (entry) return entry.active_agent || '';
  const v = readJson(getConfigPath(), {})?.active_agents?.[id];
  return typeof v === 'string' ? v : '';
}
export function saveAgentPreference(field, key, value) {
  return withStateLockSync(() => {
    const cfg = { ...readConfigRaw().data },
      current = cfg[field];
    const data = current && typeof current === 'object' && !Array.isArray(current) ? { ...current } : {};
    if (value) data[key] = String(value);
    else delete data[key];
    if (Object.keys(data).length) cfg[field] = data;
    else delete cfg[field];
    writeConfigRaw(cfg);
    return data;
  });
}
export function saveActiveAgent(workspaceId, agentId) {
  if (!workspaceId) return;
  if (setWorkspaceActiveAgent(workspaceId, agentId)) return;
  return saveAgentPreference('active_agents', workspaceId, agentId);
}
function resetPath(circleId) {
  if (!circleId) throw new ValidationError('select a circle to reset chat');
  return statePath('chat-reset-' + crypto.createHash('sha256').update(circleId).digest('hex') + '.json');
}
export const pendingChatReset = id => (id ? readJson(resetPath(id))?.tx_hash || '' : '');
const unavailable = err => {
  if (!isTransientNetworkError(err)) throw err;
  return null;
};
export async function syncChatReset(client, { agent = 'owner', pending = '' } = {}) {
  if (client?.workspaceMode === 'local') return client.clearChatContext({ agent });
  const file = resetPath(client.circleId);
  const clear = () => removeIfExists(file);
  const remember = ({ tx_hash }) => writeAtomic(file, JSON.stringify({ tx_hash }));
  const tx_hash = pendingChatReset(client.circleId) || pending;
  if (tx_hash) {
    const query = method => client.rpc.call(method, [tx_hash], 2).catch(unavailable);
    const recReply = await query('contract_receipt');
    const ok = recReply?.result?.success;
    const txReply = typeof ok !== 'boolean' ? await query('octra_transaction') : null;
    const recMissing = Boolean(recReply) && !recReply.result && (!recReply.error || isTxNotFoundReply(recReply));
    const notFound = typeof ok !== 'boolean' && isTxNotFoundReply(txReply) && recMissing;
    const rejected = typeof ok !== 'boolean' && ['rejected', 'failed', 'dropped'].includes(txReply?.result?.status);
    if (notFound) clear();
    else {
      const state = ok === true ? 'confirmed' : ok === false || rejected ? 'failed' : 'unknown';
      if (state !== 'unknown') clear();
      return { ok: ok === true, state, tx_hash, checked: true };
    }
  }
  const result = await client.clearChatContext({ agent, onSubmitted: remember });
  if (result?.ok || result?.state === 'failed') clear();
  else if (result?.tx_hash) remember(result);
  return result;
}
function circleStatePaths(prefix, workspaceId) {
  const id = String(workspaceId || '')
    .replace(/:/g, '-')
    .replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return ['', ''];
  const tag = id.length > 64 ? `${id.slice(0, 18)}-${crypto.createHash('sha256').update(id).digest('hex').slice(0, 16)}` : id;
  const [cur, leg] = [statePath(`${prefix}-${tag}.json`), statePath(`${prefix}-${id.slice(0, 18)}.json`)];
  return [cur, leg !== cur ? leg : ''];
}
const readCircleState = (prefix, circleId, fallback) => {
  const [cur, leg] = circleStatePaths(prefix, circleId);
  return readJson(cur && !fs.existsSync(cur) && leg && fs.existsSync(leg) ? leg : cur, fallback);
};
export const loadChatHistory = circleId => {
  const parsed = readCircleState('chat', circleId, []);
  return Array.isArray(parsed) ? parsed.filter(x => typeof x?.kind === 'string' && typeof x.text === 'string').slice(-500) : [];
};
export function saveChatHistory(circleId, entries) {
  const [file, leg] = circleStatePaths('chat', circleId);
  if (!file) return;
  const entry = e => {
    const fileMeta = e.fileDerived ? { fileDerived: true, folder: String(e.folder || '') } : {};
    return { kind: String(e.kind || ''), text: String(e.text || ''), ...fileMeta, ts: e.ts || new Date().toISOString() };
  };
  writeAtomic(file, JSON.stringify((Array.isArray(entries) ? entries.slice(-500) : []).map(entry), null, 2) + '\n');
  if (leg) removeIfExists(leg);
}
export const clearChatHistory = id =>
  circleStatePaths('chat', id)
    .filter(Boolean)
    .map(p => removeIfExists(p))
    .some(Boolean);
export const isEphemeralChat = () => Boolean(loadSettings().ephemeral_chat);
export const setEphemeralChat = enabled => setSetting('ephemeral_chat', Boolean(enabled));
export const loadHandoffReviews = id =>
  (d => (d && typeof d === 'object' && !Array.isArray(d) ? d : {}))(readCircleState('reviews', id, {}));
export function saveHandoffReview(circleId, hid, review) {
  const [file, leg] = circleStatePaths('reviews', circleId);
  if (!file || !hid) return {};
  ensureStateDir();
  const map = loadHandoffReviews(circleId);
  if (review) {
    const [status, note] = [String(review.status || 'reviewed'), String(review.note || '')];
    map[String(hid)] = { status, note, reviewed_at: review.reviewed_at || new Date().toISOString() };
  } else delete map[String(hid)];
  writeAtomic(file, JSON.stringify(map, null, 2) + '\n');
  if (leg) removeIfExists(leg);
  return map;
}
export const activeSocketPath = () => process.env.OCTRA_SOCK || process.env.OCTRA_CLOUD_SOCK || getDefaultSock();
export function ownerSessionToken(client, session) {
  const local =
    session?.workspace_mode === 'local' ||
    isLocalWorkspaceId(session?.workspace_id) ||
    client?.workspaceMode === 'local' ||
    isLocalWorkspaceId(client?.workspaceId);
  if (local) {
    const wid = client?.workspaceId;
    const strs = [session?.session_id, wid, client?.signer?.address, client?.signer?.privB64];
    const same =
      session?.workspace_mode === 'local' &&
      session?.workspace_id === wid &&
      session?.address === client?.signer?.address &&
      (session?.rpc_url || '') === (client?.rpcUrl || '');
    if (!strs.every(v => typeof v === 'string' && v.length > 0) || !same)
      throw new AuthError('unlock the same workspace as its owner');
    const seed = Buffer.from(client.signer.privB64, 'base64');
    try {
      if (seed.length !== 32) throw new AuthError('invalid owner credentials');
      const parts = ['octra:local-owner:v2', session.session_id, 'local', wid, session.address, session.rpc_url || ''];
      return crypto.createHmac('sha256', seed).update(JSON.stringify(parts)).digest('hex');
    } finally {
      seed.fill(0);
    }
  }
  const strs = [session?.session_id, client?.circleId, client?.rpcUrl, client?.signer?.address, client?.signer?.privB64];
  const same = session?.circle_id === client?.circleId && session?.rpc_url === client?.rpcUrl;
  if (!strs.every(v => typeof v === 'string' && v.length > 0) || !same || session?.address !== client?.signer?.address)
    throw new AuthError('unlock the same workspace as its owner');
  const seed = Buffer.from(client.signer.privB64, 'base64');
  try {
    if (seed.length !== 32) throw new AuthError('invalid owner credentials');
    const parts = ['octra:local-owner:v1', session.session_id, session.circle_id, session.address, session.rpc_url];
    return crypto.createHmac('sha256', seed).update(JSON.stringify(parts)).digest('hex');
  } finally {
    seed.fill(0);
  }
}
const id = () => crypto.randomBytes(6).toString('hex');
function localPath(scope, dir, suffix, kind = '') {
  const key = typeof scope === 'string' ? scope : sync.chatSyncScopeId(scope);
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(key)) throw new ValidationError(`invalid chat sync scope: ${key}`);
  return path.join(dir || defaultStateDir(), `chat-sync-${kind}${key}.${suffix}`);
}
export const chatSyncPolicyPath = (scope, dir) => localPath(scope, dir, 'json', 'policy-');
export const chatSyncStorePath = (scope, dir) => localPath(scope, dir, 'enc');
export const chatSyncLockPath = (scope, dir) => localPath(scope, dir, 'lock');
function normalized(scope, p) {
  const amount = n => Math.max(0, Math.floor(Number(n) || 0));
  const network = `${p.network || scope?.network || ''}`.trim().toLowerCase();
  const circle_id = String(p.circle_id || scope?.circleId || '').trim();
  const mode = sync.CHAT_SYNC_MODES.includes(p.mode) ? p.mode : 'device';
  const config = { schema: sync.CHAT_SYNC_POLICY_SCHEMA, network, circle_id, mode, consented_at: p.consented_at || null };
  const [max_budget_ou, spent_ou] = [amount(p.max_budget_ou ?? sync.DEFAULT_CHAT_SYNC_CAP_OU), amount(p.spent_ou)];
  const usage = { max_budget_ou, spent_ou, paused: Boolean(p.paused), pause_reason: String(p.pause_reason || '') };
  const device_id = typeof p.device_id === 'string' && p.device_id.startsWith('dev_') ? p.device_id : 'dev_' + id();
  return { ...config, ...usage, cli_cleared_at: p.cli_cleared_at || null, device_id };
}
export const loadChatSyncPolicy = (scope, dir) => normalized(scope, readJson(chatSyncPolicyPath(scope, dir)) || {});
export function saveChatSyncPolicy(scope, policy, dir) {
  const clean = normalized(scope, policy || {});
  return (writeAtomic(chatSyncPolicyPath(scope, dir), JSON.stringify(clean, null, 2) + '\n'), clean);
}
export const clearChatSyncLocalFiles = (scope, dir) => removeIfExists(chatSyncStorePath(scope, dir));
export function markCliLocalClear(scope, dir = '') {
  dir ||= defaultStateDir();
  const now = new Date().toISOString();
  const mark = (key, p) => (saveChatSyncPolicy(key, { ...p, cli_cleared_at: now }, dir), true);
  if (typeof scope === 'string' || (scope?.circleId && scope.owner)) {
    const p = readJson(chatSyncPolicyPath(scope, dir));
    if (p) return mark(scope, p);
  }
  if (!scope?.circleId || !fs.existsSync(dir)) return false;
  const net = `${scope.network || ''}`.trim().toLowerCase();
  let matched = false;
  for (const name of fs.readdirSync(dir)) {
    const key = /^chat-sync-policy-(.+)\.json$/.exec(name)?.[1];
    const p = key && readJson(path.join(dir, name));
    if (p?.circle_id === scope.circleId && (!net || !p.network || p.network === net)) matched = mark(key, p);
  }
  return matched;
}
function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    return (process.kill(pid, 0), true);
  } catch (err) {
    if (err.code === 'ESRCH' || err.code === 'EPERM') return err.code === 'EPERM';
    throw err;
  }
}
export function claimChatLock(lock, instance_id) {
  ensureDirSecure(path.dirname(lock));
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const owner = { pid: process.pid, instance_id, started_at: new Date().toISOString() };
      writeExclusive(lock, JSON.stringify(owner));
      return '';
    } catch (err) {
      if (err.cause?.code !== 'EEXIST') throw err;
    }
    const info = readJsonFileIfExists(lock);
    if (!info.ok && !(info.error instanceof ValidationError)) throw info.error;
    const other = info.data;
    if (other?.instance_id === instance_id) return '';
    if (pidAlive(other?.pid)) return `another octra process (pid ${other.pid}) owns chat sync in this directory`;
    const stat = fs.statSync(lock, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!other && Date.now() - stat.mtimeMs < 30000) return 'another terminal is opening chat sync';
    removeIfExists(lock);
  }
  return 'another octra process owns chat sync in this directory';
}
