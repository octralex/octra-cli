#!/usr/bin/env node
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installFastOfflineScrypt } from './mock-scrypt.js';
installFastOfflineScrypt();
import { mockPinnedHttp } from './mock-http.js';
import { AgentCloudClient } from '../lib/client.js';
import { generateWallet } from '../lib/crypto-kdf.js';
import { AuthError, ProtocolError, RpcError, ValidationError } from '../lib/errors.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { abortGraduation, graduateLocalWorkspace, loadGraduationJournal } from '../lib/local-graduate.js';
import { reconcilePendingGraduationCutover } from '../lib/local-graduate.js';
import { computeWorkspaceLogicalDigest, preflightGraduation, snapshotLocalWorkspace } from '../lib/local-graduate-copy.js';
import { localStorePaths } from '../lib/local-store-io.js';
import { AGENTS_PLAYBOOK_SLOT } from '../lib/playbook.js';
import { octraTxHash } from '../lib/rpc-signer.js';
import { startSessionServer } from '../lib/session.js';
import {
  deleteLocalStoreSafely,
  findWorkspace,
  listWorkspaces,
  MAX_WORKSPACES,
  upsertWorkspace
} from '../lib/workspace-registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_BYTES = fs.readFileSync(path.join(ROOT, 'dist', 'agent-cloud.wasm'));
const WASM_MOD = new WebAssembly.Module(WASM_BYTES);

function tmpDir(t, prefix = 'octra-m4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function encodeReq(method, params = []) {
  const mBuf = Buffer.from(method, 'utf8');
  const parts = [Buffer.from('OCWR1'), Buffer.alloc(2), mBuf, Buffer.alloc(2)];
  parts[1].writeUInt16BE(mBuf.length, 0);
  parts[3].writeUInt16BE(params.length, 0);
  for (const p of params) {
    if (p === null || p === undefined) parts.push(Buffer.from([0, 0, 0, 0, 0]));
    else if (typeof p === 'boolean') parts.push(Buffer.from([p ? 2 : 1, 0, 0, 0, 0]));
    else if (typeof p === 'number' || typeof p === 'bigint') {
      const b = Buffer.from(String(p), 'utf8');
      const h = Buffer.alloc(5);
      h[0] = 3;
      h.writeUInt32BE(b.length, 1);
      parts.push(h, b);
    } else {
      const b = Buffer.from(String(p), 'utf8');
      const h = Buffer.alloc(5);
      h[0] = 4;
      h.writeUInt32BE(b.length, 1);
      parts.push(h, b);
    }
  }
  return Buffer.concat(parts);
}

function decodeRes(buf) {
  if (buf.length < 10 || buf.subarray(0, 5).toString() !== 'OCWS1') return null;
  const [tag, len] = [buf[5], buf.readUInt32BE(6)];
  const body = buf.subarray(10, 10 + len);
  if (tag === 0) return null;
  if (tag === 1) return false;
  if (tag === 2) return true;
  if (tag === 3) return Number(body.toString('utf8'));
  return body.toString('utf8');
}

class WasmCircleHost {
  constructor(privacyClass = 'public') {
    this.kv = new Map();
    this.epoch = 1000;
    this.privacyClass = privacyClass;
    this.events = [];
  }
  run(isView, caller, method, params = []) {
    const kvSnap = new Map(this.kv);
    const evSnap = this.events.length;
    let [resp, mem] = [Buffer.alloc(0), null];
    const self = this;
    const readBuf = (p, l) => Buffer.from(new Uint8Array(mem.buffer, p, l));
    const writeBuf = (p, buf) => new Uint8Array(mem.buffer, p, buf.length).set(buf);
    const inst = new WebAssembly.Instance(WASM_MOD, {
      octra: {
        host_response_reset: () => ((resp = Buffer.alloc(0)), 0),
        host_response_write: (p, l) => ((resp = Buffer.concat([resp, readBuf(p, l)])), 0),
        host_response_finish: () => 0,
        host_kv_get_len(kp, kl) {
          const v = self.kv.get(readBuf(kp, kl).toString('latin1'));
          return v ? v.length : -1;
        },
        host_kv_get(kp, kl, op, oc) {
          const v = self.kv.get(readBuf(kp, kl).toString('latin1'));
          if (!v || v.length > oc) return -1;
          writeBuf(op, v);
          return v.length;
        },
        host_kv_put(kp, kl, vp, vl) {
          if (isView) return -1;
          self.kv.set(readBuf(kp, kl).toString('latin1'), Buffer.from(readBuf(vp, vl)));
          return 0;
        },
        host_kv_del(kp, kl) {
          if (isView) return -1;
          self.kv.delete(readBuf(kp, kl).toString('latin1'));
          return 0;
        },
        host_epoch: () => BigInt(self.epoch),
        host_caller_len: () => Buffer.byteLength(caller, 'utf8'),
        host_caller_read(op, oc) {
          const b = Buffer.from(caller, 'utf8');
          if (b.length > oc) return -1;
          writeBuf(op, b);
          return b.length;
        },
        host_emit_event(np, nl, vp, vl) {
          self.events.push({ event: readBuf(np, nl).toString('utf8'), values: [readBuf(vp, vl).toString('utf8')] });
          return 0;
        },
        host_circle_invoke: () => -1
      }
    });
    mem = inst.exports.memory;
    const req = encodeReq(method, params);
    const ptr = inst.exports.octra_alloc(req.length);
    writeBuf(ptr, req);
    const code = isView ? inst.exports.octra_query(ptr, req.length) : inst.exports.octra_update(ptr, req.length);
    if (code !== 0) {
      this.kv = kvSnap;
      this.events.length = evSnap;
    }
    return { code, value: decodeRes(resp), events: this.events.slice(evSnap) };
  }
}

