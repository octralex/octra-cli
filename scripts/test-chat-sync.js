import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { installFastOfflineScrypt } from './mock-scrypt.js';
installFastOfflineScrypt();
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { createActions } from '../lib/actions.js';
import { chatPreview, formatRecentChatBlock } from '../lib/chat.js';
import {
  chatHeadSlot,
  chatSyncLockPath,
  chatSyncStorePath,
  createChatSyncEngine,
  feedEntryFromSyncMessage,
  loadChatSyncPolicy,
  markCliLocalClear
} from '../lib/chat-sync.js';
import { checkoutFiles } from '../lib/workspace-ops.js';
import { AgentCloudClient, CHAT_SESSION_SLOT, isChatSyncSlot } from '../lib/client.js';
import {
  createVaultV2,
  deriveP256FromSeed,
  encryptJsonE2E3,
  generateEpochBundle,
  generateWallet,
  recordAad,
  sha256Hex,
  wrapEpochForMember,
  wrapEpochWithPassword
} from '../lib/crypto.js';
import { executeIntent } from '../lib/intents.js';
import { octraTxHash, Rpc, Signer } from '../lib/rpc.js';
import { clearChatHistory, saveWorkspaceConfig, startSessionServer, sessionCall, syncChatReset } from '../lib/session.js';
import { plain, theme } from '../lib/terminal.js';
import { frame } from '../lib/views.js';
import { searchRecords } from '../lib/work-journal.js';
import { demoWorkspace } from '../lib/workspace.js';

const TEST_OCTRA_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-chat-sync-suite-'));
process.env.OCTRA_HOME = TEST_OCTRA_HOME;
process.env.OCTRA_CLOUD_HOME = TEST_OCTRA_HOME;
process.on('exit', () => {
  try {
    fs.rmSync(TEST_OCTRA_HOME, { recursive: true, force: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') process.emitWarning(err);
  }
});

const __file = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__file), '..');
const CLI_PATH = path.join(ROOT, 'cli', 'cloud.js');
const WASM_PATH = path.join(ROOT, 'dist', 'agent-cloud.wasm');
const WASM_BYTES = fs.readFileSync(WASM_PATH);
const WASM_MOD = new WebAssembly.Module(WASM_BYTES);

globalThis.fetch = async () => {
  throw new Error('test fixture is offline');
};
assert.equal(sha256Hex(WASM_BYTES), 'b9a40c865741e13373b56b8e043d2a00462557fbadb07715dea46123c0e13fdf');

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

function encodeRes(tag, payload = Buffer.alloc(0)) {
  const b = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const h = Buffer.alloc(10);
  h.write('OCWS1', 0);
  h[5] = tag;
  h.writeUInt32BE(b.length, 6);
  return Buffer.concat([h, b]);
}

function decodeRes(buf) {
  if (buf.length < 10 || buf.subarray(0, 5).toString() !== 'OCWS1') return null;
  const tag = buf[5];
  const len = buf.readUInt32BE(6);
  const body = buf.subarray(10, 10 + len);
  if (tag === 0) return null;
  if (tag === 1) return false;
  if (tag === 2) return true;
  if (tag === 3) return Number(body.toString('utf8'));
  return body.toString('utf8');
}

function decodeReq(buf) {
  const mlen = buf.readUInt16BE(5);
  let off = 7;
  const method = buf.subarray(off, off + mlen).toString('utf8');
  off += mlen;
  const pcnt = buf.readUInt16BE(off);
  off += 2;
  const params = [];
  for (let i = 0; i < pcnt; i++) {
    const tag = buf[off];
    const len = buf.readUInt32BE(off + 1);
    off += 5;
    params.push({ tag, val: buf.subarray(off, off + len).toString('utf8') });
    off += len;
  }
  return { method, params };
}

class MultiCircleHost {
  constructor() {
    this.circles = new Map();
    this.epoch = 5000;
    this.txSeq = 0;
    this.receipts = new Map();
    this.txStates = new Map();
    this.writes = [];
    this.reads = [];
    this.balanceRaw = 5000000;
  }

  ensureCircle(circleId) {
    if (!this.circles.has(circleId)) {
      this.circles.set(circleId, { kv: new Map(), privacy: 'public' });
    }
    return this.circles.get(circleId);
  }

  run(circleId, isView, caller, method, params = []) {
    const state = this.ensureCircle(circleId);
    const kvSnap = new Map(state.kv);
    let resp = Buffer.alloc(0);
    let mem = null;
    const self = this;
    const readBuf = (p, l) => Buffer.from(new Uint8Array(mem.buffer, p, l));
    const writeBuf = (p, buf) => new Uint8Array(mem.buffer, p, buf.length).set(buf);
    const inst = new WebAssembly.Instance(WASM_MOD, {
      octra: {
        host_response_reset() {
          resp = Buffer.alloc(0);
          return 0;
        },
        host_response_write(p, l) {
          resp = Buffer.concat([resp, readBuf(p, l)]);
          return 0;
        },
        host_response_finish() {
          return 0;
        },
        host_kv_get_len(kp, kl) {
          const v = state.kv.get(readBuf(kp, kl).toString('latin1'));
          return v ? v.length : -1;
        },
        host_kv_get(kp, kl, op, oc) {
          const v = state.kv.get(readBuf(kp, kl).toString('latin1'));
          if (!v || v.length > oc) return -1;
          writeBuf(op, v);
          return v.length;
        },
        host_kv_put(kp, kl, vp, vl) {
          if (isView) return -1;
          state.kv.set(readBuf(kp, kl).toString('latin1'), Buffer.from(readBuf(vp, vl)));
          return 0;
        },
        host_kv_del(kp, kl) {
          if (isView) return -1;
          state.kv.delete(readBuf(kp, kl).toString('latin1'));
          return 0;
        },
        host_epoch() {
          return BigInt(self.epoch);
        },
        host_caller_len() {
          return Buffer.byteLength(caller, 'utf8');
        },
        host_caller_read(op, oc) {
          const b = Buffer.from(caller, 'utf8');
          if (b.length > oc) return -1;
          writeBuf(op, b);
          return b.length;
        },
        host_emit_event() {
          return 0;
        },
        host_circle_invoke(rp, rl, op, oc) {
          const req = decodeReq(readBuf(rp, rl));
          if (req.method === 'circle_spawn') {
            const childId = generateWallet().address;
            self.ensureCircle(childId);
            const out = encodeRes(4, childId);
            if (out.length > oc) return -1;
            writeBuf(op, out);
            return out.length;
          }
          return -1;
        }
      }
    });
    mem = inst.exports.memory;
    const req = encodeReq(method, params);
    const ptr = inst.exports.octra_alloc(req.length);
    writeBuf(ptr, req);
    const code = isView ? inst.exports.octra_query(ptr, req.length) : inst.exports.octra_update(ptr, req.length);
    if (code !== 0) state.kv = kvSnap;
    return { code, value: decodeRes(resp) };
  }

  async initCircle(circleId, ownerWallet, password) {
    const bundle = generateEpochBundle();
    const p256 = await deriveP256FromSeed(ownerWallet.private_key);
    const salt = sha256Hex('salt:' + circleId).slice(0, 32);
    const pwWrap = wrapEpochWithPassword(bundle.raw, password, circleId, salt, 1);
    const infoEnc = encryptJsonE2E3(bundle.encKey, 1, { name: 'test-circle', owner: 'owner' }, recordAad(circleId, 1, 'meta'));
    const profileEnc = encryptJsonE2E3(
      bundle.encKey,
      1,
      { label: 'owner' },
      recordAad(circleId, 1, 'profile', ownerWallet.address)
    );
    const r = this.run(circleId, false, ownerWallet.address, 'init', [infoEnc, salt, pwWrap, '', 1, p256.pubB64, profileEnc]);
    assert.equal(r.code, 0, 'init failed');
    const ownerWrap = await wrapEpochForMember(bundle.raw, p256.pubB64, circleId, 1, ownerWallet.address, ownerWallet);
    assert.equal(
      this.run(circleId, false, ownerWallet.address, 'set_member_keys', [1, `${ownerWallet.address} ${ownerWrap}`]).code,
      0
    );
    const vaultV2 = createVaultV2(ownerWallet, password);
    assert.equal(this.run(circleId, false, ownerWallet.address, 'register_vault', ['owner', vaultV2]).code, 0);
    return { bundle, salt, vaultV2, p256 };
  }

