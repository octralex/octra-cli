import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AgentCloudClient, isChatSyncSlot, isLocalOnlyContext, isLocalOnlyHandoff } from './client.mjs';
import { workspaceOperation } from './workspace-ops.mjs';
import { queryDocsCache } from './docs-sync.mjs';
import { parseComputeModelConfig, validateComputeSpec } from './compute.mjs';
import { executeIntent, signatureReview } from './intents.mjs';

export function getStateDir() {
  return process.env.OCTRA_HOME || process.env.OCTRA_CLOUD_HOME || path.join(os.homedir(), '.octra');
}
export function getConfigPath() {
  return path.join(getStateDir(), 'config.json');
}
export function getDefaultSock() {
  return path.join(getStateDir(), 'session.sock');
}
export function getDefaultPid() {
  return path.join(getStateDir(), 'session.pid');
}
function legacyConfigPath() {
  return path.join(os.homedir(), '.octra-cloud', 'config.json');
}
function legacySockPath() {
  return path.join(os.homedir(), '.octra-cloud', 'session.sock');
}

export const STATE_DIR = getStateDir();
export const CONFIG_PATH = getConfigPath();
export const DEFAULT_SOCK = getDefaultSock();
export const DEFAULT_PID = getDefaultPid();

export function ensureStateDir() {
  const dir = getStateDir();
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(dir, 0o700); } catch {}
}

export function loadLocalConfig() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) {
    const hasCustomHome = Boolean(process.env.OCTRA_HOME || process.env.OCTRA_CLOUD_HOME);
    const legacyPath = legacyConfigPath();
    if (!hasCustomHome && fs.existsSync(legacyPath)) {
      try {
        const legacy = JSON.parse(fs.readFileSync(legacyPath, 'utf8'));
        if (legacy && typeof legacy === 'object' && Object.keys(legacy).length > 0) {
          saveLocalConfig(legacy);
          return legacy;
        }
      } catch {}
    }
    return {};
  }
  try {
    return JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  } catch {
    return {};
  }
}

export function legacySocketPath() {
  const legacyPath = legacySockPath();
  return (!process.env.OCTRA_SOCK && !process.env.OCTRA_CLOUD_SOCK && fs.existsSync(legacyPath)) ? legacyPath : null;
}

const WORKSPACE_CONFIG_KEYS = [
  'network', 'rpc_url', 'circle_id', 'privacy_class', 'vault_v2',
  'cloud_name', 'handle', 'owner', 'deployed_at', 'joined_at',
  'setup_complete', 'pending_setup_circle', 'pending_setup_network'
];

export function saveLocalConfig(cfg) {
  ensureStateDir();
  const cfgPath = getConfigPath();
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(cfgPath, 0o600); } catch {}
}

export function saveWorkspaceConfig(fields = {}) {
  const prev = loadLocalConfig();
  const next = { ...prev };
  for (const k of WORKSPACE_CONFIG_KEYS) delete next[k];
  for (const [k, v] of Object.entries(fields)) {
    if (v !== undefined && v !== null && v !== '') next[k] = v;
  }
  saveLocalConfig(next);
  return next;
}

export function updateWorkspaceVault(circleId, vaultV2) {
  if (!circleId || !vaultV2) return false;
  const cfg = loadLocalConfig();
  if (cfg.circle_id !== circleId) return false;
  saveLocalConfig({ ...cfg, vault_v2: vaultV2 });
  return true;
}

export function loadActiveAgent(circleId) {
  const cfgPath = getConfigPath();
  if (!circleId || !fs.existsSync(cfgPath)) return '';
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const val = cfg?.active_agents?.[circleId];
    return typeof val === 'string' ? val : '';
  } catch {
    return '';
  }
}

export function saveActiveAgent(circleId, agentId) {
  if (!circleId) return;
  try {
    const cfg = loadLocalConfig();
    const map = (cfg.active_agents && typeof cfg.active_agents === 'object' && !Array.isArray(cfg.active_agents))
      ? { ...cfg.active_agents }
      : {};
    if (agentId) map[circleId] = String(agentId);
    else delete map[circleId];
    const next = { ...cfg };
    if (Object.keys(map).length) next.active_agents = map;
    else delete next.active_agents;
    saveLocalConfig(next);
  } catch {}
}