function createMockOctraChain(t, { balanceRaw = '50000000', network = 'devnet', hooks = {} } = {}) {
  const circles = new Map();
  const txs = new Map();
  const receipts = new Map();
  const nonces = new Map();
  const submittedLog = [];
  let balance = BigInt(balanceRaw);
  const rpcUrl = 'https://mock-grad.octra.invalid';
  const runtime =
    network === 'mainnet'
      ? { chain_id: 'octra-mainnet', tx_signing: { mode: 'opening', domain: 'octra-mainnet' } }
      : { chain_id: 'octra-devnet-9871-cluster' };

  mockPinnedHttp(t, async (_url, init) => {
    const body = JSON.parse(String(init.body || '{}'));
    const { id = 1, method, params = [] } = body;
    const ok = result => ({ status: 200, json: async () => ({ jsonrpc: '2.0', id, result }) });
    const err = (code, message) => ({ status: 200, json: async () => ({ jsonrpc: '2.0', id, error: { code, message } }) });
    if (hooks.onRpc) {
      const intercept = await hooks.onRpc({ method, params, submittedLog, circles, txs, receipts });
      if (intercept) return intercept;
    }
    if (method === 'octra_runtimeVersion') return ok(runtime);
    if (method === 'octra_balance') return ok({ balance_raw: String(balance), nonce: nonces.get(params[0]) || 0 });
    if (method === 'octra_feeEstimate') return ok({ recommended_ou: params[0] === 'deploy_circle' ? 500000 : 10000 });
    if (method === 'octra_circleInfo' || method === 'octra_circleInfoAuth') {
      const c = circles.get(params[0]);
      if (!c) return err(112, 'circle not found');
      return ok({
        circle_id: params[0],
        privacy_class: c.privacyClass,
        browser_mode: 'gateway_allowed',
        resource_mode: 'public_resources'
      });
    }
    if (method === 'circle_view' || method === 'octra_circleViewAuth') {
      const [cid, viewMethod, viewArgs = [], authCaller] = params;
      const c = circles.get(cid);
      if (!c) return err(112, 'circle not found');
      const caller = method === 'octra_circleViewAuth' ? authCaller || '' : '';
      const r = c.run(true, caller, viewMethod, viewArgs);
      if (r.code !== 0) return err(-32000, `WASM ${r.code}`);
      return ok({ result: r.value });
    }
    if (method === 'octra_transaction') {
      const tx = txs.get(params[0]);
      if (!tx) return err(104, 'transaction not found');
      return ok(tx);
    }
    if (method === 'contract_receipt') {
      const rec = receipts.get(params[0]);
      if (!rec) return err(104, 'receipt not found');
      return ok(rec);
    }
    if (method === 'octra_submit') {
      const signed = params[0];
      const hash = octraTxHash(signed);
      submittedLog.push({
        hash,
        op_type: signed.op_type,
        to: signed.to_,
        method: signed.encrypted_data || '',
        nonce: signed.nonce
      });
      if (hooks.onSubmit) {
        const res = await hooks.onSubmit({ signed, hash, circles, txs, receipts, nonces });
        if (res) return res;
      }
      const ou = BigInt(signed.ou || 10000);
      if (balance < ou) return err(-32000, 'insufficient funds');
      balance -= ou;
      nonces.set(signed.from, Math.max(nonces.get(signed.from) || 0, Number(signed.nonce)));
      if (signed.op_type === 'deploy_circle') {
        const spec = JSON.parse(signed.message || '{}');
        const host = new WasmCircleHost(spec.privacy_class || 'public');
        host.owner = signed.from;
        circles.set(signed.to_, host);
        txs.set(hash, { status: 'confirmed', epoch: host.epoch });
        return ok(hash);
      }
      if (signed.op_type === 'circle_call') {
        const host = circles.get(signed.to_);
        if (!host) return err(112, 'circle not found');
        const callArgs = JSON.parse(signed.message || '[]');
        const r = host.run(false, signed.from, signed.encrypted_data, callArgs);
        txs.set(hash, { status: r.code === 0 ? 'confirmed' : 'rejected', epoch: host.epoch });
        receipts.set(hash, {
          success: r.code === 0,
          return_value: r.value,
          events: r.events,
          epoch: host.epoch,
          error: r.code === 0 ? '' : `WASM ${r.code}`
        });
        return ok(hash);
      }
      txs.set(hash, { status: 'confirmed', epoch: 1000 });
      return ok(hash);
    }
    return err(-32601, `unknown method ${method}`);
  });
  return { rpcUrl, circles, txs, receipts, submittedLog, setBalance: v => (balance = BigInt(v)), getBalance: () => balance };
}

async function seedRichLocalWorkspace(home, pw) {
  const created = await LocalWorkspaceClient.create({ workspaceName: 'Grad Lab', handle: 'alex', password: pw, stateDir: home });
  const c = created.client;
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: c.workspaceId,
      workspace_name: 'Grad Lab',
      handle: 'alex',
      owner: c.signer.address,
      network: 'devnet'
    },
    { stateDir: home }
  );
  await c.putContext({
    slot: AGENTS_PLAYBOOK_SLOT,
    title: 'Playbook',
    body: `Workspace ID: ${c.workspaceId}\nRules here.`,
    tags: ['agents'],
    pin: true
  });
  await c.putContext({ slot: 'notes/local', title: 'Local Only', body: 'private draft', tags: ['local-only', 'draft'] });
  await c.putContext({ slot: 'notes/archived', title: 'Old Note', body: 'archived content', archive: true });
  await c.putContext({ slot: 'notes/chunked', title: 'Big Doc', body: 'A'.repeat(18000), tags: ['big'] });

  const h1 = await c.createHandoff({
    toAgent: 'codex',
    title: 'Open Task',
    summary: 'do it',
    body: 'details',
    ctxSlot: 'notes/local'
  });
  const h2 = await c.createHandoff({ toAgent: 'claude', title: 'Claimed Task', summary: 'active lease' });
  await c.claimHandoff(h2.hid, { lease: 3600, agent: 'claude', note: 'started work' });
  const h3 = await c.createHandoff({ toAgent: 'gemini', title: 'Done Task', summary: 'completed' });
  await c.addHandoffNote(h3.hid, { agent: 'gemini', body: 'first progress note', refs: ['ref-1'] });
  await c.addHandoffNote(h3.hid, { agent: 'gemini', body: 'second progress note' });
  await c.updateHandoffStatus(h3.hid, 'done', { agent: 'gemini', summary: 'shipped', body: 'all green', refs: ['commit-1'] });
  const h4 = await c.createHandoff({ toAgent: 'kimi', title: 'Cancelled Task', summary: 'dropped' });
  await c.updateHandoffStatus(h4.hid, 'cancelled', { agent: 'kimi', summary: 'superseded' });

  await c.putSecret({ name: 'api/owner', policy: 'owner-only', value: 'top-secret-123', description: 'owner key' });
  await c.putSecret({ name: 'api/agent', policy: 'agent-readable', value: 'agent-token-456', tags: ['ci'] });
  await c.putSecret({ name: 'api/archived-kept', policy: 'owner-only', value: 'still-needed-789', archive: true });
  await c.putSecret({ name: 'api/archived-empty', policy: 'owner-only', value: '', archive: true });
  await c.updateOwnProfile({ team: 'core-crypto', preferences: { editor: 'nvim', tz: 'UTC' } });
  await c.createWallet({ name: 'eth-hot', chain: 'ethereum' });
  return { client: c, h1, h2, h3, h4 };
}

test('M4: preflight rejects oversized records, full 64-entry registry, and insufficient OCT with zero txs sent', async t => {
  const home = tmpDir(t);
  const pw = 'm4-preflight-pass-123';
  const { client } = await seedRichLocalWorkspace(home, pw);
  const snap = await snapshotLocalWorkspace(client);
  const pf = preflightGraduation(snap, { includeOwnerWrap: false, localVault: false });
  assert.equal(pf.ok, true);
  assert.equal(pf.setup_txs, 3);
  assert.equal(pf.counts.contexts, 4);
  assert.equal(pf.counts.handoffs, 4);
  assert.equal(pf.counts.secrets, 4);
  assert.ok(pf.breakdown.contexts >= 5, 'chunked context should require blob + index txs');
  assert.equal(pf.breakdown.handoffs, 4 + 4 + 2, '4 imports + 3 notes + 1 synthetic lease release + 2 closes');
  assert.equal(pf.breakdown.secrets, 4);
  assert.equal(pf.copy_txs, pf.breakdown.contexts + pf.breakdown.handoffs + pf.breakdown.secrets);

  const badSnap = {
    ...snap,
    contexts: [...snap.contexts, { slot: 'too/big', title: 'X', body: 'B'.repeat(2 * 1024 * 1024 + 10) }]
  };
  assert.throws(() => preflightGraduation(badSnap), ValidationError);

  const chainLow = createMockOctraChain(t, { balanceRaw: '1000' });
  await assert.rejects(
    graduateLocalWorkspace({ localClient: client, password: pw, network: 'devnet', rpcUrl: chainLow.rpcUrl, stateDir: home }),
    /insufficient OCT/
  );
  assert.equal(chainLow.submittedLog.length, 0);
  assert.equal(loadGraduationJournal(client.workspaceId, home), null);

  for (let i = 1; i < MAX_WORKSPACES; i++) {
    upsertWorkspace(
      {
        workspace_mode: 'circle',
        workspace_id: generateWallet().address,
        workspace_name: `W${i}`,
        handle: 'alex',
        owner: client.signer.address,
        network: 'devnet'
      },
      { stateDir: home }
    );
  }
  assert.equal(listWorkspaces({ stateDir: home }).length, MAX_WORKSPACES);
  chainLow.setBalance('999999999');
  await assert.rejects(
    graduateLocalWorkspace({ localClient: client, password: pw, network: 'devnet', rpcUrl: chainLow.rpcUrl, stateDir: home }),
    /workspace registry is full/
  );
  assert.equal(chainLow.submittedLog.length, 0);
});