  makeClient(circleId, ownerWallet, bundle, { hook = null } = {}) {
    const host = this;
    const rpc = {
      url: 'https://offline.invalid/rpc',
      _authCircles: new Set(),
      async resolveFee() {
        return 10000;
      },
      async call(method, params = []) {
        if (method === 'contract_receipt') {
          return { result: host.receipts.get(params[0]) || null };
        }
        if (method === 'octra_transaction') {
          return { result: host.txStates.get(params[0]) || null };
        }
        if (method === 'octra_circleInfo') {
          const cid = params[0];
          const exists = host.circles.has(cid);
          return { result: exists ? { address: cid, privacy_class: 'public', verified_public: true } : null };
        }
        if (method === 'octra_status') {
          return { result: { current_epoch: host.epoch } };
        }
        throw new Error('unsupported mock rpc method: ' + method);
      },
      async circleInfo(targetCircle) {
        return {
          address: targetCircle,
          privacy_class: 'public',
          browser_mode: 'gateway_allowed',
          resource_mode: 'public_resources',
          verified_public: true
        };
      },
      async viewJson(targetCircle, method, args = []) {
        host.reads.push({ circle: targetCircle, method, args });
        if (hook?.onView) {
          const override = await hook.onView(targetCircle, method, args);
          if (override !== undefined) return override;
        }
        const r = host.run(targetCircle, true, ownerWallet.address, method, args);
        if (r.code !== 0) throw new Error(`view ${method} failed (WASM ${r.code})`);
        return JSON.parse(r.value);
      }
    };
    const signer = {
      address: ownerWallet.address,
      pubB64: ownerWallet.public_key,
      privB64: ownerWallet.private_key,
      wallet: ownerWallet,
      async balance() {
        return { balance_raw: host.balanceRaw, balance: (host.balanceRaw / 1e6).toFixed(6) };
      },
      async deployWasmCircle() {
        const nextId = generateWallet().address;
        host.ensureCircle(nextId);
        return { ok: true, circle_id: nextId, tx_hash: sha256Hex('deploy:' + nextId).slice(0, 64), epoch: ++host.epoch };
      },
      async circleCall(targetCircle, method, args = [], _ou = 10000, _waitSec = 60, onSubmitted = null, submitOpts = {}) {
        const txHash = sha256Hex(`tx:${++host.txSeq}:${targetCircle}:${method}:${Date.now()}`).slice(0, 64);
        if (hook?.beforeSubmit) {
          const intercepted = await hook.beforeSubmit({ targetCircle, method, args, txHash, onSubmitted, submitOpts });
          if (intercepted) return intercepted;
        }
        if (onSubmitted) {
          try {
            await onSubmitted({ tx_hash: txHash, ou: 10000 });
          } catch (err) {
            if (submitOpts?.strictJournal) {
              return {
                ok: false,
                tx_hash: txHash,
                state: 'unknown',
                stage: 'journal',
                journal_error: err?.message || String(err)
              };
            }
          }
        }
        const r = host.run(targetCircle, false, ownerWallet.address, method, args);
        host.writes.push({ circle: targetCircle, method, code: r.code, args, tx_hash: txHash });
        host.epoch += 1;
        const ok = r.code === 0;
        const rcpt = { success: ok, return_value: r.value, error: ok ? null : `WASM ${r.code}`, epoch: host.epoch };
        host.receipts.set(txHash, rcpt);
        host.txStates.set(txHash, { status: ok ? 'confirmed' : 'failed', epoch: host.epoch });
        if (hook?.afterSubmit) {
          const post = await hook.afterSubmit({ targetCircle, method, args, txHash, r, rcpt });
          if (post) return post;
        }
        return {
          ok,
          tx_hash: txHash,
          ou: 10000,
          receipt_return: r.value,
          receipt_error: ok ? null : `WASM ${r.code}`,
          epoch: host.epoch
        };
      }
    };
    const client = new AgentCloudClient({
      rpcUrl: rpc.url,
      network: 'devnet',
      circleId,
      signer: null,
      handle: 'owner',
      keyEpoch: 1,
      keysByEpoch: new Map([[1, bundle.encKey]]),
      slotKey: bundle.slotKey,
      password: '',
      privacyClass: 'public',
      circleModes: { privacy_class: 'public', verified_public: true }
    });
    client.rpc = rpc;
    client.signer = signer;
    return client;
  }
}

function percentile(values, p) {
  const sorted = values.slice().sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx] || 0;
}

