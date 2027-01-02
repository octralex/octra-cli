import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { CIRCLE_RE, ensure } from './crypto-kdf.js';
import { ValidationError } from './errors.js';
import { defaultStateDir, ensureDirSecure, fsyncDir, readBufferNoFollow, removeIfExists, writeDurable } from './fs-safe.js';
import { isLocalWorkspaceId, parseLocalRecoveryRecord, parseOuterEnvelope, validateWorkspaceName } from './local-store-format.js';
import { localStorePaths, localWorkspaceDir, withFileLock } from './local-store-io.js';
import { NETWORKS, resolveNetwork } from './networks.js';
import { readStrictJsonFile, withStateLockSync } from './settings.js';
export const WORKSPACES_SCHEMA = 'octra-workspaces/1';
export const MAX_WORKSPACES = 64;
export const workspacesFilePath = (stateDir = defaultStateDir()) => path.join(stateDir, 'workspaces.json');
const configFilePath = (stateDir = defaultStateDir()) => path.join(stateDir, 'config.json');
const pendingFields = r => {
  if (r?.setup_complete !== false) return null;
  const c = r.pending_setup_circle && { pending_setup_circle: String(r.pending_setup_circle) };
  const n = r.pending_setup_network && { pending_setup_network: String(r.pending_setup_network) };
  return { setup_complete: false, ...c, ...n };
};
function normalizeEntry(raw) {
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid workspace entry');
  const mode = raw.workspace_mode === 'local' ? 'local' : 'circle';
  const id = String(raw.workspace_id || raw.circle_id || '').trim();
  if (mode === 'local') ensure(isLocalWorkspaceId(id), `invalid local workspace_id: ${id}`);
  else ensure(CIRCLE_RE.test(id), `invalid circle workspace_id: ${id}`);
  const net = resolveNetwork({ network: raw.network || (raw.rpc_url ? '' : 'mainnet'), rpcUrl: raw.rpc_url || '' });
  const rawName = String(raw.workspace_name || raw.cloud_name || raw.handle || id);
  const cleanName = [...rawName]
    .map(ch => (ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127 ? ' ' : ch))
    .join('')
    .trim();
  const [now, workspace_name] = [new Date().toISOString(), cleanName ? validateWorkspaceName(cleanName.slice(0, 64)) : id];
  const head = { workspace_id: id, workspace_mode: mode, workspace_name, handle: String(raw.handle || 'owner').trim() };
  const netF = { owner: String(raw.owner || '').trim(), network: net.id, rpc_url: raw.rpc_url || net.rpc_url };
  const agent = { active_agent: String(raw.active_agent || '').trim(), created_at: raw.created_at || now };
  const times = { ...agent, updated_at: raw.updated_at || now };
  if (mode === 'local') {
    const mig = raw.migrated_circle_id ? { migrated_circle_id: String(raw.migrated_circle_id) } : {};
    return { ...head, ...netF, ...times, circle_id: null, ...mig };
  }
  const circle_id = CIRCLE_RE.test(String(raw.circle_id || '')) ? String(raw.circle_id) : id;
  const root_circle_id = CIRCLE_RE.test(String(raw.root_circle_id || '')) ? String(raw.root_circle_id) : circle_id;
  const signer_address = String(raw.signer_address || raw.owner || '').trim();
  const circle = { workspace_id: circle_id, root_circle_id, circle_id, signer_address };
  const priv = { privacy_class: String(raw.privacy_class || '').trim(), ...(raw.vault_v2 && { vault_v2: String(raw.vault_v2) }) };
  return { ...head, ...netF, ...times, ...circle, ...priv, ...(pendingFields(raw) || {}) };
}
function migrateLegacyWorkspaces(stateDir) {
  const doc = { schema: WORKSPACES_SCHEMA, workspaces: [] };
  const cfg = readStrictJsonFile(configFilePath(stateDir), 'config.json');
  if (!cfg.exists || !cfg.data) return doc;
  const c = cfg.data;
  const [isLocal, isCircle] = [
    c.workspace_mode === 'local' && isLocalWorkspaceId(c.workspace_id),
    CIRCLE_RE.test(String(c.circle_id || ''))
  ];
  if (!isLocal && !isCircle) return doc;
  const wid = isLocal ? c.workspace_id : c.circle_id;
  const active_agent = typeof c.active_agents?.[wid] === 'string' ? c.active_agents[wid] : '';
  const name = c.workspace_name || c.cloud_name || c.handle || wid;
  const meta = { workspace_mode: isLocal ? 'local' : 'circle', workspace_id: wid, workspace_name: name, active_agent };
  doc.workspaces.push(normalizeEntry({ ...c, ...meta, created_at: c.deployed_at || c.joined_at || new Date().toISOString() }));
  return doc;
}
function normalizeReservations(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const r of raw) {
    const id = typeof r?.id === 'string' ? r.id.trim() : '';
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, created_at: r.created_at || new Date().toISOString() });
  }
  return out;
}
function parseRegistryDoc(raw) {
  ensure(raw && typeof raw === 'object' && !Array.isArray(raw), 'invalid workspaces.json');
  if (raw.schema !== undefined) ensure(raw.schema === WORKSPACES_SCHEMA, `unsupported workspaces schema: ${raw.schema}`);
  ensure(Array.isArray(raw.workspaces), 'workspaces.json must contain a workspaces array');
  const reservations = normalizeReservations(raw.reservations);
  return {
    schema: WORKSPACES_SCHEMA,
    workspaces: raw.workspaces.map(normalizeEntry),
    ...(reservations.length && { reservations })
  };
}
function readRegistryDoc(stateDir) {
  const existing = readStrictJsonFile(workspacesFilePath(stateDir), 'workspaces.json');
  return existing.exists ? parseRegistryDoc(existing.data) : migrateLegacyWorkspaces(stateDir);
}
function writeRegistry(stateDir, doc) {
  ensureDirSecure(stateDir, 0o700);
  writeDurable(workspacesFilePath(stateDir), JSON.stringify(doc, null, 2) + '\n', 0o600);
  return doc;
}
function mutateRegistry(stateDir, fn) {
  return withStateLockSync(
    () => {
      const doc = readRegistryDoc(stateDir);
      const out = fn(doc);
      if (out?.write) writeRegistry(stateDir, doc);
      return out?.result;
    },
    { stateDir }
  );
}
export function loadWorkspaces({ stateDir = defaultStateDir(), migrate = true } = {}) {
  const file = workspacesFilePath(stateDir);
  const existing = readStrictJsonFile(file, 'workspaces.json');
  if (existing.exists) return parseRegistryDoc(existing.data);
  const doc = migrateLegacyWorkspaces(stateDir);
  if (migrate && doc.workspaces.length) {
    withStateLockSync(
      () => {
        if (!readStrictJsonFile(file, 'workspaces.json').exists) writeRegistry(stateDir, doc);
      },
      { stateDir }
    );
  }
  return doc;
}
export const listWorkspaces = ({ stateDir = defaultStateDir() } = {}) => loadWorkspaces({ stateDir }).workspaces;
export function findWorkspace(query, { stateDir = defaultStateDir() } = {}) {
  const q = String(query || '').trim();
  if (!q) return null;
  const all = listWorkspaces({ stateDir });
  const exact = all.find(w => w.workspace_id === q || w.circle_id === q || w.root_circle_id === q);
  if (exact) return exact;
  const matches = all.filter(w => w.workspace_name.toLowerCase() === q.toLowerCase());
  if (matches.length > 1) {
    const active = matches.filter(m => !m.migrated_circle_id);
    if (active.length === 1) return active[0];
  }
  ensure(
    matches.length <= 1,
    `ambiguous workspace name "${q}". specify an ID: ${matches.map(m => `${m.workspace_id} (${m.workspace_mode})`).join(', ')}`
  );
  return matches[0] || null;
}
export function upsertWorkspace(rawEntry, { stateDir = defaultStateDir(), matchIds = [], consumeReservation = '' } = {}) {
  return mutateRegistry(stateDir, doc => {
    const entry = normalizeEntry(rawEntry);
    const ids = new Set([entry.workspace_id, entry.circle_id, entry.root_circle_id, ...matchIds].filter(Boolean));
    const resList = normalizeReservations(doc.reservations).filter(r => r.id !== consumeReservation);
    if (resList.length) doc.reservations = resList;
    else delete doc.reservations;
    const idx = doc.workspaces.findIndex(w => ids.has(w.workspace_id) || ids.has(w.circle_id) || ids.has(w.root_circle_id));
    if (idx >= 0) {
      const prev = doc.workspaces[idx];
      const keepRoot = prev.root_circle_id && entry.workspace_mode === 'circle' ? { root_circle_id: prev.root_circle_id } : {};
      const keepAgent = !entry.active_agent && prev.active_agent ? { active_agent: prev.active_agent } : {};
      const keepVault = !entry.vault_v2 && entry.workspace_mode === 'circle' && prev.vault_v2 ? { vault_v2: prev.vault_v2 } : {};
      const times = { created_at: prev.created_at, updated_at: new Date().toISOString() };
      const clearMig =
        Object.hasOwn(rawEntry, 'migrated_circle_id') && !rawEntry.migrated_circle_id ? { migrated_circle_id: '' } : {};
      const clearPend = rawEntry.setup_complete === true ? { setup_complete: true } : {};
      const rest = { ...clearMig, ...clearPend, ...times, ...keepRoot, ...keepAgent, ...keepVault };
      const merged = normalizeEntry({ ...prev, ...entry, ...rest });
      doc.workspaces[idx] = merged;
      return { write: true, result: merged };
    }
    if (doc.workspaces.length + resList.length >= MAX_WORKSPACES)
      throw new ValidationError(`workspace registry is full (${MAX_WORKSPACES} max). remove an unused workspace first`);
    doc.workspaces.push(entry);
    return { write: true, result: entry };
  });
}
export function assertRegistryCapacity({
  stateDir = defaultStateDir(),
  reservedForId = '',
  reservationId = '',
  migrate = true
} = {}) {
  const doc = loadWorkspaces({ stateDir, migrate });
  const all = doc.workspaces;
  const hasId = (list, id) => list.some(w => w.workspace_id === id || w.circle_id === id || w.root_circle_id === id);
  if (reservedForId && hasId(all, reservedForId)) return true;
  const activeRes = normalizeReservations(doc.reservations).filter(r => r.id !== reservationId);
  if (all.length + activeRes.length >= MAX_WORKSPACES)
    throw new ValidationError(`workspace registry is full (${MAX_WORKSPACES} max). remove an unused workspace first`);
  return true;
}
export function reserveRegistrySlot(reservationId, { stateDir = defaultStateDir(), reservedForId = '' } = {}) {
  const id = String(reservationId || '').trim();
  ensure(id, 'reservation ID required');
  return mutateRegistry(stateDir, doc => {
    if (
      reservedForId &&
      doc.workspaces.some(
        w => w.workspace_id === reservedForId || w.circle_id === reservedForId || w.root_circle_id === reservedForId
      )
    )
      return { write: false, result: { ok: true, reserved: true } };
    const list = normalizeReservations(doc.reservations);
    if (list.some(r => r.id === id)) return { write: false, result: { ok: true, reserved: true } };
    if (doc.workspaces.length + list.length >= MAX_WORKSPACES)
      throw new ValidationError(`workspace registry is full (${MAX_WORKSPACES} max). remove an unused workspace first`);
    doc.reservations = [...list, { id, created_at: new Date().toISOString() }];
    return { write: true, result: { ok: true, reserved: true } };
  });
}
export function releaseRegistrySlot(reservationId, { stateDir = defaultStateDir() } = {}) {
  const id = String(reservationId || '').trim();
  if (!id) return false;
  return mutateRegistry(stateDir, doc => {
    const before = normalizeReservations(doc.reservations);
    const next = before.filter(r => r.id !== id);
    if (next.length === before.length) return { write: false, result: false };
    if (next.length) doc.reservations = next;
    else delete doc.reservations;
    return { write: true, result: true };
  });
}
export function updateRegistryRollover(prevIds, nextId, privacyClass = 'public', { stateDir = defaultStateDir() } = {}) {
  const prevSet = new Set((Array.isArray(prevIds) ? prevIds : [prevIds]).filter(Boolean));
  return mutateRegistry(stateDir, doc => {
    const idx = doc.workspaces.findIndex(
      w => w.workspace_mode === 'circle' && [w.circle_id, w.workspace_id, w.root_circle_id].some(id => prevSet.has(id))
    );
    if (idx < 0) return { write: false, result: false };
    const prev = doc.workspaces[idx];
    const next = { workspace_id: nextId, circle_id: nextId, root_circle_id: prev.root_circle_id || prev.circle_id };
    const tail = { privacy_class: privacyClass || 'public', updated_at: new Date().toISOString() };
    doc.workspaces[idx] = normalizeEntry({ ...prev, ...next, ...tail });
    return { write: true, result: true };
  });
}
export function updateRegistryVault(circleId, vaultV2, shardChain = null, { stateDir = defaultStateDir() } = {}) {
  if (!circleId || !vaultV2) return false;
  const chain = Array.isArray(shardChain) ? shardChain : [];
  return mutateRegistry(stateDir, doc => {
    const match = w =>
      w.workspace_mode === 'circle' &&
      (w.circle_id === circleId || w.workspace_id === circleId || (chain.includes(w.circle_id) && chain.at(-1) === circleId));
    const idx = doc.workspaces.findIndex(match);
    if (idx < 0) return { write: false, result: false };
    const upd = { workspace_id: circleId, circle_id: circleId, vault_v2: vaultV2, updated_at: new Date().toISOString() };
    doc.workspaces[idx] = normalizeEntry({ ...doc.workspaces[idx], ...upd });
    return { write: true, result: true };
  });
}
export function setWorkspaceActiveAgent(workspaceId, agentId, { stateDir = defaultStateDir() } = {}) {
  if (!workspaceId) return false;
  const next = String(agentId || '').trim();
  return mutateRegistry(stateDir, doc => {
    const idx = doc.workspaces.findIndex(w => w.workspace_id === workspaceId || w.circle_id === workspaceId);
    if (idx < 0) return { write: false, result: false };
    if (doc.workspaces[idx].active_agent === next) return { write: false, result: true };
    Object.assign(doc.workspaces[idx], { active_agent: next, updated_at: new Date().toISOString() });
    return { write: true, result: true };
  });
}
export function markWorkspaceMigrated(workspaceId, circleId, { stateDir = defaultStateDir() } = {}) {
  if (!workspaceId || !CIRCLE_RE.test(circleId || '')) return false;
  return mutateRegistry(stateDir, doc => {
    const idx = doc.workspaces.findIndex(w => w.workspace_mode === 'local' && w.workspace_id === workspaceId);
    if (idx < 0) return { write: false, result: false };
    if (doc.workspaces[idx].migrated_circle_id === circleId) return { write: false, result: true };
    Object.assign(doc.workspaces[idx], { migrated_circle_id: circleId, updated_at: new Date().toISOString() });
    return { write: true, result: true };
  });
}
export function workspacePointerFromEntry(entry) {
  const net = resolveNetwork({ network: entry.network || 'mainnet', rpcUrl: entry.rpc_url || '' });
  const rpc_url = entry.rpc_url || net.rpc_url || NETWORKS.mainnet.rpc_url;
  const base = { workspace_name: entry.workspace_name, cloud_name: entry.workspace_name, network: net.id, rpc_url };
  const pending = (entry.workspace_mode !== 'local' && pendingFields(entry)) || { setup_complete: true };
  const user = { handle: entry.handle, owner: entry.owner, ...pending };
  if (entry.workspace_mode === 'local')
    return { workspace_mode: 'local', workspace_id: entry.workspace_id, circle_id: null, ...base, ...user };
  const signer = { signer_address: entry.signer_address || entry.owner, privacy_class: entry.privacy_class || '' };
  const ids = { workspace_mode: 'circle', workspace_id: entry.circle_id, circle_id: entry.circle_id };
  return { ...ids, ...base, ...user, ...signer, ...(entry.vault_v2 && { vault_v2: entry.vault_v2 }) };
}
export function deleteWorkspaceEntry(workspaceId, { stateDir = defaultStateDir() } = {}) {
  return mutateRegistry(stateDir, doc => {
    const before = doc.workspaces.length;
    doc.workspaces = doc.workspaces.filter(w => w.workspace_id !== workspaceId && w.circle_id !== workspaceId);
    return { write: doc.workspaces.length !== before, result: doc.workspaces.length !== before };
  });
}
const canonicalEnvHash = env => {
  const sorted = Object.fromEntries(
    Object.keys(env)
      .sort()
      .map(k => [k, env[k]])
  );
  return crypto.createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
};
export async function deleteLocalStoreSafely(opts) {
  const { workspaceId, stateDir = defaultStateDir(), recoveryPath = '', verifyFn = null } = opts;
  const { confirmed = false, allowPausedGraduation = false } = opts;
  ensure(isLocalWorkspaceId(workspaceId), 'valid local workspace ID required');
  const [abs, lockOpts] = [
    path.resolve(localWorkspaceDir(workspaceId, stateDir)),
    { recoveryHint: `octra workspace unlock-store ${workspaceId}` }
  ];
  const paths = localStorePaths(workspaceId, stateDir);
  if (!recoveryPath)
    ensure(confirmed, 'deleting a local store requires a verified --recovery file or explicit name confirmation');
  const allowPaused = Boolean(allowPausedGraduation && confirmed && !recoveryPath);
  let trashDir = '';
  await withFileLock(
    paths.gradLockPath,
    () =>
      withFileLock(
        paths.lockPath,
        async () => {
          ensure(
            allowPaused || !fs.existsSync(paths.gradPath),
            'cannot delete local workspace while graduation is in progress. finish or abort graduation first'
          );
          if (recoveryPath) {
            ensure(typeof verifyFn === 'function', 'recovery verifier required');
            const [absRec, realWs] = [path.resolve(recoveryPath), fs.existsSync(abs) ? fs.realpathSync(abs) : abs];
            const realRec = fs.existsSync(absRec) ? fs.realpathSync(absRec) : absRec;
            const inside = (a, b) => a === b || a.startsWith(b + path.sep);
            ensure(
              !inside(absRec, abs) && !inside(realRec, realWs),
              'recovery file must live outside the workspace directory being deleted'
            );
            const diskEnv = parseOuterEnvelope(readBufferNoFollow(paths.storePath).bytes);
            const recObj = parseLocalRecoveryRecord(readBufferNoFollow(absRec, { maxBytes: 68 * 1024 * 1024 }).bytes);
            ensure(recObj.workspace_id === workspaceId, 'recovery file belongs to a different workspace');
            const badSeq = `recovery file write_seq (${recObj.store.write_seq}) does not match current store (${diskEnv.write_seq})`;
            ensure(recObj.store.write_seq === diskEnv.write_seq, badSeq);
            ensure(
              canonicalEnvHash(recObj.store) === canonicalEnvHash(diskEnv),
              'recovery file encrypted store digest does not match current store'
            );
            await verifyFn(recObj);
          }
          trashDir = path.join(path.dirname(abs), `.deleting-${workspaceId.slice(6)}-${crypto.randomBytes(6).toString('hex')}`);
          fs.renameSync(abs, trashDir);
          fsyncDir(path.dirname(abs));
        },
        lockOpts
      ),
    { timeoutMs: 0, recoveryHint: lockOpts.recoveryHint }
  );
  if (trashDir) removeIfExists(trashDir, { recursive: true });
  releaseRegistrySlot(workspaceId, { stateDir });
  return { deleted: true, workspace_id: workspaceId };
}