test('M4: full real-WASM graduation, abort guard, digest parity, local-only & archived fidelity, and archive cutover', async t => {
  const home = tmpDir(t);
  const pw = 'm4-full-grad-pass-123';
  const { client } = await seedRichLocalWorkspace(home, pw);
  const paths = localStorePaths(client.workspaceId, home);

  fs.writeFileSync(
    paths.gradPath,
    JSON.stringify({ schema: 'octra-local-graduation/1', workspace_id: client.workspaceId, broadcast_count: 0, steps: {} })
  );
  await assert.rejects(client.putContext({ slot: 'blocked/now', title: 'No', body: 'x' }), /graduation is in progress/);
  await assert.rejects(client.changePassword('new-password-123456'), /graduation is in progress/);
  const aborted = await abortGraduation({ workspaceId: client.workspaceId, stateDir: home });
  assert.equal(aborted.aborted, true);
  assert.equal(fs.existsSync(paths.gradPath), false);

  const preGradSnap = await snapshotLocalWorkspace(client);
  const chain = createMockOctraChain(t, { balanceRaw: '50000000', network: 'devnet' });
  const res = await graduateLocalWorkspace({
    localClient: client,
    password: pw,
    network: 'devnet',
    rpcUrl: chain.rpcUrl,
    privacyClass: 'public',
    stateDir: home,
    lockDaemonFn: async () => false
  });
  assert.equal(res.ok, true);
  assert.match(res.circle_id, /^oct[1-9A-HJ-NP-Za-km-z]{44}$/);
  assert.equal(fs.existsSync(res.recovery_file), true);
  assert.equal(fs.existsSync(paths.gradPath), false);
  assert.equal(fs.existsSync(paths.storePath), false);
  assert.equal(fs.existsSync(res.migrated_store), true);
  assert.equal(fs.statSync(res.migrated_store).mode & 0o777, 0o600);

  const cfg = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(cfg.workspace_mode, 'circle');
  assert.equal(cfg.circle_id, res.circle_id);
  const reg = listWorkspaces({ stateDir: home });
  assert.equal(reg.find(w => w.workspace_id === client.workspaceId)?.migrated_circle_id, res.circle_id);
  assert.equal(reg.find(w => w.circle_id === res.circle_id)?.workspace_mode, 'circle');

  const circleClient = await AgentCloudClient.unlock({
    rpcUrl: chain.rpcUrl,
    network: 'devnet',
    circleId: res.circle_id,
    password: pw,
    handle: 'alex'
  });
  const pb = await circleClient.getContext(AGENTS_PLAYBOOK_SLOT);
  assert.equal(pb.body.includes(res.circle_id), true);
  assert.equal(pb.body.includes(client.workspaceId), false);
  assert.equal(pb.pinned, true);
  const locCtx = await circleClient.getContext('notes/local');
  assert.deepEqual(locCtx.tags, ['local-only', 'draft']);
  assert.equal((await circleClient.getContext('notes/archived')).archived, true);
  assert.equal((await circleClient.getContext('notes/chunked')).body.length, 18000);

  const gh2 = await circleClient.getHandoff(2, true, true);
  assert.equal(gh2.status, 'open');
  assert.ok(gh2.timeline.some(n => /released active local lease held by claude/.test(n.body)));
  const gh3 = await circleClient.getHandoff(3, true, true);
  assert.equal(gh3.status, 'done');
  assert.equal(gh3.timeline.length, 2);
  assert.equal(gh3.result.summary, 'shipped');
  const gh4 = await circleClient.getHandoff(4, true, true);
  assert.equal(gh4.status, 'cancelled');
  assert.equal(gh4.result.summary, 'superseded');

  assert.equal((await circleClient.getSecret('api/owner')).value, 'top-secret-123');
  assert.equal((await circleClient.getSecret('api/agent', { callerRole: 'agent' })).value, 'agent-token-456');
  const archSec = await circleClient.getSecret('api/archived-kept');
  assert.equal(archSec.archived, true);
  assert.equal(archSec.value, 'still-needed-789');
  assert.equal(await circleClient.getSecret('api/archived-empty'), null);

  const members = await circleClient.listMembers();
  const ownerMember = members.members.find(m => m.addr === circleClient.signer.address);
  assert.equal(ownerMember?.profile?.team, 'core-crypto', 'custom owner profile fields must survive graduation');
  assert.deepEqual(ownerMember?.profile?.preferences, { editor: 'nvim', tz: 'UTC' });
  const snapB = { ...preGradSnap, profile: { ...preGradSnap.profile, team: 'tampered' } };
  assert.notEqual(
    computeWorkspaceLogicalDigest(preGradSnap, { circleId: res.circle_id }).digest,
    computeWorkspaceLogicalDigest(snapB, { circleId: res.circle_id }).digest,
    'logical digest must cover custom owner profile fields'
  );
});