test('row 1: send, paint, reply render and key handling never block on hung RPC, 15s receipt delay or outage', async t => {
  const tmpLocal = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-lat-local-'));
  const tmpSync = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-lat-sync-'));
  const wallet = generateWallet();
  const circleId = generateWallet().address;
  const bundle = generateEpochBundle();

  let releaseHungRpc = null;
  const hungRpcPromise = new Promise(resolve => {
    releaseHungRpc = resolve;
  });
  let rpcMode = 'hung';
  const delayedTxHashes = [];

  const mockClient = {
    network: 'devnet',
    circleId,
    signer: {
      address: wallet.address,
      async balance() {
        return { balance_raw: 2000000 };
      }
    },
    slotKey: bundle.slotKey,
    rpc: {
      async resolveFee() {
        return 10000;
      },
      async viewJson() {
        return { archived: false, read_only: false };
      },
      async call() {
        return { result: null };
      }
    },
    preflightContextWrite({ body }) {
      const bytes = Buffer.byteLength(body, 'utf8');
      return { inline: bytes <= 14000, body_bytes: bytes, envelope_chars: bytes * 2, blob_writes: 0, total_writes: 1 };
    },
    async getContext(_slot) {
      if (rpcMode === 'hung') {
        await hungRpcPromise;
        return null;
      }
      if (rpcMode === 'outage') throw new Error('network unreachable');
      return null;
    },
    async putContext(opts) {
      if (rpcMode === 'outage') throw new Error('network unreachable');
      const txHash = sha256Hex('delayed:' + Date.now() + ':' + Math.random()).slice(0, 64);
      delayedTxHashes.push(txHash);
      if (opts.onSubmitted) await opts.onSubmitted({ tx_hash: txHash, ou: 10000 });
      if (rpcMode === 'slow15s') {
        await new Promise(resolve => setTimeout(resolve, 15000)).unref?.();
        return { ok: false, state: 'unknown', tx_hash: txHash };
      }
      return { ok: false, state: 'unknown', tx_hash: txHash };
    }
  };

  async function runLatencyHarness(modeName, stateDir) {
    const app = demoWorkspace('0.6.4');
    app.demo = false;
    app.network = 'devnet';
    app.circleId = circleId;
    app.activeAgent = 'claude';
    app.feed = [];
    app.input.text = '';
    app.input.pos = 0;
    const tr = theme({ NO_COLOR: '1' }, true, true);
    let paintCount = 0;
    const paint = () => {
      paintCount++;
      frame(app, tr, 120, 30);
    };
    const dispatched = [];
    let engine = null;
    if (modeName === 'sync') {
      engine = createChatSyncEngine({
        client: mockClient,
        network: 'devnet',
        stateDir,
        quietMs: 5000,
        maxWaitMs: 10000,
        activePollMs: 60000,
        onUpdate(ev) {
          if (ev?.status) app.chatSyncStatus = ev.status;
          paint();
        }
      });
      engine.setMode('sync', { maxBudgetOu: 100000 });
      app.chatSync = engine;
      app.chatSyncStatus = engine.getStatus();
    }

    const actions = createActions(app, {
      client: mockClient,
      cloudCliPath: CLI_PATH,
      ask: async () => null,
      pick: async () => null,
      confirm: async () => true,
      info: async () => {},
      busy: () => {},
      notify: () => {},
      open: tab => {
        app.tab = tab;
        paint();
      },
      feed: (kind, text, extra) => {
        app.feed.push({ kind, text, ts: new Date().toISOString(), ...(extra || {}) });
        paint();
      },
      subprocess: async fn => fn(),
      quit: () => {},
      launch: (agent, args) => {
        dispatched.push({ agent, text: args.prompt, at: performance.now() });
        args.onStart?.({ kill() {} });
        return Promise.resolve({ code: 0, stdout: `reply to ${args.prompt}`, stderr: '' });
      }
    });

    const keyToPaintMs = [];
    const enterToDispatchMs = [];
    const samples = 25;
    for (let i = 0; i < samples; i++) {
      const msg = `check status item ${i}`;
      for (const ch of msg) {
        const k0 = performance.now();
        app.input.text += ch;
        app.input.pos = app.input.text.length;
        paint();
        keyToPaintMs.push(performance.now() - k0);
      }
      const d0 = performance.now();
      const beforeCount = dispatched.length;
      await actions.submit(app.input.text);
      app.input.text = '';
      app.input.pos = 0;
      const d1 = performance.now();
      assert.equal(dispatched.length, beforeCount + 1);
      enterToDispatchMs.push(dispatched[beforeCount].at - d0);
      for (let wait = 0; wait < 20 && !app.feed.some(e => e.text === `reply to ${msg}`); wait++) {
        await new Promise(r => setTimeout(r, 1));
      }
      assert.ok(
        app.feed.some(e => e.text === `reply to ${msg}`),
        'reply rendered locally'
      );
      assert.ok(d1 - d0 < 100, 'turn never waited for hung RPC');
    }

    const queued = engine ? engine.getStatus().queued : 0;
    const badge = engine ? engine.getHeaderBadge() : 'this device';
    if (engine) engine.stop();
    return {
      keyP50: percentile(keyToPaintMs, 50),
      keyP95: percentile(keyToPaintMs, 95),
      enterP50: percentile(enterToDispatchMs, 50),
      enterP95: percentile(enterToDispatchMs, 95),
      queued,
      badge,
      paintCount
    };
  }

  try {
    const localStats = await runLatencyHarness('device', tmpLocal);
    rpcMode = 'hung';
    const syncHungStats = await runLatencyHarness('sync', tmpSync);
    assert.equal(syncHungStats.queued, 50, 'all 25 prompt+reply pairs durably queued while RPC hung');

    rpcMode = 'outage';
    const engOutage = createChatSyncEngine({
      client: mockClient,
      network: 'devnet',
      stateDir: tmpSync,
      quietMs: 20,
      maxWaitMs: 50,
      activePollMs: 60000
    });
    const t0 = performance.now();
    const cap = engOutage.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'works during outage' });
    const t1 = performance.now();
    assert.equal(cap.queued, true);
    assert.ok(t1 - t0 < 16, 'capture during outage returns immediately');
    await engOutage.pull();
    engOutage.stop();

    rpcMode = 'slow15s';
    const engSlow = createChatSyncEngine({
      client: mockClient,
      network: 'devnet',
      stateDir: tmpSync,
      quietMs: 10,
      maxWaitMs: 20,
      activePollMs: 60000
    });
    const slowCapture0 = performance.now();
    engSlow.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'works during 15s receipt delay' });
    const slowCaptureMs = performance.now() - slowCapture0;
    assert.ok(slowCaptureMs < 16, 'capture during 15s receipt delay stays < 16ms');
    engSlow.stop();

    releaseHungRpc();

    const keyP95Delta = syncHungStats.keyP95 - localStats.keyP95;
    const enterP95Delta = syncHungStats.enterP95 - localStats.enterP95;
    t.diagnostic(
      `latency local(key p50=${localStats.keyP50.toFixed(2)}ms p95=${localStats.keyP95.toFixed(2)}ms, enter p50=${localStats.enterP50.toFixed(2)}ms p95=${localStats.enterP95.toFixed(2)}ms) ` +
        `sync(key p50=${syncHungStats.keyP50.toFixed(2)}ms p95=${syncHungStats.keyP95.toFixed(2)}ms, enter p50=${syncHungStats.enterP50.toFixed(2)}ms p95=${syncHungStats.enterP95.toFixed(2)}ms) ` +
        `delta_p95(key=${keyP95Delta.toFixed(2)}ms, enter=${enterP95Delta.toFixed(2)}ms)`
    );
    assert.ok(keyP95Delta <= 16, `key-to-paint p95 delta ${keyP95Delta.toFixed(2)}ms exceeded 16ms`);
    assert.ok(enterP95Delta <= 16, `enter-to-dispatch p95 delta ${enterP95Delta.toFixed(2)}ms exceeded 16ms`);
  } finally {
    releaseHungRpc?.();
    fs.rmSync(tmpLocal, { recursive: true, force: true });
    fs.rmSync(tmpSync, { recursive: true, force: true });
  }
});