function resetPath(circleId) {
  if (!circleId) throw new Error('select a circle to reset chat');
  const key = crypto.createHash('sha256').update(circleId).digest('hex');
  return path.join(getStateDir(), 'chat-reset-' + key + '.json');
}

export function pendingChatReset(circleId) {
  if (!circleId) return '';
  const file = resetPath(circleId);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')).tx_hash : '';
}

export async function syncChatReset(client, { agent = 'owner', pending = '' } = {}) {
  const file = resetPath(client.circleId);
  const clear = () => fs.rmSync(file, { force: true });
  const remember = ({ tx_hash }) => {
    ensureStateDir();
    const tmp = file + '.' + process.pid + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify({ tx_hash }), { mode: 0o600 });
    fs.renameSync(tmp, file);
  };
  const tx_hash = pendingChatReset(client.circleId) || pending;
  if (tx_hash) {
    const reply = await client.rpc.call('contract_receipt', [tx_hash], 2).catch(() => null);
    const receipt = reply?.result;
    if (typeof receipt?.success === 'boolean') {
      clear();
      return { ok: receipt.success, state: receipt.success ? 'confirmed' : 'failed', tx_hash, checked: true };
    }
    const tx = await client.rpc.call('octra_transaction', [tx_hash], 2).catch(() => null);
    if (['rejected', 'failed'].includes(tx?.result?.status)) {
      clear();
      return { ok: false, state: 'failed', tx_hash, checked: true };
    }
    return { ok: false, state: 'unknown', tx_hash, checked: true };
  }
  const result = await client.clearChatContext({ agent, onSubmitted: remember });
  if (result?.ok || result?.state === 'failed') clear();
  else if (result?.tx_hash) remember(result);
  return result;
}

function chatHistoryPath(circleId) {
  const id = String(circleId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return '';
  return path.join(getStateDir(), `chat-${id.slice(0, 18)}.json`);
}

export function loadChatHistory(circleId) {
  const file = chatHistoryPath(circleId);
  if (!file || !fs.existsSync(file)) return [];
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter((x) => x && typeof x.kind === 'string' && typeof x.text === 'string')
      .slice(-500);
  } catch {
    return [];
  }
}

export function saveChatHistory(circleId, entries) {
  const file = chatHistoryPath(circleId);
  if (!file) return;
  try {
    ensureStateDir();
    const trimmed = (Array.isArray(entries) ? entries : []).slice(-500).map((e) => ({
      kind: String(e.kind || ''),
      text: String(e.text || ''),
      ...(e.fileDerived ? { fileDerived: true, folder: String(e.folder || '') } : {}),
      ts: e.ts || new Date().toISOString()
    }));
    fs.writeFileSync(file, JSON.stringify(trimmed, null, 2) + '\n', { mode: 0o600 });
    try { fs.chmodSync(file, 0o600); } catch {}
  } catch {}
}

export function clearChatHistory(circleId) {
  const file = chatHistoryPath(circleId);
  if (!file) return;
  try { fs.unlinkSync(file); } catch {}
}

export function isEphemeralChat() {
  return Boolean(loadLocalConfig().ephemeral_chat);
}

export function setEphemeralChat(enabled) {
  const cfg = loadLocalConfig();
  saveLocalConfig({ ...cfg, ephemeral_chat: Boolean(enabled) });
}

function handoffReviewsPath(circleId) {
  const id = String(circleId || '').replace(/[^A-Za-z0-9_-]/g, '');
  if (!id) return '';
  return path.join(getStateDir(), `reviews-${id.slice(0, 18)}.json`);
}