test('M4: pre-broadcast journal prevents duplicate deploy on unknown tx, mid-copy resume is idempotent, conflict halts', async t => {
  const home = tmpDir(t);
  const pw = 'm4-crash-resume-pass-123';
  const { client } = await seedRichLocalWorkspace(home, pw);
  const paths = localStorePaths(client.workspaceId, home);

  let [dropDeploy, pendingHash, deployCount, pendingCircleSpec] = [true, '', 0, null];
  let [failMidCopy, copyCalls] = [false, 0];
  const chain = createMockOctraChain(t, {
    balanceRaw: '50000000',
    network: 'devnet',
    hooks: {
      async onSubmit({ signed, hash, txs, nonces }) {
        if (signed.op_type === 'deploy_circle') {
          deployCount++;
          if (dropDeploy) {
            dropDeploy = false;
            pendingHash = hash;
            const spec = JSON.parse(signed.message || '{}');
            pendingCircleSpec = { id: signed.to_, privacyClass: spec.privacy_class || 'public', owner: signed.from };
            txs.set(hash, { status: 'pending', epoch: 1000 });
            nonces.set(signed.from, Number(signed.nonce));
            throw new Error('simulated TCP reset after deploy broadcast');
          }
        }
        if (failMidCopy && signed.op_type === 'circle_call' && signed.encrypted_data === 'add_handoff_note') {
          copyCalls++;
          if (copyCalls === 2) {
            failMidCopy = false;
            throw new Error('simulated crash mid handoff timeline');
          }
        }
        return null;
      }
    }
  });

  await assert.rejects(
    graduateLocalWorkspace({
      localClient: client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain.rpcUrl,
      privacyClass: 'public',
      stateDir: home,
      lockDaemonFn: async () => false
    }),
    RpcError
  );
  const journalText = fs.readFileSync(paths.gradPath, 'utf8');
  assert.equal(journalText.includes(pw), false, 'graduation journal must never contain password');
  assert.equal(journalText.includes(client.signer.privB64), false, 'graduation journal must never contain private key');
  const g1 = loadGraduationJournal(client.workspaceId, home);
  assert.equal(g1.steps.deploy.tx_hash, pendingHash);
  assert.match(g1.circle_id, /^oct[1-9A-HJ-NP-Za-km-z]{44}$/);
  await assert.rejects(abortGraduation({ workspaceId: client.workspaceId, stateDir: home }), /cannot abort graduation/);

  await assert.rejects(
    graduateLocalWorkspace({
      localClient: client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain.rpcUrl,
      privacyClass: 'public',
      stateDir: home,
      lockDaemonFn: async () => false
    }),
    /pending confirmation/
  );
  assert.equal(deployCount, 1, 'must NEVER resend deploy while tx is pending');

  const host = new WasmCircleHost(pendingCircleSpec.privacyClass);
  host.owner = pendingCircleSpec.owner;
  chain.circles.set(pendingCircleSpec.id, host);
  chain.txs.set(pendingHash, { status: 'confirmed', epoch: 1000 });
  failMidCopy = true;
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain.rpcUrl,
      privacyClass: 'public',
      stateDir: home,
      lockDaemonFn: async () => false
    }),
    RpcError
  );
  assert.equal(deployCount, 1, 'deploy must never run twice across resume');

  const circleNow = await AgentCloudClient.unlock({
    rpcUrl: chain.rpcUrl,
    network: 'devnet',
    circleId: g1.circle_id,
    password: pw,
    handle: 'alex'
  });
  await circleNow.putContext({ slot: 'notes/local', title: 'TAMPERED', body: 'conflict!' });
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain.rpcUrl,
      privacyClass: 'public',
      stateDir: home,
      lockDaemonFn: async () => false
    }),
    ProtocolError
  );
  await circleNow.putContext({ slot: 'notes/local', title: 'Local Only', body: 'private draft', tags: ['local-only', 'draft'] });

  const done = await graduateLocalWorkspace({
    localClient: client,
    password: pw,
    network: 'devnet',
    rpcUrl: chain.rpcUrl,
    privacyClass: 'public',
    stateDir: home,
    lockDaemonFn: async () => false
  });
  assert.equal(done.ok, true);
  assert.equal(done.circle_id, g1.circle_id);
  assert.equal(deployCount, 1);
  assert.ok(done.copied.skipped >= 4, 'idempotent resume should skip already-copied contexts');
});

test('M4: keyless Step-6 cutover crash recovery finishes archive rename, registry mark, and journal cleanup without password', async t => {
  const home = tmpDir(t);
  const pw = 'm4-step6-recovery-pass-123';
  const created = await LocalWorkspaceClient.create({
    workspaceName: 'Crash Step6',
    handle: 'alex',
    password: pw,
    stateDir: home
  });
  const wid = created.workspace_id;
  const circleId = generateWallet().address;
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: wid,
      workspace_name: 'Crash Step6',
      handle: 'alex',
      owner: created.owner,
      network: 'devnet'
    },
    { stateDir: home }
  );
  upsertWorkspace(
    {
      workspace_mode: 'circle',
      workspace_id: circleId,
      circle_id: circleId,
      root_circle_id: circleId,
      workspace_name: 'Crash Step6',
      handle: 'alex',
      owner: created.owner,
      network: 'devnet'
    },
    { stateDir: home }
  );
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ workspace_mode: 'circle', workspace_id: circleId, circle_id: circleId }, null, 2)
  );
  const paths = localStorePaths(wid, home);
  fs.writeFileSync(
    paths.gradPath,
    JSON.stringify({
      schema: 'octra-local-graduation/1',
      workspace_id: wid,
      circle_id: circleId,
      stage: 'cutover',
      cutover_committed: false,
      steps: {}
    })
  );

  const first = await reconcilePendingGraduationCutover(home);
  assert.equal(first.length, 1);
  assert.equal(first[0].circle_id, circleId);
  assert.equal(fs.existsSync(paths.storePath), false);
  assert.equal(fs.existsSync(paths.gradPath), false);
  assert.equal(fs.existsSync(first[0].migrated_store), true);
  assert.equal(fs.statSync(first[0].migrated_store).mode & 0o777, 0o600);
  assert.equal(listWorkspaces({ stateDir: home }).find(w => w.workspace_id === wid)?.migrated_circle_id, circleId);

  const second = await reconcilePendingGraduationCutover(home);
  assert.equal(second.length, 0);

  const createdCli = await LocalWorkspaceClient.create({
    workspaceName: 'CLI Abort',
    handle: 'alex',
    password: pw,
    stateDir: home
  });
  const wid2 = createdCli.workspace_id;
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: wid2,
      workspace_name: 'CLI Abort',
      handle: 'alex',
      owner: createdCli.owner,
      network: 'devnet'
    },
    { stateDir: home }
  );
  const paths2 = localStorePaths(wid2, home);
  fs.writeFileSync(
    paths2.gradPath,
    JSON.stringify({ schema: 'octra-local-graduation/1', workspace_id: wid2, broadcast_count: 0, steps: {} })
  );
  const cliPath = path.join(ROOT, 'cli', 'cloud.js');
  const cliRes = spawnSync(process.execPath, [cliPath, 'upgrade-to-circle', '--workspace', wid2, '--abort', '--json'], {
    env: { ...process.env, OCTRA_HOME: home },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.equal(cliRes.status, 0, cliRes.stderr);
  assert.equal(JSON.parse(cliRes.stdout).aborted, true);
  assert.equal(fs.existsSync(paths2.gradPath), false);
});