test('row 2: two isolated homes coalesce turns, rebase 145 conflicts, survive crash after submit, dropped receipt, duplicate polls and clock skew', async t => {
  const homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-homeA-'));
  const homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-homeB-'));
  const host = new MultiCircleHost();
  const owner = generateWallet();
  const circleId = generateWallet().address;
  const { bundle } = await host.initCircle(circleId, owner, 'test-pass-1234');

  let dropReceiptOnce = false;
  let simulateDroppedTxOnce = false;
  let crashBeforeOnSubmittedOnce = false;

  const clientA = host.makeClient(circleId, owner, bundle, {
    hook: {
      async beforeSubmit({ method, txHash }) {
        if (crashBeforeOnSubmittedOnce && method === 'put_context') {
          crashBeforeOnSubmittedOnce = false;
          throw new Error('simulated transport disconnect before tx hash returned');
        }
        if (simulateDroppedTxOnce && method === 'put_context') {
          simulateDroppedTxOnce = false;
          host.txStates.set(txHash, { status: 'dropped' });
          return { ok: false, state: 'unknown', tx_hash: txHash, ou: 10000 };
        }
      },
      async afterSubmit({ method, txHash }) {
        if (dropReceiptOnce && method === 'put_context') {
          dropReceiptOnce = false;
          return { ok: false, state: 'unknown', tx_hash: txHash, ou: 10000 };
        }
      }
    }
  });
  const clientB = host.makeClient(circleId, owner, bundle);

  const engineA = createChatSyncEngine({
    client: clientA,
    network: 'devnet',
    stateDir: homeA,
    quietMs: 40,
    maxWaitMs: 120,
    activePollMs: 60000
  });
  const engineB = createChatSyncEngine({
    client: clientB,
    network: 'devnet',
    stateDir: homeB,
    quietMs: 40,
    maxWaitMs: 120,
    activePollMs: 60000
  });

  try {
    engineA.setMode('sync', { maxBudgetOu: 200000 });
    engineB.setMode('sync', { maxBudgetOu: 200000 });
    await engineA.pull();
    await engineB.pull();

    const writesBeforeCoalesce = host.writes.length;
    const u1 = engineA.captureMessage({
      role: 'user',
      from: 'owner',
      to: 'claude',
      text: 'synthesize delta note',
      ts: new Date(Date.now() + 300000).toISOString()
    });
    const r1 = engineA.captureMessage({
      role: 'agent',
      from: 'claude',
      to: 'owner',
      replyTo: u1.id,
      text: 'synthetic reply alpha',
      ts: new Date(Date.now() + 301000).toISOString()
    });
    assert.equal(u1.queued, true);
    assert.equal(r1.queued, true);

    const encPathA = chatSyncStorePath(engineA.scopeId, homeA);
    assert.equal(fs.statSync(encPathA).mode & 0o777, 0o600, 'encrypted queue file is owner-only 0600');
    const rawDisk = fs.readFileSync(encPathA, 'utf8');
    assert.ok(rawDisk.startsWith('OCS1:'), 'disk cache is encrypted');
    assert.equal(rawDisk.includes('synthesize delta note'), false, 'no plaintext prompt on disk');
    assert.equal(rawDisk.includes('synthetic reply alpha'), false, 'no plaintext reply on disk');

    await engineA.flush();
    const coalesceWrites = host.writes.slice(writesBeforeCoalesce);
    assert.deepEqual(
      coalesceWrites.map(w => w.method),
      ['put_context'],
      'fast prompt+reply coalesced into 1 inline put_context'
    );

    await Promise.all([engineB.pull(), engineB.pull()]);
    assert.equal(engineB.getVisibleCommittedMessages().length, 2);

    const writesBeforeRace = host.writes.length;
    let firstWriterDone = false;
    const origGet = clientB.getContext.bind(clientB);
    let interceptedRace = false;
    clientB.getContext = async slot => {
      const res = await origGet(slot);
      if (!interceptedRace && slot === chatHeadSlot('initial')) {
        interceptedRace = true;
        engineA.captureMessage({
          role: 'user',
          from: 'owner',
          to: 'claude',
          text: 'concurrent from A',
          ts: new Date(Date.now() + 600000).toISOString()
        });
        await engineA.flush();
        firstWriterDone = true;
      }
      return res;
    };

    engineB.captureMessage({
      role: 'user',
      from: 'owner',
      to: 'codex',
      text: 'concurrent from B with negative skew',
      ts: new Date(Date.now() - 600000).toISOString()
    });
    await engineB.flush();
    assert.equal(firstWriterDone, true);
    clientB.getContext = origGet;

    const raceWrites = host.writes.slice(writesBeforeRace);
    assert.deepEqual(
      raceWrites.map(w => w.code),
      [0, 145, 0],
      '145 conflict triggers clean rebase and retry'
    );

    await engineA.pull();
    await engineB.pull();
    assert.deepEqual(
      engineA.getVisibleCommittedMessages().map(m => [m.id, m.text]),
      engineB.getVisibleCommittedMessages().map(m => [m.id, m.text]),
      'both devices converge on identical order and IDs despite clock skew'
    );
    assert.equal(engineA.getVisibleCommittedMessages().length, 4);

    const writesBeforeDrop = host.writes.length;
    dropReceiptOnce = true;
    engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'restart after dropped receipt' });
    await engineA.flush();
    engineA.stop();

    const engineARestarted = createChatSyncEngine({
      client: clientA,
      network: 'devnet',
      stateDir: homeA,
      quietMs: 40,
      maxWaitMs: 120,
      activePollMs: 60000
    });
    const statusAfterRestart = await engineARestarted.flush();
    assert.equal(statusAfterRestart.queued, 0, 'reconciled already-committed tx from readback');
    assert.equal(host.writes.length - writesBeforeDrop, 1, 'zero duplicate submit after dropped receipt + restart');

    const writesBeforeDroppedTx = host.writes.length;
    simulateDroppedTxOnce = true;
    const droppedCap = engineARestarted.captureMessage({
      role: 'user',
      from: 'owner',
      to: 'claude',
      text: 'dropped tx recovery'
    });
    const origCall = clientA.signer.circleCall.bind(clientA.signer);
    clientA.signer.circleCall = async (tc, m, a, ou, ws, onSub, sopts) => {
      if (simulateDroppedTxOnce && m === 'put_context') {
        simulateDroppedTxOnce = false;
        const txHash = sha256Hex('dropped-tx-1').slice(0, 64);
        if (onSub) await onSub({ tx_hash: txHash, ou: 10000 });
        host.txStates.set(txHash, { status: 'dropped' });
        return { ok: false, state: 'unknown', tx_hash: txHash, ou: 10000 };
      }
      return origCall(tc, m, a, ou, ws, onSub, sopts);
    };
    await engineARestarted.flush();
    clientA.signer.circleCall = origCall;
    assert.equal(engineARestarted.getStatus().inflight?.tx_hash?.length, 64);
    await engineARestarted.flush();
    assert.equal(engineARestarted.getStatus().queued, 0);
    assert.ok(engineARestarted.getVisibleCommittedMessages().some(m => m.id === droppedCap.id));
    assert.equal(host.writes.length - writesBeforeDroppedTx, 1, 'dropped tx retried cleanly once');

    crashBeforeOnSubmittedOnce = true;
    engineARestarted.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'unknown outcome test' });
    await engineARestarted.flush();
    assert.equal(engineARestarted.getStatus().paused, true, 'pauses on unknown submit outcome');
    engineARestarted.resume({ retryUnknown: true });
    await engineARestarted.flush();
    assert.equal(engineARestarted.getStatus().queued, 0, 'explicit retry-unknown settles cleanly');

    await engineB.pull();
    const headRecord = await clientB.getContext(chatHeadSlot('initial'));
    const tampered = JSON.parse(headRecord.body);
    tampered.messages[0].text = 'TAMPERED BODY';
    await clientB.putContext({
      slot: chatHeadSlot('initial'),
      expectedRev: headRecord.rev,
      archive: true,
      tags: ['local-only', 'chat-sync'],
      body: JSON.stringify(tampered)
    });
    const tamperPull = await engineARestarted.pull();
    assert.equal(tamperPull.ok, false);
    assert.match(tamperPull.error, /conflicting body for message id/);
    assert.equal(engineARestarted.getStatus().paused, true, 'conflicting body pauses sync');

    t.diagnostic(`row2 call counts: coalesce=1 inline put_context, race_codes=[0,145,0], total_writes=${host.writes.length}`);
    engineARestarted.stop();
  } finally {
    engineA.stop();
    engineB.stop();
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  }
});

