import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { AgentCloudClient } from './client.mjs';

export const STATE_DIR = process.env.OCTRA_CLOUD_HOME || path.join(os.homedir(), '.octra-cloud');
export const CONFIG_PATH = path.join(STATE_DIR, 'config.json');
export const DEFAULT_SOCK = path.join(STATE_DIR, 'session.sock');
export const DEFAULT_PID = path.join(STATE_DIR, 'session.pid');

export function ensureStateDir() {
  fs.mkdirSync(STATE_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(STATE_DIR, 0o700); } catch {}
}

export function loadLocalConfig() {
  if (!fs.existsSync(CONFIG_PATH)) return {};
  try {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8'));
  } catch {
    return {};
  }
}

export function saveLocalConfig(cfg) {
  ensureStateDir();
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(CONFIG_PATH, 0o600); } catch {}
}

export function activeSocketPath() {
  return process.env.OCTRA_CLOUD_SOCK || DEFAULT_SOCK;
}

async function dispatchRpc(client, state, req) {
  const { op, params = {} } = req;
  if (op === 'ping') {
    let pendingCount = 0;
    for (const p of state.proposals.values()) {
      if (p.status === 'pending') pendingCount += 1;
    }
    return {
      ok: true,
      unlocked: true,
      circle_id: client.circleId,
      rpc_url: client.rpcUrl,
      address: client.signer.address,
      handle: client.handle,
      key_epoch: client.keyEpoch,
      pending_approvals: pendingCount,
      expires_at: state.expiresAt,
      ttl_remaining_sec: Math.max(0, Math.round((state.expiresAt - Date.now()) / 1000))
    };
  }
  if (op === 'lock') {
    setTimeout(() => state.shutdown(), 25);
    return { ok: true, locked: true };
  }
  if (op === 'status') return await client.getStatus();
  if (op === 'ctx_list') return await client.listContexts(params);
  if (op === 'ctx_get') return await client.getContext(params.slot);
  if (op === 'ctx_raw') return await client.getRawContext(params.slot);
  if (op === 'ctx_put') return await client.putContext(params);
  if (op === 'handoff_list') return await client.listHandoffs(params);
  if (op === 'handoff_get') return await client.getHandoff(params.hid, params.includeNotes !== false);
  if (op === 'handoff_create') return await client.createHandoff(params);
  if (op === 'handoff_claim') return await client.claimHandoff(params.hid, params);
  if (op === 'handoff_note') return await client.addHandoffNote(params.hid, params);
  if (op === 'handoff_status') return await client.updateHandoffStatus(params.hid, params.status, params);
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
  if (op === 'wallet_create') return await client.createWallet(params);
  if (op === 'wallet_import') return await client.importWallet(params);
  if (op === 'wallet_add_watch') return await client.addWatchWallet(params);
  if (op === 'chain_call') return await client.callChain(params);
  if (op === 'wallet_propose_tx') {
    const prep = await client.prepareWalletTx({
      name: params.name,
      to: params.to || '',
      amount: params.amount || '',
      data: params.data || '0x',
      txB64: params.tx_b64 || params.txB64 || '',
      maxFeeGwei: params.max_fee_gwei ?? null,
      maxPriorityGwei: params.max_priority_gwei ?? null,
      gasLimit: params.gas_limit ?? null
    });
    const id = state.nextProposalId++;
    const item = {
      id,
      kind: 'tx',
      status: 'pending',
      created_at: new Date().toISOString(),
      agent: String(params.agent || 'agent'),
      reason: String(params.reason || ''),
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
      amount: prep.prepared.amount,
      unit: prep.prepared.unit,
      estimated_fee: prep.prepared.estimated_fee,
      simulation_ok: prep.prepared.simulation_ok,
      simulation_output: prep.prepared.simulation_output,
      next_step: `Ask the owner to review and approve proposal #${id} in the octracloud TUI (Approvals tab) or via "octracloud wallet approve ${id}".`
    };
  }
  if (op === 'wallet_propose_sign') {
    const full = await client.getSecret(params.name, { callerRole: 'owner' });
    if (!full || full.kind !== 'wallet') throw new Error(`wallet "${params.name}" not found`);
    if (!String(full.value || '').trim()) {
      throw new Error(`wallet "${full.name}" is watch-only (no signing key stored)`);
    }
    const msg = String(params.message ?? '');
    if (!msg) throw new Error('message required for signature proposal');
    const id = state.nextProposalId++;
    const item = {
      id,
      kind: 'sign',
      status: 'pending',
      created_at: new Date().toISOString(),
      agent: String(params.agent || 'agent'),
      reason: String(params.reason || ''),
      wallet: full.name,
      chain: full.chain,
      address: full.address,
      message: msg,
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
      message_preview: msg.slice(0, 120),
      next_step: `Ask the owner to review and approve signature proposal #${id} in the octracloud TUI (Approvals tab) or via "octracloud wallet approve ${id}".`
    };
  }
  if (op === 'wallet_proposals') {
    const want = String(params.status || 'all').toLowerCase();
    const list = [];
    for (const p of state.proposals.values()) {
      if (want !== 'all' && p.status !== want) continue;
      list.push(p);
    }
    list.sort((a, b) => b.id - a.id);
    return { total: list.length, proposals: list };
  }
  if (op === 'wallet_approve') {
    const id = Number(params.id);
    const p = state.proposals.get(id);
    if (!p) throw new Error(`proposal #${id} not found`);
    if (p.status !== 'pending') throw new Error(`proposal #${id} is already ${p.status}`);
    try {
      const res = p.kind === 'tx'
        ? await client.executePreparedWalletTx(p.wallet, p.prepared)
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
    const id = Number(params.id);
    const p = state.proposals.get(id);
    if (!p) throw new Error(`proposal #${id} not found`);
    if (p.status !== 'pending') throw new Error(`proposal #${id} is already ${p.status}`);
    p.status = 'rejected';
    p.rejected_at = new Date().toISOString();
    p.reject_reason = String(params.reason || 'rejected by owner');
    return { ok: true, proposal: p };
  }
  if (op === 'balance') return await client.signer.balance();
  if (op === 'withdraw') return await client.withdrawOct(params.to, params.amount, Boolean(params.isRaw));
  throw new Error(`unknown session op: ${op}`);
}

export function startSessionServer(client, { sockPath = DEFAULT_SOCK, ttlSec = 1800, writePid = false } = {}) {
  ensureStateDir();
  try { fs.unlinkSync(sockPath); } catch {}
  const ttlMs = Math.max(60, Number(ttlSec || 1800)) * 1000;
  const state = {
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
        try { fs.unlinkSync(DEFAULT_PID); } catch {}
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
    socket.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        bumpTimer();
        (async () => {
          let id = 0;
          try {
            const req = JSON.parse(line);
            id = req.id || 0;
            const result = await dispatchRpc(client, state, req);
            socket.write(JSON.stringify({ id, ok: true, result }) + '\n');
          } catch (err) {
            socket.write(JSON.stringify({ id, ok: false, error: err.message || String(err) }) + '\n');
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
        fs.writeFileSync(DEFAULT_PID, String(process.pid) + '\n', { mode: 0o600 });
      }
      bumpTimer();
      resolve({
        sockPath,
        close: () => new Promise((res) => {
          if (state.timer) clearTimeout(state.timer);
          server.close(() => {
            try { fs.unlinkSync(sockPath); } catch {}
            if (writePid) {
              try { fs.unlinkSync(DEFAULT_PID); } catch {}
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
  const sockPath = path.join(STATE_DIR, `ephemeral-${process.pid}-${id}.sock`);
  return startSessionServer(client, { sockPath, ttlSec, writePid: false });
}

export function sessionCall(op, params = {}, sockPath = activeSocketPath(), timeoutMs = 180000) {
  return new Promise((resolve, reject) => {
    if (!fs.existsSync(sockPath)) {
      reject(new Error('cloud is locked (run "octra-cloud unlock")'));
      return;
    }
    const id = Math.floor(Math.random() * 1e9);
    const sock = net.createConnection(sockPath);
    let buf = '';
    let done = false;
    const timer = setTimeout(() => {
      if (!done) {
        done = true;
        sock.destroy();
        reject(new Error(`session request "${op}" timed out`));
      }
    }, timeoutMs);

    sock.on('connect', () => {
      sock.write(JSON.stringify({ id, op, params }) + '\n');
    });
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0 && !done) {
        done = true;
        clearTimeout(timer);
        sock.end();
        try {
          const resp = JSON.parse(buf.slice(0, nl));
          if (resp.ok) resolve(resp.result);
          else reject(new Error(resp.error || 'session error'));
        } catch (err) {
          reject(err);
        }
      }
    });
    sock.on('error', (err) => {
      if (!done) {
        done = true;
        clearTimeout(timer);
        reject(new Error(`cloud session unavailable (${err.code || err.message}), run "octra-cloud unlock"`));
      }
    });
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
    sockPath: payload.sockPath || DEFAULT_SOCK,
    ttlSec: payload.ttlSec || 1800,
    writePid: true
  });
  const cleanup = () => {
    srv.close().finally(() => process.exit(0));
  };
  process.on('SIGTERM', cleanup);
  process.on('SIGINT', cleanup);
}