test('M4: Codex Gate-3 regressions (H1 legacy vault migration, H3 confirm freeze, H4 local-vault resume, H6 numeric names, M1 archived block)', async t => {
  const home = tmpDir(t, 'octra-m4-g3-');
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  });

  const legacyCircle = generateWallet().address;
  const legacyOwner = generateWallet().address;
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({
      network: 'mainnet',
      circle_id: legacyCircle,
      cloud_name: 'Legacy Circle',
      handle: 'alex',
      owner: legacyOwner,
      vault_v2: 'V2:preserve-me'
    })
  );
  const { saveWorkspaceConfig } = await import('../lib/session.js');
  const pw = 'm4-g3-regressions-123';
  const created = await LocalWorkspaceClient.create({
    workspaceName: 'G3 Local',
    handle: 'alex',
    password: pw,
    stateDir: home,
    network: 'devnet'
  });
  saveWorkspaceConfig({
    workspace_mode: 'local',
    workspace_id: created.workspace_id,
    workspace_name: 'G3 Local',
    handle: 'alex',
    owner: created.owner,
    network: 'devnet'
  });
  const regAfter = listWorkspaces({ stateDir: home });
  const preserved = regAfter.find(w => w.circle_id === legacyCircle);
  assert.ok(preserved && preserved.vault_v2 === 'V2:preserve-me', 'H1: legacy circle vault must survive first local init');

  const client = created.client;
  await client.putContext({ slot: 'start', title: 'Start', body: 'first context' });
  await client.putContext({ slot: '1', title: 'Numeric Slot', body: 'numeric context body' });
  await client.putSecret({ name: 'first', policy: 'owner-only', value: 'v1' });
  await client.putSecret({ name: '1', policy: 'owner-only', value: 'numeric secret value' });

  let dropped = false;
  const chain = createMockOctraChain(t, {
    balanceRaw: '50000000',
    network: 'devnet',
    hooks: {
      onSubmit({ signed }) {
        if (signed.encrypted_data === 'put_context' && !dropped) {
          dropped = true;
          return { status: 500, json: async () => ({ error: { code: -32000, message: 'simulated drop' } }) };
        }
      }
    }
  });
  let sawFreeze = false;
  let sawOverlapReject = false;
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain.rpcUrl,
      rpc: chain.rpc,
      stateDir: home,
      localVault: true,
      lockDaemonFn: async () => false,
      verifyRecoveryFn: async ({ recovery }) => ({ ok: true, circle_id: recovery.circle_id }),
      onConfirm: async () => {
        await assert.rejects(client.putContext({ slot: 'race', body: 'blocked' }), /graduation is in progress/i);
        sawFreeze = true;
        await assert.rejects(
          graduateLocalWorkspace({
            localClient: client,
            password: pw,
            network: 'devnet',
            rpcUrl: chain.rpcUrl,
            rpc: chain.rpc,
            stateDir: home
          }),
          /already in progress/i
        );
        sawOverlapReject = true;
      }
    })
  );
  assert.equal(sawFreeze, true, 'H3: source must be frozen during onConfirm');
  assert.equal(sawOverlapReject, true, 'H3: overlapping graduation must fail closed during onConfirm');

  const resumed = await graduateLocalWorkspace({
    localClient: client,
    password: pw,
    rpcUrl: chain.rpcUrl,
    rpc: chain.rpc,
    stateDir: home,
    lockDaemonFn: async () => false,
    verifyRecoveryFn: async ({ recovery }) => ({ ok: true, circle_id: recovery.circle_id })
  });
  assert.equal(resumed.ok, true, 'H4 + H6: local-vault resume & numeric slots/secrets must complete');
  assert.equal(
    chain.submittedLog.some(tx => tx.method === 'register_vault'),
    false,
    'H4: resuming --local-vault graduation without flag must never register vault onchain'
  );
  assert.equal(resumed.counts.contexts, 2);
  assert.equal(resumed.counts.secrets, 2);

  const cliPath = path.join(ROOT, 'cli', 'cloud.js');
  const useArch = spawnSync(process.execPath, [cliPath, 'workspace', 'use', created.workspace_id], {
    env: { ...process.env, OCTRA_HOME: home },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.notEqual(useArch.status, 0, 'M1: archived local workspace must not be selectable via workspace use');
  assert.match(useArch.stderr, /graduated to Circle/i);
});

test('M4: Codex Gate-4 regressions (H1 confirm-abort stale snapshot block, H2 zero-duplicate chunked blob resume)', async t => {
  const home = tmpDir(t, 'octra-m4-g4-');
  const pw = 'm4-g4-regressions-123';
  const created1 = await LocalWorkspaceClient.create({
    workspaceName: 'Abort Guard',
    handle: 'alex',
    password: pw,
    stateDir: home,
    network: 'devnet'
  });
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: created1.workspace_id,
      workspace_name: 'Abort Guard',
      handle: 'alex',
      owner: created1.owner,
      network: 'devnet'
    },
    { stateDir: home }
  );
  await created1.client.putContext({ slot: 'notes/one', title: 'One', body: 'first' });
  const chain1 = createMockOctraChain(t, { balanceRaw: '50000000', network: 'devnet' });
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: created1.client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain1.rpcUrl,
      stateDir: home,
      onConfirm: async () => {
        const ab = await abortGraduation({ workspaceId: created1.workspace_id, stateDir: home });
        assert.equal(ab.aborted, true);
        const peer = await LocalWorkspaceClient.unlock({ workspaceId: created1.workspace_id, password: pw, stateDir: home });
        await peer.putContext({ slot: 'notes/two', title: 'Two', body: 'added after abort' });
        peer.wipeKeys();
      }
    }),
    /aborted or replaced/i
  );
  assert.equal(chain1.submittedLog.length, 0, 'H1: cancelled graduation must submit zero transactions');
  assert.equal(fs.existsSync(localStorePaths(created1.workspace_id, home).storePath), true);

  const home2 = tmpDir(t, 'octra-m4-g4-blob-');
  const created2 = await LocalWorkspaceClient.create({
    workspaceName: 'Blob Resume',
    handle: 'alex',
    password: pw,
    stateDir: home2,
    network: 'devnet'
  });
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: created2.workspace_id,
      workspace_name: 'Blob Resume',
      handle: 'alex',
      owner: created2.owner,
      network: 'devnet'
    },
    { stateDir: home2 }
  );
  await created2.client.putContext({ slot: 'notes/huge', title: 'Huge', body: 'Z'.repeat(131072) });
  let dropPutContext = true;
  const chain2 = createMockOctraChain(t, {
    balanceRaw: '50000000',
    network: 'devnet',
    hooks: {
      onSubmit({ signed }) {
        if (dropPutContext && signed.op_type === 'circle_call' && signed.encrypted_data === 'put_context') {
          dropPutContext = false;
          return { status: 500, json: async () => ({ error: { code: -32000, message: 'drop before put_context' } }) };
        }
      }
    }
  });
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: created2.client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain2.rpcUrl,
      stateDir: home2,
      localVault: true,
      includeOwnerWrap: true,
      lockDaemonFn: async () => false
    }),
    RpcError
  );
  const blobsBefore = chain2.submittedLog.filter(tx => tx.method === 'put_blob').length;
  assert.ok(blobsBefore >= 4, `expected >= 4 blobs uploaded before put_context drop, got ${blobsBefore}`);
  const resumed = await graduateLocalWorkspace({
    localClient: created2.client,
    password: pw,
    network: 'devnet',
    rpcUrl: chain2.rpcUrl,
    stateDir: home2,
    localVault: true,
    includeOwnerWrap: true,
    lockDaemonFn: async () => false
  });
  assert.equal(resumed.ok, true);
  const blobsAfter = chain2.submittedLog.filter(tx => tx.method === 'put_blob').length;
  assert.equal(blobsAfter, blobsBefore, 'H2: resumed chunked-context graduation must NOT re-upload confirmed blobs');
  const rec2 = JSON.parse(fs.readFileSync(resumed.recovery_file, 'utf8'));
  const circleClient = await AgentCloudClient.unlock({
    rpcUrl: chain2.rpcUrl,
    network: 'devnet',
    circleId: resumed.circle_id,
    password: pw,
    vaultV2: rec2.vault_v2,
    handle: 'alex'
  });
  assert.equal((await circleClient.getContext('notes/huge')).body.length, 131072);
});