test('row 3: local clear, remote reset with offline writer, late reply, failed reset, restart and handoff/memory survival', async () => {
  const homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-r3A-'));
  const homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-r3B-'));
  const host = new MultiCircleHost();
  const owner = generateWallet();
  const circleId = generateWallet().address;
  const { bundle } = await host.initCircle(circleId, owner, 'reset-pass-1234');

  const clientA = host.makeClient(circleId, owner, bundle);
  const clientB = host.makeClient(circleId, owner, bundle);

  await clientA.putContext({ slot: 'memory/charter', title: 'charter', body: 'survives resets', pin: true });
  await clientA.createHandoff({ fromAgent: 'claude', toAgent: 'codex', title: 'keep this job', summary: 'survives' });

  const engineA = createChatSyncEngine({
    client: clientA,
    network: 'devnet',
    stateDir: homeA,
    quietMs: 60000,
    maxWaitMs: 60000,
    activePollMs: 60000
  });
  const engineB = createChatSyncEngine({
    client: clientB,
    network: 'devnet',
    stateDir: homeB,
    quietMs: 60000,
    maxWaitMs: 60000,
    activePollMs: 60000
  });

  try {
    engineA.setMode('sync', { maxBudgetOu: 200000 });
    engineB.setMode('sync', { maxBudgetOu: 200000 });
    await engineA.pull();
    await engineB.pull();

    engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'turn before local clear' });
    await engineA.flush();
    await engineB.pull();
    assert.equal(engineA.getVisibleCommittedMessages().length, 1);

    const writesBeforeLocalClear = host.writes.length;
    engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'unsent cancelled by clear' });
    const cleared = engineA.clearLocal();
    assert.equal(cleared.cancelled, 1, 'local clear cancels unsent queue');
    assert.equal(host.writes.length, writesBeforeLocalClear, 'local clear spends 0 OCT');
    assert.equal(engineA.getVisibleFeedEntries().length, 0, 'cleared view is empty');

    await engineA.pull();
    assert.equal(engineA.getVisibleFeedEntries().length, 0, 'subsequent pull never refills cleared window');

    engineA.stop();
    const engineARestart = createChatSyncEngine({
      client: clientA,
      network: 'devnet',
      stateDir: homeA,
      quietMs: 60000,
      maxWaitMs: 60000,
      activePollMs: 60000
    });
    await engineARestart.pull();
    assert.equal(engineARestart.getVisibleFeedEntries().length, 0, 'local clear watermark persists across restart');

    engineB.captureMessage({ role: 'user', from: 'owner', to: 'codex', text: 'new turn after A local clear' });
    await engineB.flush();
    await engineARestart.pull();
    assert.deepEqual(
      engineARestart.getVisibleCommittedMessages().map(m => m.text),
      ['new turn after A local clear']
    );

    markCliLocalClear({ network: 'devnet', circleId, owner: owner.address }, homeA);
    engineARestart.stop();
    const engineACliClear = createChatSyncEngine({
      client: clientA,
      network: 'devnet',
      stateDir: homeA,
      quietMs: 60000,
      maxWaitMs: 60000,
      activePollMs: 60000
    });
    await engineACliClear.pull();
    assert.equal(engineACliClear.getVisibleFeedEntries().length, 0, 'octra clear mirrors local clear watermark');

    engineB.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'offline stale turn in gen 1' });
    const oldGen = engineB.getStatus().gen;
    const oldHeadBeforeReset = await clientB.getContext(chatHeadSlot(oldGen));

    engineACliClear.beginSharedReset();
    const blockedWhilePending = engineACliClear.captureMessage({
      role: 'user',
      from: 'owner',
      to: 'claude',
      text: 'during pending reset'
    });
    assert.equal(blockedWhilePending.queued, false, 'turns during pending reset stay local');
    engineACliClear.failSharedReset('simulated reset failure');
    assert.equal(engineACliClear.getStatus().pending_reset, false);

    engineACliClear.beginSharedReset();
    const resetRes = await syncChatReset(clientA, { agent: 'owner' });
    assert.equal(resetRes.ok, true);
    const marker = await clientA.getContext(CHAT_SESSION_SLOT);
    await engineACliClear.completeSharedReset(marker.body);
    const newGen = engineACliClear.getStatus().gen;
    assert.notEqual(newGen, oldGen);

    const lateOldDoc = JSON.parse(oldHeadBeforeReset.body);
    lateOldDoc.messages.push({
      id: 'late_old_1',
      role: 'agent',
      from: 'claude',
      to: 'owner',
      source: 'chat',
      visibility: 'shared',
      text: 'late reply in old gen',
      ts: new Date().toISOString()
    });
    await clientB.putContext({
      slot: chatHeadSlot(oldGen),
      expectedRev: oldHeadBeforeReset.rev,
      archive: true,
      tags: ['local-only', 'chat-sync'],
      body: JSON.stringify(lateOldDoc)
    });

    await engineB.pull();
    await engineB.flush();
    assert.equal(engineB.getStatus().gen, newGen, 'offline writer transitions to new generation');
    assert.equal(engineB.getStatus().queued, 0, 'stale queued turn dropped on reset');
    assert.equal(engineB.getVisibleFeedEntries().length, 0, 'late old-generation commit cannot enter new thread');

    engineACliClear.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'fresh turn in gen 2' });
    await engineACliClear.flush();
    await engineB.pull();
    assert.deepEqual(
      engineB.getVisibleCommittedMessages().map(m => m.text),
      ['fresh turn in gen 2']
    );

    const charter = await clientB.getContext('memory/charter');
    const handoffs = await clientB.listHandoffs({ status: 'all' });
    assert.equal(charter?.body, 'survives resets', 'memory survives reset');
    assert.equal(handoffs.handoffs.length, 1, 'handoffs survive reset');
    assert.equal(handoffs.handoffs[0].title, 'keep this job');

    engineACliClear.stop();
  } finally {
    engineA.stop();
    engineB.stop();
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  }
});