export function loadHandoffReviews(circleId) {
  const file = handoffReviewsPath(circleId);
  if (!file || !fs.existsSync(file)) return {};
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function saveHandoffReview(circleId, hid, review) {
  const file = handoffReviewsPath(circleId);
  if (!file || !hid) return {};
  ensureStateDir();
  const map = loadHandoffReviews(circleId);
  if (review) {
    map[String(hid)] = {
      status: String(review.status || 'reviewed'),
      note: String(review.note || ''),
      reviewed_at: review.reviewed_at || new Date().toISOString()
    };
  } else {
    delete map[String(hid)];
  }
  fs.writeFileSync(file, JSON.stringify(map, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch {}
  return map;
}

export function activeSocketPath() {
  return process.env.OCTRA_SOCK || process.env.OCTRA_CLOUD_SOCK || getDefaultSock();
}

async function dispatchRpc(client, state, req, onProgress = null) {
  const { op, params = {} } = req;
  if (params.session_id && params.session_id !== state.id) {
    throw new Error('agent session changed. refresh and review the request again');
  }
  if (op === 'ping') {
    let pendingCount = 0;
    for (const p of state.proposals.values()) {
      if (p.status === 'pending') pendingCount += 1;
    }
    return {
      ok: true,
      unlocked: true,
      session_id: state.id,
      circle_id: client.circleId,
      rpc_url: client.rpcUrl,
      address: client.signer.address,
      handle: client.handle,
      key_epoch: client.keyEpoch,
      pending_approvals: pendingCount,
      owner_token_required: Boolean(state.ownerToken),
      expires_at: state.expiresAt,
      ttl_remaining_sec: Math.max(0, Math.round((state.expiresAt - Date.now()) / 1000))
    };
  }
  if (op === 'lock') {
    setTimeout(() => state.shutdown(), 25);
    return { ok: true, locked: true };
  }
  if (op === 'status') return await client.getStatus();
  if (op === 'circle_info') return await client.rpc.circleInfo(params.circleId, client.signer);
  if (op === 'circle_view') return await client.rpc.viewJson(params.circleId, params.method, params.params || [], client.signer);
  if (op === 'workspace_record') {
    if (params.callerScope || (state.ownerToken && params.owner_token !== state.ownerToken)) {
      throw new Error('open a personal octra session for workspace files');
    }
    if (params.options?.expandOnce) throw new Error('expansion requires a direct owner unlock');
    if (!params.options?.confirm) return workspaceOperation(client, params);
    if (state.savingRecord) throw new Error('a workspace save is still running. check its result before submitting another.');
    state.savingRecord = true;
    try { return await workspaceOperation(client, params, onProgress); }
    finally { state.savingRecord = false; }
  }
  const isCloudCaller = params.callerScope === 'cloud';
  if (op === 'ctx_list') {
    const res = await client.listContexts(params);
    const nonSync = (res.contexts || []).filter((c) => !isChatSyncSlot(c.slot));
    if (!isCloudCaller) return { ...res, contexts: nonSync };
    const filtered = nonSync.filter((c) => !isLocalOnlyContext(c));
    return { ...res, contexts: filtered };
  }
  if (op === 'ctx_get') {
    if (isChatSyncSlot(params.slot)) {
      throw new Error(`context "${params.slot}" is reserved for chat sync`);
    }
    const res = await client.getContext(params.slot);
    if (isChatSyncSlot(res?.slot)) {
      throw new Error(`context "${res.slot}" is reserved for chat sync`);
    }
    if (isCloudCaller && isLocalOnlyContext(res)) {
      throw new Error(`context "${res.slot}" is marked local-only (hidden from cloud agents)`);
    }
    return res;
  }
  if (op === 'ctx_raw') {
    if (isChatSyncSlot(params.slot)) {
      throw new Error(`context "${params.slot}" is reserved for chat sync`);
    }
    const existing = await client.getContext(params.slot).catch(() => null);
    if (isChatSyncSlot(existing?.slot)) {
      throw new Error(`context "${existing.slot}" is reserved for chat sync`);
    }
    if (isCloudCaller && isLocalOnlyContext(existing)) {
      throw new Error(`context "${existing.slot}" is marked local-only (hidden from cloud agents)`);
    }
    return await client.getRawContext(params.slot);
  }
  if (op === 'ctx_put') {
    if (isChatSyncSlot(params.slot)) {
      throw new Error(`slot "${params.slot}" is reserved for chat sync`);
    }
    const existing = await client.getContext(params.slot).catch(() => null);
    if (isChatSyncSlot(existing?.slot)) {
      throw new Error(`slot "${existing.slot}" is reserved for chat sync`);
    }
    if (isCloudCaller && isLocalOnlyContext(existing)) {
      throw new Error(`context "${existing.slot}" is marked local-only (cannot be modified by cloud agents)`);
    }
    return await client.putContext(params);
  }
  if (op === 'handoff_list') {
    const res = await client.listHandoffs(params);
    if (!isCloudCaller) return res;
    const filtered = (res.handoffs || []).filter((h) => !isLocalOnlyHandoff(h));
    return { ...res, handoffs: filtered };
  }
  if (op === 'handoff_get') {
    const res = await client.getHandoff(params.hid, params.includeNotes !== false);
    if (isCloudCaller && isLocalOnlyHandoff(res)) {
      throw new Error(`handoff #${res.hid} is marked local-only (hidden from cloud agents)`);
    }
    return res;
  }
  if (op === 'handoff_create') return await client.createHandoff(params);
  if (op === 'handoff_claim') {
    if (isCloudCaller) {
      const existing = await client.getHandoff(params.hid, false).catch(() => null);
      if (isLocalOnlyHandoff(existing)) throw new Error(`handoff #${params.hid} is marked local-only (hidden from cloud agents)`);
    }
    return await client.claimHandoff(params.hid, params);
  }
  if (op === 'handoff_note') {
    if (isCloudCaller) {
      const existing = await client.getHandoff(params.hid, false).catch(() => null);
      if (isLocalOnlyHandoff(existing)) throw new Error(`handoff #${params.hid} is marked local-only (hidden from cloud agents)`);
    }
    return await client.addHandoffNote(params.hid, params);
  }
  if (op === 'handoff_status') {
    if (isCloudCaller) {
      const existing = await client.getHandoff(params.hid, false).catch(() => null);
      if (isLocalOnlyHandoff(existing)) throw new Error(`handoff #${params.hid} is marked local-only (hidden from cloud agents)`);
    }
    return await client.updateHandoffStatus(params.hid, params.status, params);
  }
  if (op === 'member_list') return await client.listMembers(params.page || 1, params.limit || 50);
  if (op === 'member_add') return await client.addMember(params);
  if (op === 'profile_update') return await client.updateOwnProfile(params.profile || {});
  if (op === 'sync_keys') return await client.syncKeys();
  if (op === 'secret_list') return await client.listSecrets(params);
  if (op === 'secret_get') return await client.getSecret(params.name, { callerRole: params.callerRole || 'owner' });
  if (op === 'secret_put') return await client.putSecret(params);
  if (op === 'wallet_list') return await client.listWallets();
  if (op === 'wallet_balance') return await client.getWalletBalance(params.name);
  if (op === 'wallet_tokens') return await client.getWalletTokens(params.name, params.tokens || []);
  if (op === 'wallet_history') return await client.getWalletHistory(params.name || 'octra', { limit: params.limit || 10 });
  if (op === 'encrypted_balance') return await client.getEncryptedBalance();
  if (op === 'stealth_scan') return await client.scanStealthOutputs({ fromEpoch: params.from_epoch || 0, limit: params.limit || 100 });
  if (op === 'chat_clear') return syncChatReset(client, { agent: params.agent || 'owner' });
  if (op === 'wallet_create') return await client.createWallet(params);
  if (op === 'wallet_import') return await client.importWallet(params);
  if (op === 'wallet_add_watch') return await client.addWatchWallet(params);
  if (op === 'chain_call') return await client.callChain(params);
  const createTxProposal = async (p) => {
    const prep = await client.prepareWalletTx({
      name: p.name || 'octra',
      to: p.to || '',
      amount: p.amount || '',
      data: p.data || '0x',
      txB64: p.tx_b64 || p.txB64 || '',
      method: p.method || '',
      params: p.params || [],
      maxFeeGwei: p.max_fee_gwei ?? null,
      maxPriorityGwei: p.max_priority_gwei ?? null,
      gasLimit: p.gas_limit ?? null
    });
    const id = state.nextProposalId++;
    const item = {
      id,
      kind: 'tx',
      status: 'pending',
      created_at: new Date().toISOString(),
      agent: String(p.agent || 'agent'),
      reason: String(p.reason || ''),
      wallet: prep.wallet,
      chain: prep.chain,
      address: prep.address,
      prepared: prep.prepared,
      result: null,
      error: null
    };
    state.proposals.set(id, item);
    return {
      ok: true,
      proposal_id: id,
      status: 'pending_owner_approval',
      wallet: item.wallet,
      chain: item.chain,
      from: item.address,
      to: prep.prepared.to,
      op: prep.prepared.op || 'tx',
      method: prep.prepared.method || undefined,
      amount: prep.prepared.amount,
      unit: prep.prepared.unit,
      estimated_fee: prep.prepared.estimated_fee,
      simulation_ok: prep.prepared.simulation_ok,
      simulation_output: prep.prepared.simulation_output,
      next_step: `Ask the owner to review and approve proposal #${id} in the octra TUI (Approvals tab) or via "octra wallet approve ${id}".`
    };
  };

  const createSignProposal = async (p) => {
    const name = p.name || 'octra';
    const review = await signatureReview(client, name, p.message);
    const id = state.nextProposalId++;
    const item = {
      id,
      ...review,
      status: 'pending',
      created_at: new Date().toISOString(),
      agent: String(p.agent || 'agent'),
      reason: String(p.reason || ''),
      result: null,
      error: null
    };
    state.proposals.set(id, item);
    return {
      ok: true,
      proposal_id: id,
      status: 'pending_owner_approval',
      wallet: item.wallet,
      chain: item.chain,
      address: item.address,
      message_preview: item.message.slice(0, 120),
      next_step: `Ask the owner to review and approve signature proposal #${id} in the octra TUI (Approvals tab) or via "octra wallet approve ${id}".`
    };
  };

  const createComputeProposal = async (p) => {
    const spec = client.prepareResourceCompute
      ? client.prepareResourceCompute(p)
      : validateComputeSpec(p);
    const pm = client.primaryOctraWalletMeta
      ? client.primaryOctraWalletMeta()
      : { chain: 'octra-devnet', address: client.signer?.address || '' };
    const id = state.nextProposalId++;
    const item = {
      id,
      kind: 'compute',
      status: 'pending',
      created_at: new Date().toISOString(),
      agent: String(p.agent || 'agent'),
      reason: String(p.reason || ''),
      wallet: 'octra',
      chain: pm.chain,
      address: pm.address || client.signer?.address || '',
      prepared: spec,
      result: null,
      error: null
    };
    state.proposals.set(id, item);
    return {
      ok: true,
      proposal_id: id,
      status: 'pending_owner_approval',
      kind: 'compute',
      wallet: 'octra',
      chain: item.chain,
      from: item.address,
      circle_id: spec.circle_id,
      method_name: spec.method_name,
      unit_price: spec.unit_price,
      fee_cap: spec.fee_cap,
      max_quote: spec.max_quote,
      fuel_limit: spec.fuel_limit,
      next_step: `Ask the owner to review and approve compute quote #${id} in the octra TUI (Approvals tab) or via "octra wallet approve ${id}".`
    };
  };

  const listAllProposals = (statusFilter = 'all') => {
    const want = String(statusFilter || 'all').toLowerCase();
    const list = [];
    for (const p of state.proposals.values()) {
      if (want !== 'all' && p.status !== want) continue;
      list.push(p);
    }
    list.sort((a, b) => b.id - a.id);
    return { total: list.length, proposals: list };
  };

  if (op === 'wallet_propose_tx') return await createTxProposal(params);
  if (op === 'wallet_propose_sign') return await createSignProposal(params);
  if (op === 'compute_propose') return await createComputeProposal(params);
  if (op === 'compute_model_get') return { model: parseComputeModelConfig(loadLocalConfig().compute_model) };
  if (op === 'wallet_proposals') return listAllProposals(params.status || 'all');
  if (op === 'intent_run') {
    const intentClient = !isCloudCaller ? client : new Proxy(client, {
      get(target, prop) {
        if (prop === 'listContexts') {
          return async (p) => {
            const res = await target.listContexts(p);
            return { ...res, contexts: (res.contexts || []).filter((c) => !isLocalOnlyContext(c)) };
          };
        }
        if (prop === 'listHandoffs') {
          return async (p) => {
            const res = await target.listHandoffs(p);
            return { ...res, handoffs: (res.handoffs || []).filter((h) => !isLocalOnlyHandoff(h)) };
          };
        }
        if (prop === 'putContext') {
          return async (p) => {
            const existing = await target.getContext(p.slot).catch(() => null);
            if (isLocalOnlyContext(existing)) {
              throw new Error(`context "${existing.slot}" is marked local-only (cannot be modified by cloud agents)`);
            }
            return target.putContext(p);
          };
        }
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      }
    });
    return await executeIntent(intentClient, params.text || params.intent || '', {
      agent: params.agent || 'agent',
      proposeTx: createTxProposal,
      proposeSign: createSignProposal,
      listProposals: () => listAllProposals('all')
    });
  }
  if (op === 'wallet_approve') {
    if (state.ownerToken && params.owner_token !== state.ownerToken) {
      throw new Error('owner approval token required (approve or reject inside the active octra TUI)');
    }
    if (params.callerScope === 'cloud' || params.callerScope === 'local') {
      throw new Error('agents cannot approve wallet proposals');
    }
    const id = Number(params.id);
    const p = state.proposals.get(id);
    if (!p) throw new Error(`proposal #${id} not found`);
    if (p.status !== 'pending') throw new Error(`proposal #${id} is already ${p.status}`);
    p.status = 'processing';
    try {
      const res = p.kind === 'tx'
        ? await client.executePreparedWalletTx(p.wallet, p.prepared)
        : p.kind === 'compute'
          ? await client.executeResourceCompute(p.prepared)
          : await client.signWalletMessage(p.wallet, p.message);
      p.status = 'executed';
      p.executed_at = new Date().toISOString();
      p.result = res;
      return { ok: true, proposal: p };
    } catch (err) {
      p.status = 'failed';
      p.executed_at = new Date().toISOString();
      p.error = err.message || String(err);
      throw err;
    }
  }
  if (op === 'wallet_reject') {
    if (state.ownerToken && params.owner_token !== state.ownerToken) {
      throw new Error('owner approval token required (approve or reject inside the active octra TUI)');
    }
    if (params.callerScope === 'cloud' || params.callerScope === 'local') {
      throw new Error('agents cannot reject wallet proposals');
    }
    const id = Number(params.id);
    const p = state.proposals.get(id);
    if (!p) throw new Error(`proposal #${id} not found`);
    if (p.status !== 'pending') throw new Error(`proposal #${id} is already ${p.status}`);
    p.status = 'rejected';
    p.rejected_at = new Date().toISOString();
    p.reject_reason = String(params.reason || 'rejected by owner');
    return { ok: true, proposal: p };
  }
  if (op === 'docs_query') {
    return queryDocsCache({
      action: params.action || '',
      query: params.query || '',
      page: params.page || '',
      limit: params.limit,
      maxChars: params.max_chars,
      networkId: client?.network || 'mainnet'
    });
  }
  if (op === 'balance') return await client.signer.balance();
  if (op === 'withdraw') {
    if (state.ownerToken && params.owner_token !== state.ownerToken) {
      throw new Error('owner approval token required');
    }
    if (params.callerScope === 'cloud' || params.callerScope === 'local') {
      throw new Error('agents cannot withdraw funds directly');
    }
    return await client.withdrawOct(params.to, params.amount, Boolean(params.isRaw));
  }
  throw new Error(`unknown session op: ${op}`);
}

export function startSessionServer(client, { sockPath = getDefaultSock(), ttlSec = 1800, writePid = false, ownerToken = '' } = {}) {
  ensureStateDir();
  const pidFile = getDefaultPid();
  try { fs.unlinkSync(sockPath); } catch {}
  const ttlMs = Math.max(60, Number(ttlSec || 1800)) * 1000;
  const state = {
    id: crypto.randomUUID(),
    ownerToken: String(ownerToken || ''),
    expiresAt: Date.now() + ttlMs,
    nextProposalId: 1,
    proposals: new Map(),
    timer: null,
    server: null,
    shutdown() {
      state.proposals.clear();
      if (state.timer) clearTimeout(state.timer);
      if (state.server) {
        try { state.server.close(); } catch {}
      }
      try { fs.unlinkSync(sockPath); } catch {}
      if (writePid) {
        try { fs.unlinkSync(pidFile); } catch {}
      }
    }
  };

  const bumpTimer = () => {
    state.expiresAt = Date.now() + ttlMs;
    if (state.timer) clearTimeout(state.timer);
    state.timer = setTimeout(() => {
      state.shutdown();
      if (writePid) process.exit(0);
    }, ttlMs);
    if (state.timer.unref) state.timer.unref();
  };

  const server = net.createServer((socket) => {
    let buf = '';
    socket.on('error', () => socket.destroy());
    socket.setEncoding('utf8');
    const send = message => {
      if (socket.writable && !socket.destroyed) socket.write(JSON.stringify(message) + '\n');
    };
    socket.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        (async () => {
          let id = 0;
          try {
            const req = JSON.parse(line);
            id = req.id || 0;
            const passive = req.params?.passive && ['ping', 'wallet_proposals'].includes(req.op);
            if (!passive) bumpTimer();
            const report = req.progress === true && req.op === 'workspace_record'
              ? progress => send({ id, progress }) : null;
            const result = await dispatchRpc(client, state, req, report);
            send({ id, ok: true, result });
          } catch (err) {
            send({ id, ok: false, error: err.message || String(err) });
          }
        })();
      }
    });
  });

  state.server = server;

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(sockPath, () => {
      try { fs.chmodSync(sockPath, 0o600); } catch {}
      if (writePid) {
        fs.writeFileSync(pidFile, String(process.pid) + '\n', { mode: 0o600 });
      }
      bumpTimer();
      resolve({
        sockPath,
        close: () => new Promise((res) => {
          if (state.timer) clearTimeout(state.timer);
          server.close(() => {
            try { fs.unlinkSync(sockPath); } catch {}
            if (writePid) {
              try { fs.unlinkSync(pidFile); } catch {}
            }
            res();
          });
        })
      });
    });
  });
}

