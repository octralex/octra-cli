import fs from 'node:fs';
import path from 'node:path';
import { CIRCLE_RE, ensure } from './crypto-kdf.js';
import { matchesWorkspace } from './daemon-local.js';
import { AuthError, errorMessage, isTransientNetworkError, ProtocolError, RpcError, ValidationError } from './errors.js';
import { defaultStateDir, ensureDirSecure, fsyncDir, removeIfExists, writeDurable } from './fs-safe.js';
import { estimateCopyFeesRaw, preflightGraduation } from './local-graduate-copy.js';
import { isLocalWorkspaceId } from './local-store-format.js';
import { localStorePaths, localWorkspacesDir, withFileLock } from './local-store-io.js';
import { formatOctRaw } from './networks.js';
import { isTxNotFoundReply } from './rpc.js';
import { ownerSessionToken, pingSession, sessionCall, waitSessionStopped } from './session.js';
import { readStrictJsonFile, withStateLockSync } from './settings.js';
import { defaultSetupSteps, estimateSetupFees, remainingSetupFees, requiredSetupSteps } from './setup-state.js';
import { markWorkspaceMigrated, releaseRegistrySlot } from './workspace-registry.js';
export const GRAD_SCHEMA = 'octra-local-graduation/1';
const FORBIDDEN_GRAD = /^(?:password|private_?key|privb64|seed|mnemonic|enc_?key|slot_?key|vault_v2|pw_wrap)$/i;
const WS_CFG_KEYS =
  'workspace_mode workspace_id workspace_name network rpc_url circle_id root_circle_id privacy_class vault_v2 cloud_name handle owner signer_address deployed_at joined_at setup_complete pending_setup_circle pending_setup_network'.split(
    ' '
  );
export const readConfigAt = stateDir => readStrictJsonFile(path.join(stateDir, 'config.json'), 'config.json').data || {};
export const writeConfigAt = (stateDir, cfg) =>
  withStateLockSync(
    () => (
      ensureDirSecure(stateDir, 0o700),
      writeDurable(path.join(stateDir, 'config.json'), JSON.stringify(cfg, null, 2) + '\n', 0o600)
    ),
    { stateDir }
  );
export const commitGraduatedConfigAt = (stateDir, entry, cloudName) =>
  withStateLockSync(
    () => {
      ensureDirSecure(stateDir, 0o700);
      const next = { ...readConfigAt(stateDir) };
      for (const k of WS_CFG_KEYS) delete next[k];
      Object.assign(next, entry, { cloud_name: cloudName, setup_complete: true });
      writeDurable(path.join(stateDir, 'config.json'), JSON.stringify(next, null, 2) + '\n', 0o600);
    },
    { stateDir }
  );