test('row 4: long Unicode/quoted blob preflight, budget cap, priority submit lock, key rotation + linked Circle rollover, exclusions & slot guards', async t => {
  const homeA = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-r4A-'));
  const homeB = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-r4B-'));
  const host = new MultiCircleHost();
  const owner = generateWallet();
  const circle1 = generateWallet().address;
  const { bundle } = await host.initCircle(circle1, owner, 'rotate-pass-5678');

  const clientA = host.makeClient(circle1, owner, bundle);
  const clientB = host.makeClient(circle1, owner, bundle);
  const engineA = createChatSyncEngine({
    client: clientA,
    network: 'devnet',
    stateDir: homeA,
    quietMs: 60000,
    maxWaitMs: 60000,
    activePollMs: 60000
  });
  const engineB = createChatSyncEngine({
    client: clientB,
    network: 'devnet',
    stateDir: homeB,
    quietMs: 60000,
    maxWaitMs: 60000,
    activePollMs: 60000
  });

  try {
    engineA.setMode('sync', { maxBudgetOu: 15000 });
    engineB.setMode('sync', { maxBudgetOu: 500000 });
    await engineA.pull();
    await engineB.pull();

    const unicodeSeed = 'epoch 1 message Δ 甲 🔐 before rotation';
    engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: unicodeSeed });
    await engineA.flush();
    assert.equal(engineA.getStatus().spent_ou, 10000);

    const quotedBody = 'Δ甲 ' + '"'.repeat(6800);
    const writesBeforeCapped = host.writes.length;
    engineA.captureMessage({ role: 'agent', from: 'claude', to: 'owner', text: quotedBody });
    await engineA.flush();
    assert.equal(engineA.getStatus().paused, true, 'pauses when quoted blob + page rotation exceeds cap');
    assert.match(engineA.getStatus().pause_reason, /cap reached/);
    assert.equal(host.writes.length, writesBeforeCapped, 'zero writes submitted when over budget');

    engineA.setBudgetCap(500000, { resume: true });
    await engineA.flush();
    assert.equal(engineA.getStatus().queued, 0, 'long quoted message synced cleanly after cap increase');
    const head1 = await clientA.getContext(chatHeadSlot('initial'));
    const headDoc1 = JSON.parse(head1.body);
    assert.ok(headDoc1.prev && headDoc1.prev.startsWith('chat/sync/v1/page/'), 'page rotated cleanly before long message');
    assert.equal(headDoc1.messages[0].text, quotedBody, 'lossless Unicode and 6800 quotes preserved');

    const readsBeforeB = host.reads.length;
    await engineB.pull();
    const bReads = host.reads.slice(readsBeforeB);
    assert.equal(
      engineB.getVisibleCommittedMessages().length,
      1,
      'second device loads latest head first without fetching sealed page'
    );
    assert.ok(bReads.length <= 4, 'bounded initial pull reads');
    const olderRes = await engineB.loadOlderPage();
    assert.equal(olderRes.ok, true);
    assert.equal(olderRes.messages[0].text, unicodeSeed, 'lazy page load recovers epoch 1 message');

    clientA.password = 'rotate-pass-5678';
    await clientA.rotateKeyEpoch({ password: 'rotate-pass-5678' });
    assert.equal(clientA.keyEpoch, 2);
    engineA.captureMessage({ role: 'user', from: 'owner', to: 'codex', text: 'epoch 2 turn before rollover' });
    await engineA.flush();

    const mView = t.mock.method(Rpc.prototype, 'viewJson', async (cid, method, args) => clientA.rpc.viewJson(cid, method, args));
    const mCall = t.mock.method(Rpc.prototype, 'call', async (method, params) => clientA.rpc.call(method, params));
    const mFee = t.mock.method(Rpc.prototype, 'resolveFee', async () => 10000);
    const mDeploy = t.mock.method(Signer.prototype, 'deployWasmCircle', async () => clientA.signer.deployWasmCircle());
    const mCircle = t.mock.method(Signer.prototype, 'circleCall', async function (cid, method, args, ou, ws, onSub, sopts) {
      return clientA.signer.circleCall(cid, method, args, ou, ws, onSub, sopts);
    });

    const roll = await clientA.rollover(WASM_BYTES);
    assert.ok(roll.next_circle && roll.next_circle !== circle1);
    const circle2 = roll.next_circle;

    const reopened = await AgentCloudClient.unlock({
      rpcUrl: clientA.rpc.url,
      network: 'devnet',
      circleId: circle1,
      password: 'rotate-pass-5678',
      handle: 'owner'
    });
    assert.equal(reopened.circleId, circle2, 'unlock follows linked circle from circle1 to circle2');
    const childHead = await reopened.getContext(chatHeadSlot('initial'));
    assert.ok(childHead, 'rollover carried active chat sync head into child circle');
    const parsedChildHead = JSON.parse(childHead.body);
    assert.equal(parsedChildHead.prev_circle, circle1, 'child head preserves prev_circle pointer to parent page');

    const homeC2 = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-c2-'));
    const engineC2 = createChatSyncEngine({
      client: reopened,
      network: 'devnet',
      stateDir: homeC2,
      quietMs: 60000,
      maxWaitMs: 60000,
      activePollMs: 60000
    });
    engineC2.setMode('sync', { maxBudgetOu: 200000 });
    await engineC2.pull();
    assert.deepEqual(
      engineC2.getVisibleCommittedMessages().map(m => m.text),
      ['epoch 2 turn before rollover'],
      'child circle opens with carried epoch 2 head'
    );
    const page2 = await engineC2.loadOlderPage();
    assert.equal(page2.ok, true, 'first lazy page read follows workspaceHistory across rollover');
    assert.equal(page2.messages[0].text, quotedBody, 'lossless quoted blob page readable across rollover');
    const page1 = await engineC2.loadOlderPage();
    assert.equal(page1.ok, true, 'second lazy page read walks back to epoch 1 page');
    assert.equal(page1.messages[0].text, unicodeSeed, 'epoch 1 message readable across key rotation and linked circle');
    assert.equal(
      engineC2.getVisibleCommittedMessages().length,
      3,
      'complete 3-message history reconstructed across rollover and key rotation'
    );
    engineC2.stop();
    fs.rmSync(homeC2, { recursive: true, force: true });

    const parentClient = reopened;
    reopened.rpc = clientA.rpc;
    reopened.signer = clientA.signer;

    const syntheticMarkers = [
      'MARKER_AT_LOCAL_9911',
      'MARKER_LOCAL_ONLY_9922',
      'MARKER_DIR_USER_9933',
      'MARKER_DIR_REPLY_9944',
      '/Users/synthetic/private/MARKER_PATH_9955.txt',
      'sk-proj-MARKER_CRED_9966abcdefghijklmnop',
      'V2:MARKER_VAULT_9977abcdefghijklmnopqrstuvwxyz',
      'octra_circle_auth_v1|MARKER_SIGN_9988',
      'MARKER_ERROR_9999',
      'MARKER_DRAFT_0000'
    ];
    const writesBeforeExcl = host.writes.length;
    const capLocal = engineA.captureMessage({ role: 'user', from: 'owner', to: 'local', text: syntheticMarkers[0] });
    const capLocalOnly = engineA.captureMessage({
      role: 'user',
      from: 'owner',
      to: 'claude',
      visibility: 'local-only',
      text: syntheticMarkers[1]
    });
    const capDirUser = engineA.captureMessage({
      role: 'user',
      from: 'owner',
      to: 'claude',
      fileDerived: true,
      text: syntheticMarkers[2]
    });
    const capDirReply = engineA.captureMessage({
      role: 'agent',
      from: 'claude',
      to: 'owner',
      replyTo: capDirUser.id,
      text: syntheticMarkers[3]
    });
    const capPath = engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: syntheticMarkers[4] });
    const capCred = engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: syntheticMarkers[5] });
    const capVault = engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: syntheticMarkers[6] });
    const capSign = engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: syntheticMarkers[7] });
    const capErr = engineA.captureMessage({
      role: 'agent',
      from: 'claude',
      to: 'owner',
      source: 'error',
      text: syntheticMarkers[8]
    });
    for (const c of [capLocal, capLocalOnly, capDirUser, capDirReply, capPath, capCred, capVault, capSign, capErr]) {
      assert.equal(c.queued, false, `excluded turn should not queue: ${c.reason}`);
    }
    assert.equal(host.writes.length, writesBeforeExcl, 'no outbound write for excluded turns');

    const outboundBlob = JSON.stringify(host.writes);
    const decryptedHead = (await clientA.getContext(chatHeadSlot('initial'))).body;
    const diskRaw = fs.readFileSync(chatSyncStorePath(engineA.scopeId, homeA), 'utf8');
    await engineB.pull();
    const providerFeedB = [
      ...engineB.getVisibleFeedEntries(),
      { kind: 'you / local', text: syntheticMarkers[0], localOnly: true },
      { kind: 'you / claude code', text: syntheticMarkers[1], localOnly: true },
      { kind: 'error', text: syntheticMarkers[8] }
    ];
    const providerCtx = formatRecentChatBlock(providerFeedB, { includeLocal: false });
    const gitOut = await checkoutFiles(parentClient);
    const searchOut = await searchRecords(parentClient, { query: 'MARKER_', history: true });
    const listedCtx = await parentClient.listContexts({ includeArchived: true });

    for (const marker of syntheticMarkers) {
      assert.equal(outboundBlob.includes(marker), false, `marker leaked to outbound RPC: ${marker}`);
      assert.equal(decryptedHead.includes(marker), false, `marker leaked to decrypted head: ${marker}`);
      assert.equal(diskRaw.includes(marker), false, `marker leaked to disk cache: ${marker}`);
      assert.equal(providerCtx.includes(marker), false, `marker leaked to cloud provider input: ${marker}`);
      assert.equal(JSON.stringify(gitOut).includes(marker), false, `marker leaked to git export: ${marker}`);
      assert.equal(JSON.stringify(searchOut).includes(marker), false, `marker leaked to search export: ${marker}`);
    }
    assert.equal(
      listedCtx.contexts.some(c => isChatSyncSlot(c.slot)),
      false,
      'chat/sync slots excluded from listContexts even with includeArchived'
    );

    const sockPath = path.join(homeA, 'guard.sock');
    const srv = await startSessionServer(parentClient, { sockPath, ttlSec: 60, writePid: false });
    try {
      const headRec = await parentClient.getContext(chatHeadSlot('initial'));
      await assert.rejects(() => sessionCall('ctx_get', { slot: chatHeadSlot('initial') }, sockPath), /reserved for chat sync/);
      await assert.rejects(() => sessionCall('ctx_get', { slot: String(headRec.cid) }, sockPath), /reserved for chat sync/);
      await assert.rejects(
        () => sessionCall('ctx_put', { slot: chatHeadSlot('initial'), body: '{}' }, sockPath),
        /reserved for chat sync/
      );
      await assert.rejects(() => executeIntent(parentClient, `remember ${chatHeadSlot('initial')}: nope`), /reserved/);
    } finally {
      await srv.close();
    }

    mView.mock.restore();
    mCall.mock.restore();
    mFee.mock.restore();
    mDeploy.mock.restore();
    mCircle.mock.restore();

    const submitOrder = [];
    const nonces = [];
    let releaseChatReceipt = null;
    const chatReceiptWait = new Promise(r => {
      releaseChatReceipt = r;
    });
    let releaseFirstSubmit = null;
    const firstSubmitGate = new Promise(r => {
      releaseFirstSubmit = r;
    });
    let firstSubmitEntered = null;
    const firstSubmitReady = new Promise(r => {
      firstSubmitEntered = r;
    });
    const mockRpc = new Rpc('https://offline.invalid/rpc', 'devnet');
    let chainNonce = 0;
    let firstChatHash = '';
    mockRpc.call = async (method, params = []) => {
      if (method === 'octra_runtimeVersion') return { result: { spec_version: 1, chain_id: 'octra-devnet-9871-cluster' } };
      if (method === 'octra_balance') return { result: { nonce: chainNonce, pending_nonce: chainNonce, balance_raw: 1000000 } };
      if (method === 'octra_status') return { result: { current_epoch: 100 } };
      if (method === 'octra_submit') {
        const tx = params[0];
        const label = tx.message || 'tx';
        if (label === 'chat-low-1') {
          firstSubmitEntered();
          await firstSubmitGate;
        }
        nonces.push(tx.nonce);
        submitOrder.push(label);
        chainNonce = Math.max(chainNonce, tx.nonce);
        const hash = octraTxHash(tx);
        return { result: { tx_hash: hash } };
      }
      if (method === 'octra_transaction') {
        const h = params[0];
        if (h === firstChatHash) await chatReceiptWait;
        return { result: { status: 'confirmed', epoch: 101 } };
      }
      if (method === 'contract_receipt') {
        const h = params[0];
        if (h === firstChatHash) await chatReceiptWait;
        return { result: { success: true, return_value: 'ok', epoch: 101 } };
      }
      return { result: null };
    };
    const realSigner = new Signer(mockRpc, owner);
    const slowLow = realSigner.submit(
      circle1,
      0,
      10000,
      'standard',
      null,
      'chat-low-1',
      null,
      true,
      null,
      ({ tx_hash }) => {
        firstChatHash = tx_hash;
      },
      { priority: 'low' }
    );
    await firstSubmitReady;
    const low2 = realSigner.submit(circle1, 0, 10000, 'standard', null, 'chat-low-2', null, true, null, null, {
      priority: 'low'
    });
    const highWallet = realSigner.submit(
      owner.address,
      1000,
      10000,
      'standard',
      null,
      'owner-wallet-high',
      null,
      true,
      null,
      null,
      { priority: 'high' }
    );
    await new Promise(r => setTimeout(r, 10));
    releaseFirstSubmit();
    const highRes = await highWallet;
    assert.equal(highRes.ok, true, 'owner wallet action finishes immediately without waiting for chat finality');
    releaseChatReceipt();
    await Promise.all([slowLow, low2]);
    assert.deepEqual(nonces, [1, 2, 3], 'strict monotonic nonces with zero reuse');
    assert.deepEqual(
      submitOrder,
      ['chat-low-1', 'owner-wallet-high', 'chat-low-2'],
      'high-priority owner action preempts queued low-priority chat sync'
    );

    const journalFail = await realSigner.submit(
      circle1,
      0,
      10000,
      'standard',
      null,
      'journal-err',
      null,
      true,
      null,
      () => {
        throw new Error('disk full');
      },
      { priority: 'low', strictJournal: true }
    );
    assert.equal(journalFail.ok, false);
    assert.equal(journalFail.stage, 'journal');
    assert.match(journalFail.journal_error, /disk full/);

    engineA.setMode('memory-only');
    assert.equal(fs.existsSync(chatSyncStorePath(engineA.scopeId, homeA)), false, 'memory-only deletes encrypted disk cache');
    const memCap = engineA.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'never written to disk' });
    assert.equal(memCap.queued, false);
    assert.equal(fs.existsSync(chatSyncStorePath(engineA.scopeId, homeA)), false);

    t.diagnostic(`row4 verified: nonces=${JSON.stringify(nonces)}, submit_order=${JSON.stringify(submitOrder)}`);
  } finally {
    engineA.stop();
    engineB.stop();
    fs.rmSync(homeA, { recursive: true, force: true });
    fs.rmSync(homeB, { recursive: true, force: true });
  }
});