test('M4: Codex & Claude Gate-5 regressions (H1 exclusive graduation lock across deploy/abort/overlap, H2 chunked slot "seed", F2 restore-backup block)', async t => {
  const pw = 'm4-g5-regressions-123';
  const home1 = tmpDir(t, 'octra-m4-g5-lock-');
  const c1 = await LocalWorkspaceClient.create({
    workspaceName: 'Lock Grad',
    handle: 'alex',
    password: pw,
    stateDir: home1,
    network: 'devnet'
  });
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: c1.workspace_id,
      workspace_name: 'Lock Grad',
      handle: 'alex',
      owner: c1.owner,
      network: 'devnet'
    },
    { stateDir: home1 }
  );
  await c1.client.putContext({ slot: 'notes/a', title: 'A', body: 'original body' });
  let releaseNonce;
  let reachedNonce;
  const nonceGate = new Promise(resolve => (releaseNonce = resolve));
  const atNonce = new Promise(resolve => (reachedNonce = resolve));
  let balCalls = 0;
  const chain1 = createMockOctraChain(t, {
    balanceRaw: '50000000',
    network: 'devnet',
    hooks: {
      async onRpc({ method }) {
        if (method === 'octra_balance' && ++balCalls === 2) {
          reachedNonce();
          await nonceGate;
        }
        return null;
      }
    }
  });
  const firstRun = graduateLocalWorkspace({
    localClient: c1.client,
    password: pw,
    network: 'devnet',
    rpcUrl: chain1.rpcUrl,
    stateDir: home1,
    lockDaemonFn: async () => false
  });
  await atNonce;
  await assert.rejects(
    abortGraduation({ workspaceId: c1.workspace_id, stateDir: home1 }),
    /lock contention/i,
    'H1: abort must fail closed while graduation is actively deploying'
  );
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: c1.client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain1.rpcUrl,
      stateDir: home1,
      lockDaemonFn: async () => false
    }),
    /lock contention/i,
    'H1: overlapping graduation must fail closed immediately'
  );
  await assert.rejects(
    LocalWorkspaceClient.restoreBackup({ workspaceId: c1.workspace_id, password: pw, stateDir: home1, confirmRestore: true }),
    /graduation is in progress/i,
    'F2: restore-backup must fail closed while graduation journal is active'
  );
  await assert.rejects(
    deleteLocalStoreSafely({ workspaceId: c1.workspace_id, stateDir: home1, confirmed: true }),
    /lock contention|graduation is in progress/i,
    'M10: deleteLocalStoreSafely must refuse deletion during active graduation'
  );
  releaseNonce();
  const done1 = await firstRun;
  assert.equal(done1.ok, true);
  await assert.rejects(
    LocalWorkspaceClient.unlock({ workspaceId: c1.workspace_id, password: pw, stateDir: home1 }),
    /ENOENT|graduated to Circle/i
  );
  const migStore = path.join(path.dirname(done1.migrated_store), 'store.enc.json');
  fs.copyFileSync(done1.migrated_store, migStore);
  await assert.rejects(
    LocalWorkspaceClient.unlock({ workspaceId: c1.workspace_id, password: pw, stateDir: home1 }),
    /graduated to Circle/i,
    'M5: LocalWorkspaceClient.unlock must refuse a store stamped with migrated_circle_id'
  );
  fs.unlinkSync(migStore);
  assert.equal(
    chain1.submittedLog.filter(tx => tx.op_type === 'deploy_circle').length,
    1,
    'H1: exactly one Circle deploy must occur'
  );

  const home2 = tmpDir(t, 'octra-m4-g5-seed-');
  const c2 = await LocalWorkspaceClient.create({
    workspaceName: 'Seed Slot',
    handle: 'alex',
    password: pw,
    stateDir: home2,
    network: 'devnet'
  });
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: c2.workspace_id,
      workspace_name: 'Seed Slot',
      handle: 'alex',
      owner: c2.owner,
      network: 'devnet'
    },
    { stateDir: home2 }
  );
  await c2.client.putContext({ slot: 'seed', title: 'Seed Data', body: 'S'.repeat(65536) });
  let dropOnce = true;
  const chain2 = createMockOctraChain(t, {
    balanceRaw: '50000000',
    network: 'devnet',
    hooks: {
      onSubmit({ signed }) {
        if (dropOnce && signed.op_type === 'circle_call' && signed.encrypted_data === 'put_context') {
          dropOnce = false;
          return { status: 500, json: async () => ({ error: { code: -32000, message: 'drop before seed put_context' } }) };
        }
      }
    }
  });
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: c2.client,
      password: pw,
      network: 'devnet',
      rpcUrl: chain2.rpcUrl,
      stateDir: home2,
      lockDaemonFn: async () => false
    }),
    RpcError
  );
  const jSeed = loadGraduationJournal(c2.workspace_id, home2);
  assert.ok(Array.isArray(jSeed.context_blobs), 'H2: context_blobs must be stored as an array');
  assert.equal(jSeed.context_blobs[0]?.slot, 'seed');
  const blobsBefore = chain2.submittedLog.filter(tx => tx.method === 'put_blob').length;
  const done2 = await graduateLocalWorkspace({
    localClient: c2.client,
    password: pw,
    network: 'devnet',
    rpcUrl: chain2.rpcUrl,
    stateDir: home2,
    lockDaemonFn: async () => false
  });
  assert.equal(done2.ok, true, 'H2: chunked context named "seed" must graduate and resume cleanly');
  assert.equal(chain2.submittedLog.filter(tx => tx.method === 'put_blob').length, blobsBefore);

  const home3 = tmpDir(t, 'octra-m4-g6-slot-');
  const c3 = await LocalWorkspaceClient.create({
    workspaceName: 'Slot 63',
    handle: 'alex',
    password: pw,
    stateDir: home3,
    network: 'devnet'
  });
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: c3.workspace_id,
      workspace_name: 'Slot 63',
      handle: 'alex',
      owner: c3.owner,
      network: 'devnet'
    },
    { stateDir: home3 }
  );
  for (let i = 1; i < MAX_WORKSPACES - 1; i++) {
    upsertWorkspace(
      {
        workspace_mode: 'circle',
        circle_id: generateWallet().address,
        workspace_name: `Fill ${i}`,
        handle: 'alex',
        owner: c3.owner,
        network: 'devnet'
      },
      { stateDir: home3 }
    );
  }
  assert.equal(listWorkspaces({ stateDir: home3 }).length, MAX_WORKSPACES - 1);
  await c3.client.putContext({ slot: 'notes/slot', title: 'Slot', body: 'reserved' });
  let triedConcurrent = false;
  let concurrentStatus = -1;
  const cliPath = path.join(ROOT, 'cli', 'cloud.js');
  const chain3 = createMockOctraChain(t, {
    balanceRaw: '50000000',
    network: 'devnet',
    hooks: {
      onSubmit({ signed }) {
        if (!triedConcurrent && signed.encrypted_data === 'put_context') {
          triedConcurrent = true;
          const r = spawnSync(
            process.execPath,
            [cliPath, 'init', '--local', '--no-shell', '--no-unlock', '--name', 'SlotStealer', '--handle', 'bob'],
            { env: { ...process.env, OCTRA_HOME: home3, OCTRA_PASSWORD: pw }, encoding: 'utf8', timeout: 10000 }
          );
          concurrentStatus = r.status;
        }
        return null;
      }
    }
  });
  const done3 = await graduateLocalWorkspace({
    localClient: c3.client,
    password: pw,
    network: 'devnet',
    rpcUrl: chain3.rpcUrl,
    stateDir: home3,
    lockDaemonFn: async () => false
  });
  assert.equal(triedConcurrent, true);
  assert.notEqual(concurrentStatus, 0, 'H1: concurrent init must NOT steal the 64th registry slot reserved by graduation');
  assert.equal(done3.ok, true, 'H1: graduation must succeed using its reserved 64th registry slot');
  assert.equal(listWorkspaces({ stateDir: home3 }).length, MAX_WORKSPACES);
});