export function normalizeContextBlobs(raw) {
  if (Array.isArray(raw))
    return raw
      .filter(e => e && typeof e.slot === 'string' && typeof e.sha256 === 'string' && Array.isArray(e.blob_ids))
      .map(e => ({ slot: e.slot, sha256: e.sha256, blob_ids: [...e.blob_ids] }));
  if (!raw || typeof raw !== 'object') return [];
  return Object.entries(raw)
    .filter(([, v]) => v && typeof v.sha256 === 'string' && Array.isArray(v.blob_ids))
    .map(([slot, v]) => ({ slot, sha256: v.sha256, blob_ids: [...v.blob_ids] }));
}
export function assertNoGradSecrets(obj, parentKey = '') {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) {
    for (const item of obj) assertNoGradSecrets(item);
    return;
  }
  const skipUserKeys = parentKey === 'context_blobs';
  for (const [k, v] of Object.entries(obj)) {
    if (!skipUserKeys) ensure(!FORBIDDEN_GRAD.test(k), `forbidden secret field "${k}" in graduation journal`, ProtocolError);
    if (v && typeof v === 'object') assertNoGradSecrets(v, k);
  }
}
export function createConfirmJournal(wid, stateDir, opts) {
  const { network, rpcUrl, privacyClass, includeOwnerWrap, localVault, writeSeq, startedAtMs, runId } = opts;
  return saveGraduationJournal(wid, stateDir, {
    run_id: runId,
    network,
    rpc_url: rpcUrl,
    privacy_class: privacyClass,
    include_owner_wrap: includeOwnerWrap,
    local_vault: localVault,
    source_write_seq: writeSeq,
    started_at_ms: startedAtMs,
    circle_id: '',
    stage: 'confirm',
    broadcast_count: 0,
    inflight: null,
    cutover_committed: false,
    context_blobs: [],
    steps: defaultSetupSteps()
  });
}
const UNCERTAIN_DEPLOY_CODES = new Set([102, 106, -32000]);
function isUncertainDeployError(err) {
  if (!err || err.state !== 'failed') return true;
  const code = Number(err.rpc_code ?? err.code ?? err.error?.code);
  if (UNCERTAIN_DEPLOY_CODES.has(code)) return true;
  const fmt = v => (typeof v === 'string' ? v : v && typeof v === 'object' ? JSON.stringify(v) : '');
  const dataText = `${fmt(err.rpc_data)} ${fmt(err.error?.data)}`;
  return /duplicate|already|nonce/i.test(`${errorMessage(err)} ${dataText}`);
}
export function rollbackFailedDeploy(wid, stateDir, grad, { hadConfirmed, prevBroadcastCount, depErr }) {
  if (hadConfirmed || prevBroadcastCount !== 0 || isUncertainDeployError(depErr) || grad.steps?.deploy?.status === 'confirmed')
    return grad;
  const steps = { ...grad.steps, deploy: { status: 'pending' } };
  return saveGraduationJournal(wid, stateDir, { ...grad, broadcast_count: 0, circle_id: '', inflight: null, steps });
}
export function hasAnyBroadcastTx(grad) {
  if (!grad || typeof grad !== 'object') return false;
  if (Number(grad.broadcast_count || 0) > 0 || grad.inflight?.tx_hash || grad.circle_id) return true;
  return Object.values(grad.steps || {}).some(
    s => Boolean(s?.tx_hash) || (s?.status && !['pending', 'starting'].includes(s.status))
  );
}
export function loadGraduationJournal(workspaceId, stateDir = defaultStateDir()) {
  const res = readStrictJsonFile(localStorePaths(workspaceId, stateDir).gradPath, 'graduation.json');
  if (!res.exists) return null;
  ensure(res.data.schema === GRAD_SCHEMA, `unsupported graduation journal schema: ${res.data.schema}`, ProtocolError);
  ensure(res.data.workspace_id === workspaceId, 'graduation journal workspace_id mismatch', ProtocolError);
  assertNoGradSecrets(res.data);
  const context_blobs = normalizeContextBlobs(res.data.context_blobs);
  return { ...res.data, context_blobs, steps: { ...defaultSetupSteps(), ...res.data.steps } };
}
export function saveGraduationJournal(workspaceId, stateDir, grad) {
  const next = {
    ...grad,
    context_blobs: normalizeContextBlobs(grad.context_blobs),
    schema: GRAD_SCHEMA,
    workspace_id: workspaceId,
    updated_at: new Date().toISOString()
  };
  assertNoGradSecrets(next);
  writeDurable(localStorePaths(workspaceId, stateDir).gradPath, JSON.stringify(next, null, 2) + '\n', 0o600);
  return next;
}
export async function checkInflightTx(rpc, inflight) {
  if (!inflight?.tx_hash) return { status: 'clear', receipt: null };
  try {
    const [txR, recR] = await Promise.all([
      rpc.call('octra_transaction', [inflight.tx_hash], 2),
      rpc.call('contract_receipt', [inflight.tx_hash], 2)
    ]);
    if (typeof recR?.result?.success === 'boolean') return { status: 'clear', receipt: recR.result };
    const recMissing = !recR?.result && (!recR?.error || isTxNotFoundReply(recR));
    if (isTxNotFoundReply(txR) && recMissing) return { status: 'clear', receipt: null };
    if (txR?.result?.status && !['pending', 'confirmed'].includes(txR.result.status)) return { status: 'clear', receipt: null };
    return { status: 'pending', receipt: null };
  } catch (err) {
    if (!isTransientNetworkError(err)) throw err;
    return { status: 'pending', receipt: null };
  }
}
export function recoverConfirmedBlob(blobs, inflight, rec) {
  const list = normalizeContextBlobs(blobs);
  const cb = inflight?.context_blob;
  if (!cb?.slot || !cb?.sha256 || !rec?.success) return list;
  const ev = Array.isArray(rec.events) ? rec.events.find(e => e?.event === 'BlobPut')?.values?.[0] : undefined;
  const id = Number(ev !== undefined ? ev : rec.return_value);
  if (!Number.isSafeInteger(id) || id <= 0) return list;
  const idx = list.findIndex(e => e.slot === cb.slot);
  const prev = idx >= 0 ? list[idx] : null;
  const ids = prev?.sha256 === cb.sha256 ? [...prev.blob_ids] : [];
  if (!ids.includes(id)) ids.push(id);
  const next = { slot: cb.slot, sha256: cb.sha256, blob_ids: ids };
  return idx >= 0 ? list.map((e, i) => (i === idx ? next : e)) : [...list, next];
}
export async function checkActiveDaemon(localClient) {
  let active = null;
  try {
    active = await pingSession();
  } catch (err) {
    if (err instanceof ProtocolError)
      throw new AuthError('a legacy workspace session is unlocked. run "octra lock" first', { cause: err });
    throw err;
  }
  if (!active) return null;
  const sameLocal = active.workspace_mode === 'local' && active.workspace_id === localClient.workspaceId;
  if (!sameLocal && !matchesWorkspace(active, localClient))
    throw new AuthError('another workspace session is unlocked. run "octra lock" first');
  return { active, sameLocal };
}
export async function lockMatchingLocalDaemon(localClient) {
  const found = await checkActiveDaemon(localClient);
  if (!found) return false;
  const { active, sameLocal } = found;
  const tokenClient = sameLocal ? { ...localClient, rpcUrl: active.rpc_url || '' } : localClient;
  const owner_token = process.env.OCTRA_OWNER_TOKEN || ownerSessionToken(tokenClient, active);
  await sessionCall('lock', { session_id: active.session_id, owner_token });
  if (!(await waitSessionStopped())) throw new AuthError('timed out waiting for local daemon to lock. run "octra lock" first');
  return true;
}
export async function computeGraduationFees({ rpc, wasmPath, addr, snap, curGrad, incWrap, locVault, isConfirm }) {
  const preflight = preflightGraduation(snap, {
    circleId: curGrad?.circle_id || '',
    includeOwnerWrap: incWrap,
    localVault: locVault
  });
  const estFees = await estimateSetupFees(rpc, wasmPath, { includeOwnerWrap: incWrap, localVault: locVault });
  const reqSteps = requiredSetupSteps({ includeOwnerWrap: incWrap, localVault: locVault });
  const setupDone =
    !isConfirm && reqSteps.every(s => curGrad.steps[s]?.status === 'confirmed') && CIRCLE_RE.test(curGrad.circle_id || '');
  const setupRem = remainingSetupFees(estFees, curGrad?.steps || {}, { includeOwnerWrap: incWrap, localVault: locVault });
  const copyRaw = await estimateCopyFeesRaw(rpc, estFees.call_raw, preflight.tx_plan);
  const balReply = await rpc.call('octra_balance', [addr], 2);
  if (balReply?.error && Number(balReply.error.code) !== 100) throw new RpcError(balReply.error.message || 'balance unavailable');
  const [balanceRaw, requiredRaw] = [
    BigInt(balReply?.error ? '0' : balReply?.result?.balance_raw || '0'),
    setupRem.raw + copyRaw
  ];
  const pA = { setup_raw: String(setupRem.raw), copy_raw: String(copyRaw), required_raw: String(requiredRaw) };
  const pricing = {
    ...pA,
    required_oct: formatOctRaw(requiredRaw),
    balance_raw: String(balanceRaw),
    balance_oct: formatOctRaw(balanceRaw)
  };
  if (!setupDone && balanceRaw < requiredRaw) {
    const need = `insufficient OCT for graduation: need ${pricing.required_oct} OCT (${setupRem.count} setup + ${preflight.copy_txs} copy txs), have ${pricing.balance_oct} OCT on ${addr}`;
    throw Object.assign(new ValidationError(need), { details: { preflight, pricing, address: addr } });
  }
  return { preflight, pricing, setupDone };
}
export async function abortGraduation({ workspaceId, stateDir = defaultStateDir() }) {
  ensure(isLocalWorkspaceId(workspaceId), 'valid local workspace ID required');
  const [paths, refused] = [
    localStorePaths(workspaceId, stateDir),
    'cannot abort graduation after transactions have been broadcast. resume instead'
  ];
  const check = () => {
    const g = loadGraduationJournal(workspaceId, stateDir);
    if (g) ensure(!hasAnyBroadcastTx(g), refused);
    return Boolean(g);
  };
  const hint = `octra workspace unlock-store ${workspaceId}`;
  const res = await withFileLock(
    paths.gradLockPath,
    () =>
      withFileLock(
        paths.lockPath,
        () =>
          check()
            ? (removeIfExists(paths.gradPath), { ok: true, aborted: true, workspace_id: workspaceId })
            : { ok: true, aborted: false, workspace_id: workspaceId },
        { recoveryHint: hint }
      ),
    { timeoutMs: 0, recoveryHint: hint }
  );
  releaseRegistrySlot(workspaceId, { stateDir });
  return res;
}
export async function finalizeGraduationArchive({ workspaceId, circleId, stateDir = defaultStateDir() }) {
  ensure(isLocalWorkspaceId(workspaceId) && CIRCLE_RE.test(circleId || ''), 'valid workspace and circle IDs required');
  markWorkspaceMigrated(workspaceId, circleId, { stateDir });
  releaseRegistrySlot(workspaceId, { stateDir });
  const paths = localStorePaths(workspaceId, stateDir);
  const dst = path.join(paths.dir, `store.migrated-${circleId}.enc.json`);
  const lockOpts = { recoveryHint: `octra workspace unlock-store ${workspaceId}` };
  await withFileLock(
    paths.lockPath,
    () => {
      if (fs.existsSync(paths.storePath) && !fs.existsSync(dst)) {
        fs.renameSync(paths.storePath, dst);
        if (process.platform !== 'win32') fs.chmodSync(dst, 0o600);
        fsyncDir(paths.dir);
      }
      removeIfExists(paths.bakPath);
      removeIfExists(paths.gradPath);
    },
    lockOpts
  );
  return { workspace_id: workspaceId, circle_id: circleId, migrated_store: dst };
}
export async function reconcilePendingGraduationCutover(stateDir = defaultStateDir()) {
  const root = localWorkspacesDir(stateDir);
  if (!fs.existsSync(root)) return [];
  const [cfg, out] = [readConfigAt(stateDir), []];
  for (const name of fs.readdirSync(root)) {
    const wid = /^[0-9a-f]{32}$/.test(name) ? 'local:' + name : '';
    if (!wid) continue;
    const paths = localStorePaths(wid, stateDir);
    if (!fs.existsSync(paths.gradPath)) continue;
    try {
      const done = await withFileLock(
        paths.gradLockPath,
        async () => {
          const grad = loadGraduationJournal(wid, stateDir);
          const ready = grad?.stage === 'cutover' && CIRCLE_RE.test(grad.circle_id || '');
          const committed =
            ready && (grad.cutover_committed === true || (cfg.workspace_mode === 'circle' && cfg.circle_id === grad.circle_id));
          return committed ? finalizeGraduationArchive({ workspaceId: wid, circleId: grad.circle_id, stateDir }) : null;
        },
        { timeoutMs: 0, recoveryHint: `octra workspace unlock-store ${wid}` }
      );
      if (done) out.push(done);
    } catch (err) {
      process.emitWarning(`graduation cutover skipped for ${wid}: ${errorMessage(err)}`);
    }
  }
  return out;
}