test('row 5: desktop and expanded chat at 80x24 and wide stay stable during live sync arrival with lowercase compliance and CLI commands', () => {
  const acronyms = new Set([
    'OCT',
    'ETH',
    'SOL',
    'BTC',
    'RPC',
    'MCP',
    'CLI',
    'PVAC',
    'EVM',
    'VPS',
    'URL',
    'ID',
    'IDs',
    'JSON',
    'ASCII',
    'HTTPS',
    'HTTP',
    'API',
    'SDK',
    'SSH',
    'RAM',
    'TTL',
    'CAS',
    'WASM',
    'E2E3',
    'PW1',
    'V2',
    'AES',
    'GCM',
    'OU',
    'ENS',
    'SNS',
    'ERC-20',
    'SPL',
    'LM',
    'MLX',
    'AI',
    'OS',
    'UI',
    'TUI',
    'PR',
    'OK',
    'NO',
    'CSV',
    'UTC',
    'SHA-1',
    'SHA-256',
    'MiB',
    'KiB',
    'KB',
    'MB',
    'GB',
    'FYI',
    'FYIs',
    'Tx',
    'wOCT',
    'USDC',
    'USDT',
    'ETH/SOL',
    'OCT/ETH/SOL',
    'OpenAI',
    'Markdown',
    'GitHub',
    'Git',
    'macOS',
    'Linux',
    'Windows',
    'Claude',
    'Codex',
    'Kimi',
    'Antigravity',
    'Ollama',
    'Solana',
    'Ethereum',
    'Bitcoin',
    'Base',
    'Arbitrum',
    'Sepolia',
    'Octra'
  ]);
  const stray = text => {
    const stripped = plain(text)
      .replace(/\boct[1-9A-HJ-NP-Za-km-z]{20,}\b/g, '')
      .replace(/\b0x[0-9a-fA-F]+\b/g, '')
      .replace(/\bSo1ana[0-9A-Za-z…]+\b/g, '')
      .replace(/\b445yTAAk[0-9A-Za-z…]+\b/g, '')
      .replace(/https?:\/\/\S+/g, '')
      .replace(/\boctra_[a-zA-Z0-9_]+\b/g, '')
      .replace(/[A-Za-z0-9]+…[A-Za-z0-9]+/g, '');
    const hits = stripped.match(/\b[A-Za-z]*[A-Z][a-z][A-Za-z]*\b/g) || [];
    return [...new Set(hits.filter(w => !acronyms.has(w)))];
  };

  const t = theme({ NO_COLOR: '1' }, true, true);
  const app = demoWorkspace('0.6.4');
  app.activeAgent = 'codex';
  app.input.text = 'draft in progress';
  app.input.pos = 5;
  app.chatScroll = 4;

  const badges = ['this device', 'queued · 2', 'syncing', 'synced', 'paused'];
  for (const badge of badges) {
    app.chatSyncStatus = {
      mode: badge === 'this device' ? 'device' : 'sync',
      badge,
      queued: badge.includes('2') ? 2 : 0,
      paused: badge === 'paused'
    };
    for (const showOverview of [true, false]) {
      app.showOverview = showOverview;
      for (const [w, h] of [
        [80, 24],
        [160, 36],
        [245, 70]
      ]) {
        const lines = frame(app, t, w, h);
        assert.equal(lines.length, h, `height mismatch ${w}x${h}`);
        const text = lines.map(plain).join('\n').replaceAll('\x00', '');
        assert.deepEqual(stray(text), [], `stray uppercase for badge=${badge} overview=${showOverview} ${w}x${h}`);
        assert.ok(text.includes('draft in progress'), `draft preserved at ${w}x${h}`);
      }
    }
  }

  const beforeDraft = app.input.text;
  const beforeCursor = app.input.pos;
  const beforeAgent = app.activeAgent;
  const beforeScroll = app.chatScroll;
  const incoming = feedEntryFromSyncMessage(
    { id: 'msg_remote_1', role: 'agent', from: 'claude', to: 'owner', text: 'remote synced update' },
    { remote: true }
  );
  app.feed.push(incoming);
  if (app.chatScroll > 0) app.chatScroll += 1;
  assert.equal(app.input.text, beforeDraft, 'incoming sync preserves draft');
  assert.equal(app.input.pos, beforeCursor, 'incoming sync preserves cursor');
  assert.equal(app.activeAgent, beforeAgent, 'incoming sync preserves active agent');
  assert.equal(app.chatScroll, beforeScroll + 1, 'incoming sync preserves scroll anchor');
  const preview = chatPreview(app);
  assert.match(preview.fields.flat().join(' '), /@codex/);
  assert.match(preview.fields.flat().join(' '), /1 message from chat/);
  assert.match(formatRecentChatBlock(app.feed, { includeLocal: false }), /remote synced update/);

  const tmpCli = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-cli-'));
  try {
    const circleId = generateWallet().address;
    const owner = generateWallet().address;
    const env = { ...process.env, HOME: tmpCli, OCTRA_HOME: tmpCli, OCTRA_CLOUD_HOME: tmpCli, TERM: 'dumb', PATH: '' };
    fs.writeFileSync(
      path.join(tmpCli, 'config.json'),
      JSON.stringify({ network: 'devnet', circle_id: circleId, owner, handle: 'owner' }, null, 2)
    );

    const runCli = args => {
      const res = spawnSync(process.execPath, [CLI_PATH, ...args], { env, encoding: 'utf8', timeout: 5000 });
      return res;
    };

    const st0 = runCli(['chat', 'sync', 'status', '--json']);
    assert.equal(st0.status, 0, st0.stderr);
    assert.equal(JSON.parse(st0.stdout).mode, 'device');

    const noConsent = runCli(['chat', 'sync', 'enable', '--json']);
    assert.notEqual(noConsent.status, 0, 'non-interactive enable requires --yes');

    const en = runCli(['chat', 'sync', 'enable', '--cap', '0.08', '--yes', '--json']);
    assert.equal(en.status, 0, en.stderr);
    const enJson = JSON.parse(en.stdout);
    assert.equal(enJson.mode, 'sync');
    assert.equal(enJson.max_budget_ou, 80000);

    const ps = runCli(['chat', 'sync', 'pause', '--json']);
    assert.equal(ps.status, 0, ps.stderr);
    assert.equal(JSON.parse(ps.stdout).paused, true);

    const rs = runCli(['chat', 'sync', 'resume', '--json']);
    assert.equal(rs.status, 0, rs.stderr);
    assert.equal(JSON.parse(rs.stdout).paused, false);

    const clr = runCli(['clear', '--json']);
    assert.equal(clr.status, 0, clr.stderr);
    const polAfterClear = loadChatSyncPolicy({ network: 'devnet', circleId, owner }, tmpCli);
    assert.ok(polAfterClear.cli_cleared_at, 'octra clear marks cli_cleared_at in policy');

    const ctxBlocked = runCli(['ctx', 'get', 'chat/sync/v1/initial/head', '--json']);
    assert.notEqual(ctxBlocked.status, 0, 'octra ctx get rejects reserved chat/sync slot');
    assert.match(ctxBlocked.stderr, /managed by \/chat sync/);

    const memOnly = runCli(['chat', 'sync', 'memory-only', '--json']);
    assert.equal(memOnly.status, 0, memOnly.stderr);
    assert.equal(JSON.parse(memOnly.stdout).mode, 'memory-only');

    clearChatHistory(circleId);
    void saveWorkspaceConfig;
  } finally {
    fs.rmSync(tmpCli, { recursive: true, force: true });
  }
});