test('M4: Codex Gate-7 regressions (H2 open/reopened handoff result parity, H3 foreign daemon refusal)', async t => {
  const home = tmpDir(t, 'octra-m4-g7-');
  const prevHome = process.env.OCTRA_HOME;
  const prevSock = process.env.OCTRA_SOCK;
  process.env.OCTRA_HOME = home;
  delete process.env.OCTRA_SOCK;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    if (prevSock === undefined) delete process.env.OCTRA_SOCK;
    else process.env.OCTRA_SOCK = prevSock;
  });

  const pw = 'm4-gate7-passphrase-123';
  const wsA = await LocalWorkspaceClient.create({
    workspaceName: 'WsA',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    stateDir: home
  });
  const wsB = await LocalWorkspaceClient.create({
    workspaceName: 'WsB',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    stateDir: home
  });

  const h1 = await wsB.client.createHandoff({ toAgent: 'codex', title: 'Released with result', summary: 's1' });
  await wsB.client.updateHandoffStatus(h1.hid, 'release', {
    summary: 'Blocked until Monday',
    body: 'pending review',
    refs: ['pr/23']
  });
  const h2 = await wsB.client.createHandoff({ toAgent: 'claude', title: 'Completed then reopened', summary: 's2' });
  await wsB.client.updateHandoffStatus(h2.hid, 'done', { summary: 'PR accepted', body: 'merged' });
  await wsB.client.updateHandoffStatus(h2.hid, 'release', {});

  const sockA = path.join(home, 'session.sock');
  const srvA = await startSessionServer(wsA.client, { sockPath: sockA, ttlSec: 120, wipeOnClose: false });
  t.after(() => srvA.close());
  const chainForeign = createMockOctraChain(t, { balanceRaw: '50000000', network: 'devnet' });
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: wsB.client,
      password: pw,
      network: 'devnet',
      rpcUrl: chainForeign.rpcUrl,
      stateDir: home
    }),
    AuthError,
    'Codex H3: graduating workspace B while unrelated workspace A daemon is unlocked must fail closed'
  );
  assert.equal(chainForeign.submittedLog.length, 0, 'Codex H3: zero txs submitted when foreign daemon is unlocked');
  await srvA.close();

  const chainOk = createMockOctraChain(t, { balanceRaw: '50000000', network: 'devnet' });
  const done = await graduateLocalWorkspace({
    localClient: wsB.client,
    password: pw,
    network: 'devnet',
    rpcUrl: chainOk.rpcUrl,
    stateDir: home
  });
  assert.equal(done.ok, true);
  const circleClient = await AgentCloudClient.unlock({
    rpcUrl: chainOk.rpcUrl,
    network: 'devnet',
    circleId: done.circle_id,
    password: pw,
    handle: 'alex',
    ownerAddress: wsB.owner
  });
  const gh1 = await circleClient.getHandoff(1, true, true);
  const gh2 = await circleClient.getHandoff(2, true, true);
  assert.equal(gh1.status, 'open');
  assert.equal(gh1.result?.summary, 'Blocked until Monday', 'Codex H2: released handoff result must survive graduation');
  assert.deepEqual(gh1.result?.refs, ['pr/23']);
  assert.equal(gh2.status, 'open');
  assert.equal(gh2.result?.summary, 'PR accepted', 'Codex H2: reopened handoff result must survive graduation');

  const byName = findWorkspace('WsB', { stateDir: home });
  assert.equal(
    byName?.circle_id,
    done.circle_id,
    'Gemini M4: findWorkspace by name must resolve active graduated Circle cleanly'
  );

  const wsC = await LocalWorkspaceClient.create({
    workspaceName: 'AbortRes',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    stateDir: home
  });
  upsertWorkspace(
    {
      workspace_mode: 'local',
      workspace_id: wsC.workspace_id,
      workspace_name: 'AbortRes',
      handle: 'alex',
      owner: wsC.owner,
      network: 'devnet'
    },
    { stateDir: home }
  );
  const chainAbort = createMockOctraChain(t, { balanceRaw: '50000000', network: 'devnet' });
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: wsC.client,
      password: pw,
      network: 'devnet',
      rpcUrl: chainAbort.rpcUrl,
      stateDir: home,
      onConfirm: async () => {
        await abortGraduation({ workspaceId: wsC.workspace_id, stateDir: home });
      }
    }),
    /aborted or replaced/i,
    'Gemini M3: aborting during onConfirm must abort graduation cleanly'
  );
  const regDoc = JSON.parse(fs.readFileSync(path.join(home, 'workspaces.json'), 'utf8'));
  assert.equal(
    (regDoc.reservations || []).some(r => r.id === wsC.workspace_id),
    false,
    'Gemini M3: abort during onConfirm must NOT leak a ghost registry slot reservation'
  );

  const wsProf = await LocalWorkspaceClient.create({
    workspaceName: 'BigProf',
    handle: 'handle_twenty_chars1',
    password: pw,
    network: 'devnet',
    stateDir: home
  });
  await wsProf.client.updateOwnProfile({ label: '', agents: [], bio: 'A'.repeat(1415) });
  const bigSnap = await snapshotLocalWorkspace(wsProf.client);
  assert.throws(
    () => preflightGraduation(bigSnap),
    /owner profile exceeds 2048 bytes/i,
    'G10 H4: preflightGraduation must measure merged owner profile size before deploy_circle'
  );

  const corruptHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m4-g10-corrupt-'));
  t.after(() => fs.rmSync(corruptHome, { recursive: true, force: true }));
  const wsBad = await LocalWorkspaceClient.create({
    workspaceName: 'BadJ',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    stateDir: corruptHome
  });
  const wsGood = await LocalWorkspaceClient.create({
    workspaceName: 'GoodJ',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    stateDir: corruptHome
  });
  fs.writeFileSync(localStorePaths(wsBad.workspace_id, corruptHome).gradPath, '{not valid json', { mode: 0o600 });
  const fakeCid = 'oct' + '2'.repeat(44);
  fs.writeFileSync(
    localStorePaths(wsGood.workspace_id, corruptHome).gradPath,
    JSON.stringify({
      schema: 'octra-local-graduation/1',
      run_id: 'r-good',
      workspace_id: wsGood.workspace_id,
      circle_id: fakeCid,
      stage: 'cutover',
      cutover_committed: true
    }),
    { mode: 0o600 }
  );
  const reconciled = await reconcilePendingGraduationCutover(corruptHome);
  assert.equal(reconciled.length, 1, 'G10 M4: corrupt journal in wsA must not abort Step-6 cutover for wsB');
  assert.equal(reconciled[0].workspace_id, wsGood.workspace_id);

  const wsOpt = await LocalWorkspaceClient.create({
    workspaceName: 'OptMismatch',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    stateDir: corruptHome
  });
  fs.writeFileSync(
    localStorePaths(wsOpt.workspace_id, corruptHome).gradPath,
    JSON.stringify({
      schema: 'octra-local-graduation/1',
      run_id: 'r-opt',
      workspace_id: wsOpt.workspace_id,
      circle_id: fakeCid,
      network: 'devnet',
      rpc_url: 'https://devnet.octrascan.io/rpc',
      privacy_class: 'scoped',
      local_vault: true,
      include_owner_wrap: false,
      stage: 'copy'
    }),
    { mode: 0o600 }
  );
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: wsOpt.client,
      password: pw,
      network: 'devnet',
      localVault: false,
      stateDir: corruptHome
    }),
    /graduation resume option mismatch/i,
    'G10 M5: explicit localVault: false must fail closed when original graduation used --local-vault'
  );

  const wsDev = await LocalWorkspaceClient.create({
    workspaceName: 'DevCustGrad',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    stateDir: corruptHome
  });
  const mainChain = createMockOctraChain(t, { balanceRaw: '50000000', network: 'mainnet' });
  const customClient = await LocalWorkspaceClient.unlock({
    workspaceId: wsDev.workspace_id,
    password: pw,
    network: 'custom',
    rpcUrl: mainChain.rpcUrl,
    stateDir: corruptHome
  });
  await assert.rejects(
    graduateLocalWorkspace({ localClient: customClient, password: pw, rpcUrl: mainChain.rpcUrl, stateDir: corruptHome }),
    /select --mainnet or --devnet explicitly/i,
    'G11 H1: custom-RPC graduation without explicit network must refuse instead of defaulting devnet workspace to mainnet'
  );
  await assert.rejects(
    graduateLocalWorkspace({
      localClient: customClient,
      password: pw,
      rpcUrl: mainChain.rpcUrl,
      stateDir: corruptHome,
      onConfirm: async () => {}
    }),
    /select --mainnet or --devnet explicitly/i,
    'G12 L2: onConfirm preflight must also refuse custom-RPC graduation without explicit network'
  );
  customClient.wipeKeys();

  const d1 = computeWorkspaceLogicalDigest({
    meta: { name: 'DigTest', description: '', handle: 'alex' },
    profile: { label: 'alex' },
    contexts: [
      { slot: 'plan', title: 'A', body: 'a', summary: 'a', tags: [] },
      { slot: 'plan\u200b', title: 'B', body: 'b', summary: 'b', tags: [] },
      { slot: 'release-1.1', title: 'C', body: 'c', summary: 'c', tags: [] },
      { slot: 'release-11', title: 'D', body: 'd', summary: 'd', tags: [] }
    ],
    handoffs: [],
    secrets: [
      { name: 'api-key', kind: 'generic', policy: 'owner-only', value: 'v1' },
      { name: 'api_key', kind: 'generic', policy: 'owner-only', value: 'v2' }
    ]
  });
  const d2 = computeWorkspaceLogicalDigest({
    meta: { name: 'DigTest', description: '', handle: 'alex' },
    profile: { label: 'alex' },
    contexts: [
      { slot: 'release-11', title: 'D', body: 'd', summary: 'd', tags: [] },
      { slot: 'plan\u200b', title: 'B', body: 'b', summary: 'b', tags: [] },
      { slot: 'release-1.1', title: 'C', body: 'c', summary: 'c', tags: [] },
      { slot: 'plan', title: 'A', body: 'a', summary: 'a', tags: [] }
    ],
    handoffs: [],
    secrets: [
      { name: 'api_key', kind: 'generic', policy: 'owner-only', value: 'v2' },
      { name: 'api-key', kind: 'generic', policy: 'owner-only', value: 'v1' }
    ]
  });
  assert.equal(d1.digest, d2.digest, 'G11 Claude H1: logical digest must use deterministic code-unit sort across locales');

  const h1Home = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m4-g12-h1-'));
  t.after(() => fs.rmSync(h1Home, { recursive: true, force: true }));
  const prevH1 = process.env.OCTRA_HOME;
  const prevS1 = process.env.OCTRA_SOCK;
  process.env.OCTRA_HOME = h1Home;
  const h1Sock = path.join(h1Home, 'a.sock');
  process.env.OCTRA_SOCK = h1Sock;
  t.after(() => {
    if (prevH1 === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevH1;
    if (prevS1 === undefined) delete process.env.OCTRA_SOCK;
    else process.env.OCTRA_SOCK = prevS1;
  });
  const wsResumeA = await LocalWorkspaceClient.create({ workspaceName: 'WsA', handle: 'alex', password: pw, stateDir: h1Home });
  t.after(() => wsResumeA.client.wipeKeys());
  const {
    saveWorkspaceConfig: saveWsCfg,
    loadLocalConfig: loadCfg,
    startSessionServer: startSrv
  } = await import('../lib/session.js');
  saveWsCfg({
    workspace_mode: 'local',
    workspace_id: wsResumeA.workspace_id,
    workspace_name: 'WsA',
    handle: 'alex',
    owner: wsResumeA.owner,
    network: 'mainnet',
    rpc_url: wsResumeA.client.rpcUrl
  });
  const srvResumeA = await startSrv(wsResumeA.client, { sockPath: h1Sock, ttlSec: 120, wipeOnClose: false });
  t.after(() => srvResumeA.close());

  const chainB = createMockOctraChain(t, { balanceRaw: '50000000', network: 'devnet' });
  const { generateWallet } = await import('../lib/crypto-kdf.js');
  const wB = generateWallet();
  const depB = await AgentCloudClient.deployNew({
    rpcUrl: chainB.rpcUrl,
    network: 'devnet',
    wallet: wB,
    wasmBytes: fs.readFileSync(path.join(ROOT, 'dist/agent-cloud.wasm')),
    password: pw,
    privacyClass: 'public',
    name: 'CircleB',
    description: 'desc',
    handle: 'alex',
    ownerLabel: 'alex'
  });
  t.after(() => depB.client.wipeKeys());
  const { saveSetupState, loadSetupState } = await import('../lib/setup-state.js');
  saveSetupState('devnet', {
    network: 'devnet',
    wallet: wB,
    circle_id: depB.circle_id,
    cloud_name: 'CircleB',
    handle: 'alex',
    privacy_class: 'public',
    include_owner_wrap: false,
    local_vault: false,
    steps: {
      deploy: { status: 'confirmed', tx_hash: depB.txs.deploy },
      init: { status: 'confirmed', tx_hash: depB.txs.init },
      vault: { status: 'confirmed', tx_hash: depB.txs.vault }
    }
  });
  const { createWorkspace } = await import('../lib/wizard-setup.js');
  await assert.rejects(
    createWorkspace({
      interactive: false,
      presetNetwork: 'devnet',
      presetRpc: chainB.rpcUrl,
      sessionEvm: {},
      step: (_n, label) => label,
      run: (_m, fn) => fn(),
      retry: (_m, fn) => fn(),
      menu: async title => (/existing setup/i.test(title) ? 'resume' : 'continue'),
      ask: async () => 'alex',
      secret: async () => pw,
      ok: () => {},
      privacyDisplayLabel: p => p,
      setupPrivacyNotes: []
    }),
    AuthError,
    'G12 H1: resuming ready Circle B while Workspace A daemon is unlocked must fail closed'
  );
  assert.equal(loadCfg().workspace_id, wsResumeA.workspace_id, 'G12 H1: rejected resume must preserve active pointer A');
  assert.equal(loadSetupState('devnet')?.circle_id, depB.circle_id, 'G12 H1: rejected resume must preserve setup state B');
});