export async function createEphemeralSession(client, ttlSec = 3600) {
  ensureStateDir();
  const id = crypto.randomBytes(6).toString('hex');
  const sockPath = path.join(getStateDir(), `ephemeral-${process.pid}-${id}.sock`);
  const ownerToken = crypto.randomBytes(24).toString('hex');
  return startSessionServer(client, { sockPath, ttlSec, writePid: false, ownerToken });
}

export function sessionCall(op, params = {}, sockPath = activeSocketPath(), timeoutMs = 180000, onProgress = null) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(sockPath)) {
      reject(new Error('workspace is locked (run "octra unlock")'));
      return;
    }
    const id = Math.floor(Math.random() * 1e9);
    const sock = net.createConnection(sockPath);
    const saving = op === 'workspace_record' && Boolean(params.options?.confirm);
    const uncertain = saving ? ' A save may still finish. Check ' +
      (params.action === 'git-put' ? 'octra push without --save' : 'the Circle and receipts') + ' before retrying.' : '';
    let buf = '', done = false, confirmed = 0;
    const finish = (error, result) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (error) { sock.destroy(); reject(error); }
      else { sock.end(); resolve(result); }
    };
    const timer = setTimeout(() => finish(new Error('session request "' + op + '" timed out.' + uncertain)), timeoutMs);
    sock.on('connect', () => {
      if (!done) sock.write(JSON.stringify({ id, op, params, ...(saving ? { progress: true } : {}) }) + '\n');
    });
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while (!done && (nl = buf.indexOf('\n')) >= 0) {
        let response;
        try { response = JSON.parse(buf.slice(0, nl)); }
        catch { return finish(new Error('invalid session response.' + uncertain)); }
        buf = buf.slice(nl + 1);
        if (response?.id !== id) return finish(new Error('unexpected session response.' + uncertain));
        const p = response.progress;
        if (p && saving && p.confirmed === confirmed + 1 && p.confirmed <= 128 &&
            ['context', 'chunk', 'handoff'].includes(p.stage) && Number.isSafeInteger(p.part) &&
            Number.isSafeInteger(p.total) && p.part > 0 && p.part <= p.total && p.total <= 128) {
          confirmed++;
          timer.refresh();
          try { onProgress?.(p); } catch {}
          continue;
        }
        if (response.ok === true) finish(null, response.result);
        else finish(new Error(response.error || 'session error.' + uncertain));
      }
    });
    sock.on('error', err => finish(new Error('session unavailable (' + (err.code || err.message) + '). Run "octra unlock".' + uncertain)));
    sock.on('end', () => finish(new Error('session closed.' + uncertain)));
  });
}

export async function pingSession(sockPath = activeSocketPath()) {
  try {
    return await sessionCall('ping', {}, sockPath, 3000);
  } catch {
    return null;
  }
}

export async function runSessionDaemonFromStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  const client = AgentCloudClient.fromSessionState(payload.session);
  const srv = await startSessionServer(client, {
    sockPath: payload.sockPath || getDefaultSock(),
    ttlSec: payload.ttlSec || 1800,
    writePid: true,
    ownerToken: payload.ownerToken || ''
  });
  const cleanup = () => {
    srv.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}