test('row 6: two active writers sharing one local state dir serialize via exclusive lock and reap stale locks cleanly', async () => {
  const sharedHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sync-shared-dir-'));
  const host = new MultiCircleHost();
  const owner = generateWallet();
  const circleId = generateWallet().address;
  const { bundle } = await host.initCircle(circleId, owner, 'lock-pass-1234');

  const client1 = host.makeClient(circleId, owner, bundle);
  const client2 = host.makeClient(circleId, owner, bundle);

  const writer1 = createChatSyncEngine({
    client: client1,
    network: 'devnet',
    stateDir: sharedHome,
    quietMs: 60000,
    maxWaitMs: 60000,
    activePollMs: 60000
  });
  writer1.setMode('sync', { maxBudgetOu: 200000 });
  await writer1.pull();

  const lockFile = chatSyncLockPath(writer1.scopeId, sharedHome);
  assert.equal(fs.existsSync(lockFile), true, 'writer 1 holds exclusive lock file');
  assert.equal(fs.statSync(lockFile).mode & 0o777, 0o600, 'lock file is owner-only 0600');

  const writer2 = createChatSyncEngine({
    client: client2,
    network: 'devnet',
    stateDir: sharedHome,
    quietMs: 60000,
    maxWaitMs: 60000,
    activePollMs: 60000
  });
  try {
    const st2 = writer2.getStatus();
    assert.equal(st2.writer_locked, true, 'second writer detects live lock in shared state dir');
    assert.equal(st2.badge, 'paused', 'second writer badge shows paused');
    assert.match(st2.pause_reason, /owns chat sync in this directory/);

    const writesBefore = host.writes.length;
    const cap2 = writer2.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'blocked in second window' });
    assert.equal(cap2.queued, false, 'second writer refuses to overwrite primary queue');
    await writer2.flush();
    assert.equal(host.writes.length, writesBefore, 'second writer submits zero writes while locked');

    const cap1 = writer1.captureMessage({ role: 'user', from: 'owner', to: 'claude', text: 'primary writer succeeds cleanly' });
    assert.equal(cap1.queued, true, 'primary writer remains completely undisturbed');
    await writer1.flush();
    assert.equal(host.writes.length, writesBefore + 1);

    const pull2 = await writer2.pull();
    assert.equal(pull2.ok, true, 'second writer still reads remotely without clobbering disk cache');
    assert.deepEqual(
      writer2.getVisibleCommittedMessages().map(m => m.text),
      ['primary writer succeeds cleanly']
    );

    writer1.stop();
    assert.equal(fs.existsSync(lockFile), false, 'writer 1 releases lock cleanly on stop');

    const resumed2 = writer2.resume();
    assert.equal(resumed2.writer_locked, false, 'writer 2 acquires lock once writer 1 exits');
    const cap2After = writer2.captureMessage({
      role: 'user',
      from: 'owner',
      to: 'codex',
      text: 'second writer takes over cleanly'
    });
    assert.equal(cap2After.queued, true);
    await writer2.flush();
    assert.deepEqual(
      writer2.getVisibleCommittedMessages().map(m => m.text),
      ['primary writer succeeds cleanly', 'second writer takes over cleanly']
    );
    writer2.stop();

    fs.writeFileSync(lockFile, JSON.stringify({ pid: 999999, instance_id: 'inst_dead', started_at: new Date().toISOString() }), {
      mode: 0o600
    });
    const writer3 = createChatSyncEngine({
      client: client1,
      network: 'devnet',
      stateDir: sharedHome,
      quietMs: 60000,
      maxWaitMs: 60000,
      activePollMs: 60000
    });
    try {
      assert.equal(writer3.getStatus().writer_locked, false, 'dead PID stale lock is reaped automatically');
      await writer3.pull();
      assert.equal(writer3.getVisibleCommittedMessages().length, 2);
    } finally {
      writer3.stop();
    }
  } finally {
    writer1.stop();
    writer2.stop();
    fs.rmSync(sharedHome, { recursive: true, force: true });
  }
});

test('a read-only Home poll cannot replace the first outbox after its writer exits', async () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-chat-owner-'));
  const client = {
    circleId: generateWallet().address,
    signer: { address: generateWallet().address },
    slotKey: generateEpochBundle().slotKey,
    getContext: async () => null
  };
  const sessions = [];
  function open() {
    const engine = createChatSyncEngine({ client, network: 'devnet', stateDir, quietMs: 60000 });
    sessions.push(engine);
    return engine;
  }
  try {
    const primary = open();
    primary.setMode('sync', { maxBudgetOu: 20000 });
    await primary.pull();
    const reader = open();
    await reader.pull();
    assert.equal(reader.getStatus().writer_locked, true);
    const sent = primary.captureMessage({ to: 'codex', text: 'queued in the first terminal' });
    assert.equal(sent.queued, true);
    primary.stop();
    await reader.pull();
    assert.equal(reader.getStatus().writer_locked, true, 'a poll cannot silently take over');
    reader.resume();
    assert.deepEqual(
      reader.getVisibleFeedEntries().map(m => m.id),
      [sent.id]
    );
    reader.stop();
    const restored = open();
    assert.equal(restored.getStatus().writer_locked, false);
    assert.deepEqual(
      restored.getVisibleFeedEntries().map(m => m.id),
      [sent.id]
    );
  } finally {
    for (const session of sessions) session.stop();
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('compact Home keeps the sync state visible with a long recipient name', () => {
  const t = theme({ TERM: 'xterm-256color', NO_COLOR: '1' }, true, true);
  const app = demoWorkspace();
  app.activeAgent = 'agy';
  app.feed = [{ kind: 'codex', text: 'ready for review' }];
  for (const [w, h] of [
    [50, 16],
    [64, 18],
    [80, 24],
    [121, 32]
  ]) {
    for (const overview of [true, false]) {
      app.showOverview = overview;
      for (const badge of ['queued · 2', 'paused', 'syncing', 'synced']) {
        app.chatSyncStatus = { mode: 'sync', badge };
        const text = frame(app, t, w, h).map(plain).join('\n');
        assert.ok(text.includes(badge.split(' ')[0]), `missing ${badge} at ${w}x${h}`);
      }
    }
  }
});
