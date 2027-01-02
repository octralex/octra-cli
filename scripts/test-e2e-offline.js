#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mockPinnedHttp } from './mock-http.js';
import { installFastOfflineScrypt } from './mock-scrypt.js';
installFastOfflineScrypt();
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildCloudBriefing } from '../lib/agents.js';
import { AgentCloudClient, splitUtf8ByByteBudget } from '../lib/client.js';
import {
  computeDomainHash,
  computeReadHash,
  resourceComputeCertificateHash,
  resourceComputeInputHash,
  resourceComputeIntentHash,
  resourceComputeRequestHash,
  resourceComputeSelectionHash,
  resourceComputeValidatorSetHash,
  resourceComputeVoteHash,
  resourceComputeVoteId,
  runResourceCompute
} from '../lib/compute.js';
import { keccak256, signSolanaWireTx } from '../lib/chains.js';
import {
  createVaultV2,
  encryptE2E3,
  generateEpochBundle,
  generatePassphrase,
  generateWallet,
  pkcs8FromRawEd25519,
  recordAad,
  sha256Hex,
  verifyEd25519
} from '../lib/crypto.js';
import { resolveNetwork } from '../lib/networks.js';
import { Rpc, Signer, checkSigningNetwork, checkFee } from '../lib/rpc.js';
import { ownerSessionToken } from '../lib/session.js';
import { addSecretEnvironment, childEnvironment } from '../lib/process-env.js';
import { validateCronExpr } from '../lib/routines.js';
import { offchainMessage } from '../lib/chains.js';
import { prepareChainTxProposal, signAndBroadcastChainTx } from '../lib/wallets.js';
import { loadLocalConfig, pingSession, sessionCall, startSessionServer } from '../lib/session.js';
import { runSetupWizard } from '../lib/wizard.js';

const TEST_E2E_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-e2e-suite-'));
process.env.OCTRA_HOME = TEST_E2E_HOME;
process.env.OCTRA_CLOUD_HOME = TEST_E2E_HOME;
process.on('exit', () => {
  try {
    fs.rmSync(TEST_E2E_HOME, { recursive: true, force: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') process.emitWarning(err);
  }
});

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_BYTES = fs.readFileSync(path.join(ROOT, 'dist', 'agent-cloud.wasm'));
const WASM_MOD = new WebAssembly.Module(WASM_BYTES);

const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function mkAddr(seed) {
  let n = BigInt(seed) + 1n;
  let out = '';
  for (let i = 0; i < 44; i++) {
    out += B58[Number((n * 31n + BigInt(i * 17 + 7)) % 58n)];
    n = (n * 1103515245n + 12345n) & 0xffffffffffffffffn;
  }
  return 'oct' + out;
}

const OWNER_WALLET = generateWallet();
const OWNER = OWNER_WALLET.address;
const CHILD = mkAddr(999);
const SALT1 = '0123456789abcdef0123456789abcdef';
const PW1 = 'PW1:' + 'A'.repeat(64);
const ct = (ep, ch = 'X') => `E2E3:${ep}:` + ch.repeat(48);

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

class MockHost {
  constructor() {
    this.kv = new Map();
    this.epoch = 1000;
    this.spawnReturn = CHILD;
  }

  run(isView, caller, method, params = []) {
    const kvSnap = new Map(this.kv);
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
            JSON.parse(req.params[0].val);
            const out = encodeRes(4, self.spawnReturn);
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
    if (code !== 0) this.kv = kvSnap;
    return { code, value: decodeRes(resp) };
  }

  update(caller, method, params = []) {
    const res = this.run(false, caller, method, params);
    if (method === 'init' && res.code === 0) this.vaultReader = caller;
    return res;
  }
  viewJson(method, params = []) {
    const r = this.run(true, ['get_secret', 'get_secrets'].includes(method) ? this.vaultReader : '', method, params);
    assert.equal(r.code, 0, `${method} failed with ${r.code}`);
    return JSON.parse(r.value);
  }
}

function offlineCloud() {
  const host = new MockHost();
  assert.equal(host.update(OWNER, 'init', [ct(1), SALT1, PW1]).code, 0);
  const bundle = generateEpochBundle();
  const client = new AgentCloudClient({
    rpcUrl: 'https://offline.invalid',
    circleId: CHILD,
    signer: null,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey
  });
  client.rpc = { viewJson: async (_, method, args) => host.viewJson(method, args) };
  client.signer = {
    address: OWNER,
    privB64: OWNER_WALLET.private_key,
    pubB64: OWNER_WALLET.public_key,
    async circleCall(_, method, args) {
      const r = host.update(OWNER, method, args);
      return { ok: r.code === 0, receipt_return: r.value, epoch: host.epoch, receipt_error: `WASM ${r.code}` };
    }
  };
  return { client, host, bundle };
}

test('vault records require the owner signer and bind their revision, policy and kind', async () => {
  const { client, bundle } = offlineCloud();
  await client.putSecret({ name: 'synthetic/one', value: 'fixture', expectedRev: 0 });
  const raw = await client._fetchRawSecret('synthetic/one');
  assert.equal((await client.getSecret('synthetic/one')).value, 'fixture');
  assert.equal(client._decryptSecretMeta(raw).name, 'synthetic/one');
  for (const delta of [{ rev: raw.rev + 1 }, { policy: 1 }, { kind: 2 }]) {
    assert.throws(() => client._decryptSecretMeta({ ...raw, ...delta }), /unverified/);
  }
  const other = new AgentCloudClient({
    rpcUrl: client.rpcUrl,
    circleId: client.circleId,
    signer: generateWallet(),
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey
  });
  assert.throws(() => other._decryptSecretMeta(raw), /unverified/);
  await assert.rejects(client.getSecret('synthetic/one', { callerRole: 'agent' }), /denied/);
  await client.putSecret({ name: 'synthetic/one', value: 'second', expectedRev: 1 });
  assert.equal((await client.getSecret('synthetic/one')).rev, 2);
});

test('an owner session requires explicit authorization even without a supplied token', async t => {
  const { client } = offlineCloud();
  const socket = path.join(TEST_E2E_HOME, 'guard.sock');
  const server = await startSessionServer(client, { sockPath: socket });
  t.after(() => server.close());
  const ping = await pingSession(socket);
  assert.equal(ping.owner_token_required, true);
  assert.equal(ping.session_protocol, 4);
  assert.ok(server.ownerToken);
  assert.ok(!JSON.stringify([ping, server]).includes(server.ownerToken));
  const gated = {
    secret_get: { name: 'example' },
    member_add: { addr: generateWallet().address },
    wallet_create: { name: 'x', chain: 'evm' },
    wallet_import: { name: 'x', chain: 'evm', secretInput: '0x' + '11'.repeat(32) },
    wallet_approve: { id: 1 },
    wallet_reject: { id: 1 },
    withdraw: { to: OWNER, amount: '1' },
    secret_put: { name: 'example', value: 'test-only' },
    chat_clear: {},
    lock: {}
  };
  for (const [op, params] of Object.entries(gated)) {
    await assert.rejects(sessionCall(op, params, socket), /owner approval/);
  }
  const auth = { session_id: ping.session_id, owner_token: ownerSessionToken(client, ping) };
  const saved = await sessionCall('secret_put', { ...auth, name: 'example', value: 'test-only', expectedRev: 0 }, socket);
  assert.equal(saved.rev, 1);
  assert.equal((await sessionCall('secret_get', { ...auth, name: 'example' }, socket)).value, 'test-only');
  assert.ok((await sessionCall('lock', auth, socket)).locked);
  await new Promise(r => setTimeout(r, 55));
  assert.equal(await pingSession(socket), null);
  assert.equal(server.ownerToken, '');
});

test('signing checks the chosen RPC network, transaction format, domain and fee budget', () => {
  const main = { chain_id: 'octra-mainnet', tx_signing: { mode: 'opening', domain: 'octra-mainnet' } };
  const dev = { chain_id: 'octra-devnet-9871-cluster' };
  checkSigningNetwork(main, 'mainnet');
  checkSigningNetwork(dev, 'devnet');
  assert.throws(() => checkSigningNetwork(dev, 'mainnet'), /network/);
  assert.throws(() => checkSigningNetwork(main, 'devnet'), /network/);
  assert.throws(() => checkSigningNetwork({ chain_id: main.chain_id }, 'mainnet'), /signing mode/);
  assert.throws(() => checkSigningNetwork({ ...main, tx_signing: { mode: 'opening', domain: 'other' } }, 'mainnet'), /domain/);
  assert.equal(checkFee('standard', 1125), '1125');
  assert.equal(checkFee('deploy_circle', 500000), '500000');
  for (const ou of [null, -1, 0, '1.2', '50001']) assert.throws(() => checkFee('circle_call', ou), /fee/);
  assert.throws(() => checkFee('circle_program_update', 1000001), /fee/);
  assert.equal(resolveNetwork({ rpcUrl: 'https://offline.invalid/devnet' }).id, 'custom');
});

test('messages carry their domain and opaque Solana transfers are unavailable', async () => {
  const text = 'a short note';
  const message = offchainMessage('octra', text);
  assert.equal(message[0], 255);
  assert.notDeepEqual(message, offchainMessage('solana', text));
  assert.notDeepEqual(message, offchainMessage('octra-devnet', text));
  await assert.rejects(prepareChainTxProposal({ txB64: 'unavailable' }), /serialized transactions are disabled/);
  await assert.rejects(signAndBroadcastChainTx({ prepared: { tx_b64: 'unavailable' } }), /serialized transactions are disabled/);
});

test('child processes inherit no Octra credentials and only validated app variables', () => {
  const clean = childEnvironment({
    PATH: 'bin',
    OCTRA_OWNER_TOKEN: 'test',
    OCTRA_PASSWORD: 'test',
    OCTRA_CLOUD_PASSWORD: 'test'
  });
  assert.deepEqual(clean, { PATH: 'bin' });
  const record = { name: 'app', kind: 'env', policy: 'env-only', env: { APP_TOKEN: 'test' } };
  assert.equal(addSecretEnvironment(clean, record).APP_TOKEN, 'test');
  assert.throws(() => addSecretEnvironment(clean, { ...record, policy: 'owner-only' }), /env-only/);
  for (const key of ['PATH', 'NODE_OPTIONS', 'LD_PRELOAD', 'OCTRA_PASSWORD']) {
    assert.throws(() => addSecretEnvironment(clean, { ...record, env: { [key]: 'test' } }), /reserved/);
  }
  assert.equal(validateCronExpr('*/10  0-4 * * 1,3'), '*/10 0-4 * * 1,3');
  for (const expr of ['60 * * * *', '0 * * * 8', '*/0 * * * *', '* * * * *\n'])
    assert.throws(() => validateCronExpr(expr), /invalid/);
});

test('UTF-8 boundary chunking preserves emoji, CJK, and rejects corrupted digest on read', async () => {
  const chunks = splitUtf8ByByteBudget('x'.repeat(29999) + '🌍' + 'end', 30000);
  assert.equal(chunks.length, 2);
  assert.equal(chunks[0].length, 29999);
  assert.equal(chunks[1], '🌍end');

  const { client, bundle } = offlineCloud();
  for (const body of ['x'.repeat(29999) + '🌍' + 'end', '文'.repeat(15000)]) {
    await client.putContext({ slot: 'doc/multi', body, expectedRev: -1 });
    const got = await client.getContext('doc/multi');
    assert.equal(got.body, body);
    assert.equal(got.sha256, sha256Hex(body));
  }

  const realView = client.rpc.viewJson;
  client.rpc.viewJson = async (cid, method, args) => {
    if (method === 'get_blob') {
      const orig = await realView(cid, method, args);
      return { ...orig, payload: encryptE2E3(bundle.encKey, 1, 'tampered-body', recordAad(CHILD, 1, 'blob')) };
    }
    return realView(cid, method, args);
  };
  await assert.rejects(() => client.getContext('doc/multi'), /context integrity error/);
});

test('handoff timeline pagination, recipient filtering, large-page cursor coverage, numeric slots, and briefing result', async () => {
  const { client } = offlineCloud();
  const { hid } = await client.createHandoff({ title: 'Target', toAgent: 'agy' });
  for (let i = 1; i <= 51; i++) {
    await client.addHandoffNote(hid, { body: `note-${i}` });
  }
  const full = await client.getHandoff(hid, true);
  assert.equal(full.timeline.length, 51);
  assert.equal(full.timeline[50].body, 'note-51');

  for (let i = 0; i < 20; i++) {
    await client.createHandoff({ title: `Other ${i}`, toAgent: 'claude' });
  }
  const inbox = await client.listHandoffs({ status: 'open', toAgent: 'agy', limit: 10 });
  assert.deepEqual(
    inbox.handoffs.map(h => h.hid),
    [hid]
  );

  const { client: c2 } = offlineCloud();
  for (let i = 0; i < 6; i++) {
    await c2.createHandoff({ title: `Big ${i}`, body: 'x'.repeat(5000), toAgent: 'agy' });
  }
  const p1 = await c2.listHandoffs({ status: 'open', page: 1, limit: 5 });
  const p2 = await c2.listHandoffs({ status: 'open', page: 2, limit: 5 });
  assert.deepEqual(
    [...p1.handoffs, ...p2.handoffs].map(h => h.hid),
    [6, 5, 4, 3, 2, 1]
  );

  await c2.putContext({ slot: 'projects/alpha', body: 'first' });
  const numSlot = await c2.putContext({ slot: '1', body: 'numeric' });
  assert.equal((await c2.getContext(numSlot.cid)).body, 'numeric');
  assert.equal((await c2.getContext('1')).slot, '1');

  await c2.updateHandoffStatus(1, 'done', { summary: 'Passed build 99' });
  const doneH = await c2.getHandoff(1, true);
  const brief = buildCloudBriefing({ circleId: CHILD, agentId: 'agy', handoff: doneH });
  assert.ok(brief.includes('Passed build 99'));
});

test('rollover migrates 52 members, vaults, active contexts, handoffs, and secrets with parity verification', async t => {
  const parentId = mkAddr(998);
  const parent = new MockHost();
  const child = new MockHost();
  const circles = new Map([
    [parentId, parent],
    [CHILD, child]
  ]);
  const wasmBytes = WASM_BYTES;
  const rpcUrl = 'https://offline.invalid';

  t.mock.method(Rpc.prototype, 'call', async () => {
    throw new Error('unexpected external call');
  });
  t.mock.method(Rpc.prototype, 'circleInfo', async id => ({
    circle_id: id,
    privacy_class: 'public',
    browser_mode: 'gateway_allowed',
    resource_mode: 'public_resources'
  }));
  t.mock.method(Rpc.prototype, 'viewJson', async (id, method, args) => circles.get(id).viewJson(method, args));
  t.mock.method(Signer.prototype, 'deployWasmCircle', async () => ({ ok: true, circle_id: parentId }));
  t.mock.method(Signer.prototype, 'circleCall', async function (id, method, args) {
    const r = circles.get(id).update(this.address, method, args);
    return { ok: r.code === 0, receipt_return: r.value, receipt_error: `WASM ${r.code}` };
  });

  const password = generatePassphrase();
  const { client } = await AgentCloudClient.deployNew({
    rpcUrl,
    wallet: generateWallet(),
    password,
    wasmBytes,
    privacyClass: 'public'
  });
  for (let i = 0; i < 51; i++) await client.addMember({ addr: mkAddr(101 + i) });
  await client.putContext({ slot: 'review/rollover', body: 'Carry forward' });
  await client.putSecret({ name: 'ops/key', policy: 'owner-only', value: 'sec-val-123' });
  const { hid } = await client.createHandoff({ title: 'Active task', toAgent: 'agy' });
  await client.addHandoffNote(hid, { body: 'checkpoint before rollover' });

  const receipt = await client.rollover(wasmBytes);
  assert.equal(receipt.prev_circle, parentId);
  assert.equal(receipt.next_circle, CHILD);
  assert.equal(receipt.migrated_members, 52);
  assert.equal(receipt.migrated_contexts, 1);
  assert.equal(receipt.migrated_handoffs, 1);
  assert.equal(receipt.migrated_secrets, 1);

  const reopened = await AgentCloudClient.unlock({ rpcUrl, circleId: parentId, handle: 'owner', password });
  assert.equal(reopened.circleId, CHILD);
  assert.equal((await reopened.listAllMembers()).members.length, 52);
  assert.equal((await reopened.getContext('review/rollover')).body, 'Carry forward');
  assert.equal((await reopened.getSecret('ops/key', { callerRole: 'owner' })).value, 'sec-val-123');
  const migratedH = await reopened.getHandoff(1, true);
  assert.equal(migratedH.title, 'Active task');
  assert.equal(migratedH.timeline[0].body, 'checkpoint before rollover');
});

test('custom RPC preserves explicit mainnet label and wizard confirms deploy safely before persisting Circle ID and starter writes', async t => {
  const net = resolveNetwork({ network: 'mainnet', rpcUrl: 'https://rpc.example.invalid' });
  assert.equal(net.id, 'mainnet');
  assert.ok(!net.label.includes('Devnet'));
  assert.equal(net.rpc_url, 'https://rpc.example.invalid');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-wiz-'));
  const prevHome = process.env.OCTRA_HOME;
  const prevPath = process.env.PATH;
  const emptyBin = path.join(tmpHome, 'no-agents');
  fs.mkdirSync(emptyBin, { recursive: true });
  process.env.OCTRA_HOME = tmpHome;
  process.env.PATH = emptyBin;
  try {
    const cfgPath = path.join(tmpHome, 'config.json');
    const answers = ['2', '1', '', '', '1', '1', '1', '', '2', '', '2'];
    let idx = 0;
    t.mock.method(readline, 'createInterface', () => ({
      close() {},
      question(_, cb) {
        cb(answers[idx++] ?? '');
      }
    }));
    t.mock.method(console, 'log', () => {});
    t.mock.method(Rpc.prototype, 'call', async () => ({ result: { balance_raw: '3000000' } }));
    let starterAttempts = 0;
    t.mock.method(AgentCloudClient, 'deployNew', async () => ({
      circle_id: CHILD,
      privacy_class: 'scoped',
      vault_v2: createVaultV2(OWNER_WALLET, 'wizard-test-password-123'),
      client: {
        circleId: CHILD,
        network: 'devnet',
        rpcUrl: 'https://devnet.octrascan.io/rpc',
        privacyClass: 'scoped',
        signer: { address: OWNER },
        async putContext({ slot }) {
          starterAttempts++;
          if (slot === 'memory/decisions') throw new Error('second write boom');
        }
      }
    }));
    await runSetupWizard({ presetNetwork: 'devnet', forceRepl: true });
    assert.ok(starterAttempts >= 2);
    const savedCfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    assert.equal(savedCfg.circle_id, CHILD);
    assert.equal(savedCfg.setup_complete, true);
    const recFiles = fs.readdirSync(tmpHome).filter(f => f.endsWith('.octra.json'));
    assert.equal(recFiles.length, 1);
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    fs.rmSync(tmpHome, { recursive: true, force: true });
    assert.ok(typeof loadLocalConfig === 'function');
  }
});

test('rollover retries transient blob read, aborts on persistent blob failure, preserves claimed lease and watch-only wallets, and guards against concurrent edits', async t => {
  const parentId = mkAddr(996);
  const childId1 = mkAddr(995);
  const childId2 = mkAddr(994);
  const childId3 = mkAddr(993);
  const parent = new MockHost();
  const child1 = new MockHost();
  const child2 = new MockHost();
  const child3 = new MockHost();
  parent.spawnReturn = childId1;
  const circles = new Map([
    [parentId, parent],
    [childId1, child1],
    [childId2, child2],
    [childId3, child3]
  ]);
  const wasmBytes = WASM_BYTES;
  const rpcUrl = 'https://offline.invalid';

  let blobFailsRemaining = 0;
  let concurrentHook = null;

  t.mock.method(Rpc.prototype, 'call', async () => {
    throw new Error('unexpected external call');
  });
  t.mock.method(Rpc.prototype, 'circleInfo', async id => ({
    circle_id: id,
    privacy_class: 'public',
    browser_mode: 'gateway_allowed',
    resource_mode: 'public_resources'
  }));
  t.mock.method(Rpc.prototype, 'viewJson', async (id, method, args) => {
    if (id === parentId && method === 'get_blob' && blobFailsRemaining > 0) {
      blobFailsRemaining -= 1;
      throw new Error('transient blob read outage');
    }
    return circles.get(id).viewJson(method, args);
  });
  t.mock.method(Signer.prototype, 'deployWasmCircle', async () => ({ ok: true, circle_id: parentId }));
  t.mock.method(Signer.prototype, 'circleCall', async function (id, method, args) {
    if (id === parentId && method === 'seal_next' && concurrentHook) {
      const fn = concurrentHook;
      concurrentHook = null;
      await fn();
    }
    const r = circles.get(id).update(this.address, method, args);
    return { ok: r.code === 0, receipt_return: r.value, receipt_error: `WASM ${r.code}` };
  });

  const password = generatePassphrase();
  const wallet = generateWallet();
  const { client } = await AgentCloudClient.deployNew({ rpcUrl, wallet, password, wasmBytes, privacyClass: 'public' });
  const bigBody = 'M'.repeat(42000) + '🚀';
  await client.putContext({ slot: 'docs/big', body: bigBody });
  await client.putContext({ slot: 'docs/old', body: 'archived note', archive: true });
  await client.putSecret({
    name: '1',
    kind: 'wallet',
    chain: 'octra',
    address: mkAddr(145),
    value: '',
    description: 'watch-only'
  });
  const { hid } = await client.createHandoff({ title: 'Claimed work', toAgent: 'codex' });
  const claim = await client.claimHandoff(hid, { lease: 250, note: 'working on it' });
  await client.addHandoffNote(hid, { body: 'second note' });
  const doneH = await client.createHandoff({ title: 'Finished work', toAgent: 'claude' });
  await client.updateHandoffStatus(doneH.hid, 'done', { summary: 'shipped' });

  blobFailsRemaining = 10;
  await assert.rejects(() => client.rollover(wasmBytes), /transient blob read outage/);
  assert.equal(parent.viewJson('get_meta').archived, false);
  assert.equal(parent.viewJson('get_meta').read_only, false);

  blobFailsRemaining = 0;
  parent.spawnReturn = childId2;
  concurrentHook = async () => {
    parent.update(wallet.address, 'set_read_only', [0]);
    await client.putContext({ slot: 'docs/big', body: 'updated before seal', expectedRev: 1 });
  };
  await assert.rejects(() => client.rollover(wasmBytes), /stale revision|WASM 232/i);
  assert.equal(parent.viewJson('get_meta').archived, false);
  assert.equal((await client.getContext('docs/big')).body, 'updated before seal');

  await client.putContext({ slot: 'docs/big', body: bigBody, expectedRev: 2 });
  parent.spawnReturn = childId3;
  blobFailsRemaining = 1;
  const receipt = await client.rollover(wasmBytes);
  assert.equal(receipt.next_circle, childId3);
  assert.equal(receipt.migrated_contexts, 1);
  assert.equal(receipt.migrated_handoffs, 1);
  assert.equal(receipt.migrated_secrets, 1);

  const reopened = await AgentCloudClient.unlock({ rpcUrl, circleId: parentId, handle: 'owner', password });
  assert.equal(reopened.circleId, childId3);
  assert.equal((await reopened.getContext('docs/big')).body, bigBody);
  assert.equal(await reopened.getContext('docs/old'), null);
  const migratedH = await reopened.getHandoff(1, true);
  assert.equal(migratedH.status, 'claimed');
  assert.equal(migratedH.claimer, wallet.address);
  assert.equal(migratedH.lease_until, claim.lease_until);
  assert.equal(migratedH.timeline.length, 2);
  const wallets = await reopened.listWallets();
  assert.equal(wallets.wallets.length, 1);
  assert.equal(wallets.wallets[0].name, '1');
  assert.equal(wallets.wallets[0].address, mkAddr(145));
});

test('custom RPC network validation rejects mismatched, empty, or unreachable chain IDs before funding', async t => {
  for (const [reported, expectFunding] of [
    ['octra-mainnet', true],
    ['octra-devnet-9871-cluster', false],
    ['octra-staging', false],
    ['', false],
    [null, false]
  ]) {
    const stop = new Error('reached funding prompt');
    let reached = false;
    let q = 0;
    t.mock.method(readline, 'createInterface', () => ({
      close() {},
      question(_, cb) {
        cb(q++ === 0 ? '2' : '');
      }
    }));
    t.mock.method(console, 'log', line => {
      if (String(line).toLowerCase().includes('fund your octra wallet')) {
        reached = true;
        throw stop;
      }
    });
    const origWrite = fs.writeFileSync;
    t.mock.method(fs, 'writeFileSync', (file, ...rest) => {
      if (String(file).endsWith('.wallet.json')) return;
      return origWrite(file, ...rest);
    });
    t.mock.method(Rpc.prototype, 'runtimeVersion', async () => {
      if (reported === null) throw new Error('rpc unreachable');
      return { chain_id: reported };
    });
    let err = null;
    try {
      await runSetupWizard({ presetNetwork: 'mainnet', presetRpc: 'https://offline.invalid' });
    } catch (e) {
      err = e;
    }
    assert.equal(reached, expectFunding);
    if (expectFunding) assert.equal(err, stop);
    else assert.match(err?.message || '', /custom RPC endpoint/i);
  }
});

test('interrupted starter setup completes missing starter slot on ordinary CLI relaunch', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-resume-'));
  try {
    fs.writeFileSync(
      path.join(tmpHome, 'config.json'),
      JSON.stringify(
        {
          network: 'devnet',
          rpc_url: 'https://offline.invalid',
          circle_id: CHILD,
          cloud_name: 'Resume Cloud',
          handle: 'owner',
          owner: OWNER,
          setup_complete: false
        },
        null,
        2
      )
    );
    const script = `
      import path from 'node:path';
      import { AgentCloudClient } from './lib/client.js';
      import { loadLocalConfig } from './lib/session.js';
      globalThis.fetch = async () => { throw new Error('offline'); };
      const cfg = loadLocalConfig();
      AgentCloudClient.unlock = async () => ({
        circleId: cfg.circle_id,
        handle: cfg.handle,
        signer: { address: cfg.owner },
        async getContext(slot) { return slot === 'memory/charter' ? { slot } : null; },
        async putContext({ slot }) { console.log('SEEDED:' + slot); },
        getStatus() { throw new Error('OPENED_DASHBOARD'); }
      });
      process.argv = [process.execPath, path.resolve('cli/cloud.js')];
      await import('./cli/cloud.js');
    `;
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 6000,
      env: { HOME: tmpHome, OCTRA_CLOUD_HOME: tmpHome, PATH: process.env.PATH }
    });
    assert.match(res.stderr, /OPENED_DASHBOARD/);
    assert.ok(res.stdout.includes('SEEDED:memory/decisions'));
    assert.ok(!res.stdout.includes('SEEDED:memory/charter'));
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpHome, 'config.json'), 'utf8')).setup_complete, true);
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('rollover refuses source without write_seq and recovers from missed receipts or failed read-only transitions', async t => {
  const wasmBytes = WASM_BYTES;
  const rpcUrl = 'https://offline.invalid';

  async function setupPair(stripWriteSeq = false) {
    t.mock.restoreAll();
    const parentId = mkAddr(980);
    const childId = mkAddr(981);
    const parent = new MockHost();
    const child = new MockHost();
    parent.spawnReturn = childId;
    const hosts = new Map([
      [parentId, parent],
      [childId, child]
    ]);
    const hook = {};

    t.mock.method(Rpc.prototype, 'call', async () => {
      throw new Error('unexpected external call');
    });
    t.mock.method(Rpc.prototype, 'circleInfo', async id => ({
      circle_id: id,
      privacy_class: 'public',
      browser_mode: 'gateway_allowed',
      resource_mode: 'public_resources'
    }));
    t.mock.method(Rpc.prototype, 'viewJson', async (id, method, args) => {
      if (id === parentId && hook.beforeRead) hook.beforeRead(method);
      const out = hosts.get(id).viewJson(method, args);
      if (stripWriteSeq && id === parentId && method === 'get_meta') {
        const copy = { ...out };
        delete copy.write_seq;
        return copy;
      }
      return out;
    });
    t.mock.method(Signer.prototype, 'deployWasmCircle', async () => ({ ok: true, circle_id: parentId }));
    t.mock.method(Signer.prototype, 'circleCall', async function (id, method, args) {
      if (hook.rejectOnce?.(id, method, args)) {
        delete hook.rejectOnce;
        return { ok: false, state: 'failed', receipt_error: 'transient write error' };
      }
      const r = hosts.get(id).update(this.address, method, args);
      if (r.code === 0 && hook.missReceipt?.(id, method, args)) {
        delete hook.missReceipt;
        return { ok: false, state: 'unknown', receipt_error: 'receipt unavailable' };
      }
      return { ok: r.code === 0, receipt_return: r.value, receipt_error: `${method} WASM ${r.code}` };
    });

    const password = generatePassphrase();
    const { client } = await AgentCloudClient.deployNew({
      rpcUrl,
      wallet: generateWallet(),
      password,
      wasmBytes,
      privacyClass: 'public'
    });
    await client.putContext({ slot: 'docs/state', body: 'kept' });
    const reopen = () => AgentCloudClient.unlock({ rpcUrl, circleId: parentId, password, handle: 'owner' });
    return { client, parentId, childId, parent, child, hook, reopen };
  }

  {
    const { client, parent } = await setupPair(true);
    await assert.rejects(() => client.rollover(wasmBytes), /write_seq|upgrade|unsupported/i);
    assert.equal(parent.viewJson('get_meta').archived, false);
    assert.equal(parent.viewJson('get_meta').read_only, false);
  }

  for (const phase of ['already-ro', 'lock-missed', 'cleanup-failed', 'seal-missed', 'activation-failed']) {
    const { client, parentId, childId, parent, child, hook, reopen } = await setupPair(false);
    if (phase === 'already-ro') {
      assert.equal((await client.setReadOnly(true)).read_only, true);
      hook.beforeRead = m => {
        if (m === 'get_contexts') throw new Error('copy interrupted');
      };
      await assert.rejects(() => client.rollover(wasmBytes), /copy interrupted/);
      assert.equal(parent.viewJson('get_meta').archived, false);
      assert.equal(parent.viewJson('get_meta').read_only, true);
    } else if (phase === 'cleanup-failed') {
      hook.beforeRead = m => {
        if (m === 'get_contexts') throw new Error('copy interrupted');
      };
      hook.rejectOnce = (id, m, args) => id === parentId && m === 'set_read_only' && args[0] === 0;
      await assert.rejects(() => client.rollover(wasmBytes), /copy interrupted/);
      assert.equal(parent.viewJson('get_meta').archived, false);
      assert.equal(parent.viewJson('get_meta').read_only, false);
    } else {
      if (phase === 'lock-missed') hook.missReceipt = (id, m) => id === parentId && m === 'set_read_only';
      if (phase === 'seal-missed') hook.missReceipt = (id, m) => id === parentId && m === 'seal_next';
      if (phase === 'activation-failed')
        hook.rejectOnce = (id, m, args) => id === childId && m === 'set_read_only' && args[0] === 0;
      const res = await client.rollover(wasmBytes);
      assert.equal(res.next_circle, childId);
      assert.equal(parent.viewJson('get_meta').archived, true);
      assert.equal(child.viewJson('get_meta').read_only, false);
      const live = await reopen();
      assert.equal(live.circleId, childId);
      assert.equal((await live.getContext('docs/state')).body, 'kept');
    }
  }
});

test('pending starter setup stays bound to its Circle and direct join validates custom RPC chain ID', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-scope-'));
  try {
    const circleA = mkAddr(950);
    const circleB = mkAddr(951);
    const cfgFile = path.join(tmpHome, 'config.json');
    fs.writeFileSync(
      cfgFile,
      JSON.stringify(
        {
          network: 'devnet',
          rpc_url: 'https://offline.invalid',
          circle_id: circleA,
          cloud_name: 'Workspace A',
          handle: 'owner',
          owner: OWNER,
          setup_complete: false
        },
        null,
        2
      )
    );

    const runShell = target =>
      spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
      import path from 'node:path';
      import { AgentCloudClient } from './lib/client.js';
      globalThis.fetch = async () => { throw new Error('offline'); };
      AgentCloudClient.unlock = async ({ circleId }) => ({
        circleId, handle: 'owner', signer: { address: '${OWNER}' },
        async getContext(slot) { return slot === 'memory/charter' ? { slot } : null; },
        async putContext({ slot }) { console.log('SEEDED:' + slot); },
        getStatus() { throw new Error('OPENED_DASHBOARD'); }
      });
      process.argv = [process.execPath, path.resolve('cli/cloud.js'), 'shell', '--circle', '${target}'];
      await import('./cli/cloud.js');
    `
        ],
        { cwd: ROOT, encoding: 'utf8', timeout: 6000, env: { HOME: tmpHome, OCTRA_CLOUD_HOME: tmpHome, PATH: process.env.PATH } }
      );

    const resB = runShell(circleB);
    assert.match(resB.stderr, /OPENED_DASHBOARD/);
    assert.ok(!resB.stdout.includes('SEEDED:'));
    const cfgAfterB = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
    assert.equal(cfgAfterB.circle_id, circleA);
    assert.equal(cfgAfterB.setup_complete, false);

    const resA = runShell(circleA);
    assert.match(resA.stderr, /OPENED_DASHBOARD/);
    assert.ok(resA.stdout.includes('SEEDED:memory/decisions'));
    assert.equal(JSON.parse(fs.readFileSync(cfgFile, 'utf8')).setup_complete, true);

    for (const [chain, expectMeta] of [
      ['octra-mainnet', true],
      ['octra-devnet-9871-cluster', false]
    ]) {
      const resJoin = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import path from 'node:path';
        import { Rpc } from './lib/rpc.js';
        globalThis.fetch = async () => { throw new Error('offline'); };
        Rpc.prototype.runtimeVersion = async () => { console.log('CHECKED_CHAIN'); return { chain_id: '${chain}' }; };
        Rpc.prototype.viewJson = async (_id, method) => { throw new Error('VIEW_' + method); };
        process.argv = [process.execPath, path.resolve('cli/cloud.js'), 'join', '--mainnet', '--rpc', 'https://offline.invalid', '--circle', '${CHILD}'];
        await import('./cli/cloud.js');
      `
        ],
        {
          cwd: ROOT,
          input: '\n',
          encoding: 'utf8',
          timeout: 6000,
          env: { HOME: tmpHome, OCTRA_CLOUD_HOME: tmpHome, PATH: process.env.PATH }
        }
      );
      assert.ok(resJoin.stdout.includes('CHECKED_CHAIN'));
      assert.equal(resJoin.stderr.includes('VIEW_get_meta'), expectMeta);
      if (!expectMeta) assert.match(resJoin.stderr, /expected "octra-mainnet"/);
    }
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('rollover rejects incomplete read_only metadata, recovers late-confirmed seals, and preserves --rpc override in recovery hints', async t => {
  const wasmBytes = WASM_BYTES;

  async function makePair(rpcUrl = 'https://override.invalid') {
    t.mock.restoreAll();
    const parentId = mkAddr(970);
    const childId = mkAddr(971);
    const parent = new MockHost();
    const child = new MockHost();
    parent.spawnReturn = childId;
    const hosts = new Map([
      [parentId, parent],
      [childId, child]
    ]);
    const hook = {};

    t.mock.method(Rpc.prototype, 'circleInfo', async id => ({
      circle_id: id,
      privacy_class: 'public',
      browser_mode: 'gateway_allowed',
      resource_mode: 'public_resources'
    }));
    t.mock.method(Rpc.prototype, 'call', async (op, params) => {
      if (!['circle_view', 'octra_circleViewAuth'].includes(op)) throw new Error('unexpected rpc call');
      const [id, method, args] = params;
      const read = () => hosts.get(id).viewJson(method, args);
      return { result: { result: hook.read ? hook.read(id, method, read) : read() } };
    });
    t.mock.method(Signer.prototype, 'deployWasmCircle', async () => ({ ok: true, circle_id: parentId }));
    t.mock.method(Signer.prototype, 'circleCall', async function (id, method, args) {
      if (hook.reject?.(id, method, args)) {
        return { ok: false, state: 'failed', receipt_error: 'write unavailable' };
      }
      const r = hosts.get(id).update(this.address, method, args);
      if (r.code === 0 && hook.miss?.(id, method, args)) {
        return { ok: false, state: 'unknown', receipt_error: 'execution receipt unavailable' };
      }
      return { ok: r.code === 0, receipt_return: r.value, receipt_error: `${method} WASM ${r.code}` };
    });

    const password = generatePassphrase();
    const { client } = await AgentCloudClient.deployNew({
      rpcUrl,
      wallet: generateWallet(),
      password,
      wasmBytes,
      privacyClass: 'public'
    });
    await client.putContext({ slot: 'docs/state', body: 'kept' });
    return { parentId, childId, parent, child, client, hook };
  }

  for (const mode of ['null', 'missing-flag']) {
    const { childId, child, client, hook } = await makePair();
    let attempts = 0;
    let injected = false;
    hook.reject = (id, method, args) => id === childId && method === 'set_read_only' && args[0] === 0 && ++attempts === 1;
    hook.read = (id, method, read) => {
      if (attempts === 1 && !injected && id === childId && method === 'get_meta') {
        injected = true;
        if (mode === 'null') return null;
        const m = { ...read() };
        delete m.read_only;
        return m;
      }
      return read();
    };
    const res = await client.rollover(wasmBytes);
    assert.equal(res.ok, true);
    assert.equal(attempts, 2);
    assert.equal(child.viewJson('get_meta').read_only, false);
  }

  {
    const { parentId, childId, child, client, hook } = await makePair();
    let sealed = false;
    let failedReads = 0;
    hook.miss = (id, method) => {
      if (id === parentId && method === 'seal_next') {
        sealed = true;
        return true;
      }
      return false;
    };
    hook.read = (id, method, read) => {
      if (sealed && id === parentId && method === 'get_meta' && failedReads < 3) {
        failedReads += 1;
        throw new Error('temporary read interruption');
      }
      return read();
    };
    const res = await client.rollover(wasmBytes);
    assert.equal(res.ok, true);
    assert.equal(res.next_circle, childId);
    assert.equal(failedReads, 3);
    assert.equal(child.viewJson('get_meta').read_only, false);
  }

  {
    const { parentId, childId, client, hook } = await makePair('https://override.invalid');
    hook.reject = (id, method, args) => id === childId && method === 'set_read_only' && args[0] === 0;
    let err = null;
    try {
      await client.rollover(wasmBytes);
    } catch (e) {
      err = e;
    }
    assert.ok(err);
    assert.ok(!err.message.includes('https://override.invalid'));
    const cmd = err.message.match(/"octra (set-read-only [^"]+)"/)?.[1];
    assert.ok(cmd && cmd.includes(`--circle ${childId}`) && cmd.includes('--rpc <original-rpc>'));

    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-recover-'));
    try {
      fs.writeFileSync(
        path.join(tmpHome, 'config.json'),
        JSON.stringify({ network: 'devnet', rpc_url: 'https://saved.invalid', circle_id: parentId })
      );
      const args = cmd.split(/\s+/).map(a => (a === '<original-rpc>' ? 'https://override.invalid' : a));
      const res = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import path from 'node:path';
        import { AgentCloudClient } from './lib/client.js';
        globalThis.fetch = async () => { throw new Error('offline'); };
        AgentCloudClient.unlock = async ({ rpcUrl, circleId }) => ({
          async setReadOnly(flag) { return { rpcUrl, circleId, flag }; }
        });
        process.argv = [process.execPath, path.resolve('cli/cloud.js'), ...${JSON.stringify(args)}];
        await import('./cli/cloud.js');
      `
        ],
        { cwd: ROOT, encoding: 'utf8', timeout: 6000, env: { HOME: tmpHome, OCTRA_CLOUD_HOME: tmpHome, PATH: process.env.PATH } }
      );
      assert.equal(res.stderr, '');
      assert.deepEqual(JSON.parse(res.stdout), { rpcUrl: 'https://override.invalid', circleId: childId, flag: false });
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }
});

test('pending setup resume verifies chain ID when shell replaces RPC endpoint', () => {
  for (const [chain, expectSeed] of [
    ['octra-devnet-9871-cluster', true],
    ['octra-mainnet', false]
  ]) {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-rpc-resume-'));
    try {
      const cfgFile = path.join(tmpHome, 'config.json');
      fs.writeFileSync(
        cfgFile,
        JSON.stringify({
          circle_id: CHILD,
          network: 'devnet',
          rpc_url: 'https://initial.invalid',
          handle: 'owner',
          setup_complete: false,
          pending_setup_circle: CHILD,
          pending_setup_network: 'devnet'
        })
      );
      const res = spawnSync(
        process.execPath,
        [
          '--input-type=module',
          '-e',
          `
        import path from 'node:path';
        import { AgentCloudClient } from './lib/client.js';
        import { Rpc } from './lib/rpc.js';
        globalThis.fetch = async () => { throw new Error('offline'); };
        Rpc.prototype.runtimeVersion = async () => { console.log('CHAIN_CHECK'); return { chain_id: '${chain}' }; };
        AgentCloudClient.unlock = async ({ circleId }) => ({
          circleId, handle: 'owner', signer: { address: '${OWNER}' },
          async getContext(slot) { return slot === 'memory/charter' ? { slot } : null; },
          async putContext({ slot }) { console.log('SEEDED:' + slot); },
          getStatus() { throw new Error('OPENED_DASHBOARD'); }
        });
        process.argv = [process.execPath, path.resolve('cli/cloud.js'), 'shell', '--devnet', '--rpc', 'https://other.invalid'];
        await import('./cli/cloud.js');
      `
        ],
        { cwd: ROOT, encoding: 'utf8', timeout: 6000, env: { HOME: tmpHome, OCTRA_CLOUD_HOME: tmpHome, PATH: process.env.PATH } }
      );
      assert.ok(res.stdout.includes('CHAIN_CHECK'));
      assert.equal(res.stdout.includes('SEEDED:memory/decisions'), expectSeed);
      const after = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
      assert.equal(after.setup_complete, expectSeed);
      if (!expectSeed) assert.match(res.stderr, /custom RPC endpoint/);
    } finally {
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }
});

test('EVM and Solana wallets enforce create-only CAS, support import, read calls, and end-to-end approval signing', async t => {
  const { client } = offlineCloud();
  const evmKeyHex = '0x' + '00'.repeat(31) + '01';
  const solSeedHex = '0x' + '33'.repeat(32);

  const wEvm = await client.importWallet({
    name: 'base-ops',
    chain: 'base',
    secretInput: evmKeyHex,
    rpcUrl: 'https://base.offline.invalid'
  });
  assert.equal(wEvm.address, '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
  assert.equal(wEvm.has_signer, true);

  await assert.rejects(() => client.createWallet({ name: 'base-ops', chain: 'base' }), /WASM 145/);
  await assert.rejects(() => client.importWallet({ name: 'base-ops', chain: 'base', secretInput: evmKeyHex }), /WASM 145/);

  const wSol = await client.importWallet({
    name: 'sol-ops',
    chain: 'solana',
    secretInput: solSeedHex,
    rpcUrl: 'https://sol.offline.invalid'
  });
  assert.equal(wSol.has_signer, true);
  const wWatch = await client.addWatchWallet({
    name: 'eth-watch',
    chain: 'evm',
    address: '0x000000000000000000000000000000000000dEaD'
  });
  assert.equal(wWatch.has_signer, false);

  const broadcasts = [];
  let solBroadcastSignature = '';
  mockPinnedHttp(t, async (url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    const m = body.method;
    if (String(url).includes('base.offline.invalid')) {
      if (m === 'eth_chainId') return { ok: true, json: async () => ({ result: '0x2105' }) };
      if (m === 'eth_getTransactionCount') return { ok: true, json: async () => ({ result: '0x2' }) };
      if (m === 'eth_gasPrice') return { ok: true, json: async () => ({ result: '0x3b9aca00' }) };
      if (m === 'eth_maxPriorityFeePerGas') return { ok: true, json: async () => ({ result: '0x59682f00' }) };
      if (m === 'eth_call')
        return { ok: true, json: async () => ({ result: '0x0000000000000000000000000000000000000000000000000000000005f5e100' }) };
      if (m === 'eth_estimateGas') return { ok: true, json: async () => ({ result: '0x5208' }) };
      if (m === 'eth_sendRawTransaction') {
        const rawHex = String(body.params[0] || '');
        const hash = '0x' + keccak256(Buffer.from(rawHex.replace(/^0x/i, ''), 'hex')).toString('hex');
        broadcasts.push({ chain: 'base', raw: rawHex, hash });
        return { ok: true, json: async () => ({ result: hash }) };
      }
    }
    if (String(url).includes('sol.offline.invalid')) {
      if (m === 'getGenesisHash')
        return { ok: true, json: async () => ({ result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' }) };
      if (m === 'getLatestBlockhash') return { ok: true, json: async () => ({ result: { value: { blockhash: wSol.address } } }) };
      if (m === 'getBalance') return { ok: true, json: async () => ({ result: { value: 5000000000 } }) };
      if (m === 'getTokenAccountsByOwner') {
        return {
          ok: true,
          json: async () => ({
            result: {
              value: [
                {
                  pubkey: wSol.address,
                  account: {
                    data: {
                      parsed: {
                        info: {
                          mint: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
                          tokenAmount: { uiAmountString: '42.5', amount: '42500000', decimals: 6 }
                        }
                      }
                    }
                  }
                }
              ]
            }
          })
        };
      }
      if (m === 'sendTransaction') {
        const signed = signSolanaWireTx({
          seed32: Uint8Array.from(Buffer.from(solSeedHex.slice(2), 'hex')),
          txB64: body.params[0]
        });
        solBroadcastSignature = signed.signature;
        broadcasts.push({ chain: 'solana', raw: body.params[0] });
        return { ok: true, json: async () => ({ result: signed.signature }) };
      }
    }
    throw new Error(`unexpected mock rpc ${url} ${m}`);
  });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-approvals-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const srv = await startSessionServer(client, { sockPath, ttlSec: 120, writePid: false });
  try {
    const erc = await sessionCall(
      'wallet_tokens',
      { name: 'base-ops', tokens: ['0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913'] },
      sockPath
    );
    assert.equal(erc.tokens.length, 1);
    const spl = await sessionCall('wallet_tokens', { name: 'sol-ops' }, sockPath);
    assert.ok(spl.tokens.some(tk => tk.amount === '42.5'));

    const readCall = await sessionCall('chain_call', { wallet: 'base-ops', method: 'eth_chainId', params: [] }, sockPath);
    assert.equal(readCall.result, '0x2105');

    await assert.rejects(
      () =>
        sessionCall(
          'wallet_propose_tx',
          { name: 'eth-watch', to: '0x000000000000000000000000000000000000dEaD', amount: '0.01' },
          sockPath
        ),
      /watch-only/
    );

    const p1 = await sessionCall(
      'wallet_propose_tx',
      {
        name: 'base-ops',
        to: '0x000000000000000000000000000000000000dEaD',
        amount: '0.01',
        agent: 'claude',
        reason: 'Send 0.01 ETH on Base'
      },
      sockPath
    );
    assert.equal(p1.proposal_id, 1);
    assert.equal(p1.status, 'pending_owner_approval');
    assert.equal(p1.simulation_ok, true);
    assert.equal(broadcasts.length, 0);

    const p2 = await sessionCall(
      'wallet_propose_tx',
      { name: 'sol-ops', to: wSol.address, amount: '0.1', agent: 'codex', reason: 'Send 0.1 SOL' },
      sockPath
    );
    assert.equal(p2.proposal_id, 2);
    assert.equal(p2.simulation_ok, true);
    assert.equal((await pingSession(sockPath)).pending_approvals, 2);

    const ex1 = await sessionCall('wallet_approve', { owner_token: srv.ownerToken, id: 1 }, sockPath);
    assert.equal(ex1.proposal.status, 'executed');
    assert.equal(ex1.proposal.result.tx_hash, broadcasts[0].hash);
    assert.ok(broadcasts[0].raw.startsWith('0x02'));

    const ex2 = await sessionCall('wallet_approve', { owner_token: srv.ownerToken, id: 2 }, sockPath);
    assert.equal(ex2.proposal.status, 'executed');
    assert.equal(ex2.proposal.result.tx_hash, solBroadcastSignature);
    assert.equal(broadcasts.length, 2);

    const listed = await sessionCall('wallet_proposals', { status: 'executed' }, sockPath);
    assert.equal(listed.total, 2);
    assert.ok(!JSON.stringify(listed).includes(evmKeyHex));
    assert.ok(!JSON.stringify(listed).includes(solSeedHex));
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('built-in primary octra wallet and natural-language intents cover OCT transfers, Circle calls, named recipients, signing, handoffs, and memory', async () => {
  const host = new MockHost();
  const primaryW = generateWallet();
  const bobW = generateWallet();
  assert.equal(host.update(primaryW.address, 'init', [ct(1), SALT1, PW1]).code, 0);

  const bundle = generateEpochBundle();
  const transfers = [];
  const client = new AgentCloudClient({
    rpcUrl: 'https://devnet.offline.invalid/rpc',
    network: 'devnet',
    circleId: CHILD,
    signer: null,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey,
    handle: 'alex'
  });
  client.rpc = {
    viewJson: async (_, method, args) => host.viewJson(method, args),
    call: async (method, params) => {
      if (method === 'octra_balance') {
        const addr = params[0];
        if (addr === primaryW.address) return { result: { balance: '10', balance_raw: '10000000' } };
        return { result: { balance: '1.5', balance_raw: '1500000' } };
      }
      throw new Error(`unexpected rpc ${method}`);
    }
  };
  client.signer = {
    address: primaryW.address,
    pubB64: primaryW.public_key,
    privB64: primaryW.private_key,
    async balance() {
      return { balance: '10', balance_raw: '10000000' };
    },
    async transferOct(to, raw) {
      transfers.push({ to, raw });
      return { ok: true, tx_hash: 'octtx_' + '1'.repeat(58), epoch: host.epoch };
    },
    async circleCall(_, method, args) {
      const r = host.update(primaryW.address, method, args);
      return {
        ok: r.code === 0,
        tx_hash: 'octcc_' + '2'.repeat(58),
        receipt_return: r.value,
        epoch: host.epoch,
        receipt_error: `WASM ${r.code}`
      };
    }
  };

  await client.addWatchWallet({ name: 'bob', chain: 'octra-devnet', address: bobW.address, rpcUrl: client.rpcUrl });
  const wl = await client.listWallets();
  assert.equal(wl.primary_wallet.name, 'octra');
  assert.equal(wl.primary_wallet.address, primaryW.address);
  assert.equal(wl.primary_wallet.has_signer, true);
  assert.equal(wl.wallets.length, 1);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-intents-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const srv = await startSessionServer(client, { sockPath, ttlSec: 120, writePid: false });
  try {
    const pSend = await sessionCall('intent_run', { intent: 'send 2 oct to bob', agent: 'claude' }, sockPath);
    assert.equal(pSend.requires_approval, true);
    assert.equal(pSend.result.proposal_id, 1);
    assert.equal(pSend.result.wallet, 'octra');
    assert.equal(pSend.result.to, bobW.address);
    assert.equal(pSend.result.simulation_ok, true);
    assert.equal(transfers.length, 0);

    const exSend = await sessionCall('wallet_approve', { owner_token: srv.ownerToken, id: 1 }, sockPath);
    assert.equal(exSend.proposal.status, 'executed');
    assert.equal(transfers.length, 1);
    assert.deepEqual(transfers[0], { to: bobW.address, raw: '2000000' });

    const pCall = await sessionCall('intent_run', { intent: `call circle ${CHILD} set_read_only [0]`, agent: 'codex' }, sockPath);
    assert.equal(pCall.requires_approval, true);
    assert.equal(pCall.result.proposal_id, 2);
    assert.equal(pCall.result.op, 'circle_call');
    assert.equal(pCall.result.method, 'set_read_only');
    const exCall = await sessionCall('wallet_approve', { owner_token: srv.ownerToken, id: 2 }, sockPath);
    assert.equal(exCall.proposal.status, 'executed');
    assert.equal(exCall.proposal.result.op, 'circle_call');

    const pSign = await sessionCall('intent_run', { intent: 'sign with octra: Verify Circle ownership', agent: 'agy' }, sockPath);
    assert.equal(pSign.requires_approval, true);
    assert.equal(pSign.result.proposal_id, 3);
    const exSign = await sessionCall('wallet_approve', { owner_token: srv.ownerToken, id: 3 }, sockPath);
    assert.equal(exSign.proposal.status, 'executed');
    assert.equal(exSign.proposal.result.scheme, 'octra-offchain-ed25519-v1');
    assert.equal(exSign.proposal.result.address, primaryW.address);

    const hfRes = await sessionCall(
      'intent_run',
      { intent: 'handoff to codex: Verify cross-chain routing', agent: 'claude' },
      sockPath
    );
    assert.equal(hfRes.result.ok, true);
    assert.equal(hfRes.result.hid, 1);
    assert.equal((await client.getHandoff(1, false)).to_agent, 'codex');

    const memRes = await sessionCall(
      'intent_run',
      { intent: 'remember projects/intent: Verified E2E3 intent write', agent: 'claude' },
      sockPath
    );
    assert.equal(memRes.result.ok, true);
    assert.equal((await client.getContext('projects/intent')).body, 'Verified E2E3 intent write');

    const balRes = await sessionCall('intent_run', { intent: 'check balances', agent: 'claude' }, sockPath);
    assert.equal(balRes.result.balances.length, 2);
    assert.equal(balRes.result.balances[0].name, 'octra');
    assert.equal(balRes.result.balances[0].balance, '10');
    assert.equal(balRes.result.balances[1].name, 'bob');
    assert.equal(balRes.result.balances[1].balance, '1.5');
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('loadLocalConfig auto-migrates legacy ~/.octra-cloud/config.json into ~/.octra/config.json', () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-migrate-'));
  try {
    const legacyDir = path.join(fakeHome, '.octra-cloud');
    fs.mkdirSync(legacyDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(legacyDir, 'config.json'),
      JSON.stringify({ network: 'devnet', circle_id: CHILD, handle: 'alex', setup_complete: true }),
      { mode: 0o600 }
    );
    const res = spawnSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `
      import { loadLocalConfig } from './lib/session.js';
      console.log(JSON.stringify(loadLocalConfig()));
    `
      ],
      { cwd: ROOT, encoding: 'utf8', timeout: 6000, env: { HOME: fakeHome, PATH: process.env.PATH } }
    );
    assert.equal(res.status, 0, res.stderr);
    const loaded = JSON.parse(res.stdout.trim());
    assert.equal(loaded.circle_id, CHILD);
    assert.equal(loaded.handle, 'alex');
    assert.ok(fs.existsSync(path.join(fakeHome, '.octra', 'config.json')));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test('runResourceCompute submits signed intent, polls with signed compute_read, requires a pinned network and validator set, and verifies quorum certificate', async () => {
  const cryptoMod = await import('node:crypto');
  const callerW = generateWallet();
  const signer = new Signer(new Rpc('https://offline.invalid'), callerW);
  const circleId = generateWallet().address;
  const graphRoot = '10'.repeat(32);
  const modelRoot = '20'.repeat(32);
  const programRoot = '30'.repeat(32);
  const executorRoot = '40'.repeat(32);
  const stateRoot = '50'.repeat(32);
  const jobId = '60'.repeat(32);
  const offerId = '70'.repeat(32);
  const challenge = '80'.repeat(32);

  const vals = Array.from({ length: 4 }, () => {
    const w = generateWallet();
    return { address: w.address, pubkey: w.public_key, key: pkcs8FromRawEd25519(w.private_key) };
  })
    .sort((a, b) => (a.address < b.address ? -1 : 1))
    .map((v, i) => ({ ...v, weight: String((i + 1) * 500000) }));
  const totalW = vals.reduce((s, v) => s + BigInt(v.weight), 0n);

  const buildProof = (weightBump = 0n) => {
    const adjVals = vals.map((v, i) => ({
      address: v.address,
      pubkey: v.pubkey,
      weight: i === 0 ? (BigInt(v.weight) + weightBump).toString() : v.weight
    }));
    const tot = totalW + weightBump;
    const qw = (tot * 2n) / 3n + 1n;
    const proof = {
      version: 'octra-validator-set-proof-v4',
      chain_id: 'octra-devnet-9871-cluster',
      n: adjVals.length,
      f: 1,
      quorum: 3,
      weighted: true,
      total_weight: tot.toString(),
      quorum_weight: qw.toString(),
      validators: adjVals
    };
    proof.validator_set_hash = resourceComputeValidatorSetHash(proof, null, 'octra:consensus_validator_set:v2').toString('hex');
    return proof;
  };

  let headEpoch = 5000;
  let pollCount = 0;
  let submittedParams = null;
  let proofCalls = 0;
  const proofInitial = buildProof(0n);

  const mockRpc = {
    network: 'devnet',
    async call(method, params) {
      if (method === 'node_status') {
        return { result: { head_epoch: headEpoch, state_root: stateRoot } };
      }
      if (method === 'octra_validatorSetProof') {
        proofCalls += 1;
        return { result: proofInitial };
      }
      if (method === 'octra_circleComputeSubmit') {
        submittedParams = params[0];
        const digest = resourceComputeIntentHash({ ...submittedParams, chain_id: 'octra-devnet-9871-cluster' });
        assert.equal(verifyEd25519(submittedParams.caller_public_key, digest, submittedParams.caller_signature), true);
        return { result: { status: 'waiting', job_id: jobId, node_id: vals[0].address } };
      }
      if (method === 'octra_circleComputeStatus') {
        const readP = params[0];
        const rd = computeReadHash({ ...readP, public_key: readP.caller_public_key });
        assert.equal(verifyEd25519(readP.caller_public_key, rd, readP.caller_signature), true);
        pollCount += 1;
        headEpoch += 1;
        if (pollCount < 2) return { result: { status: 'waiting', job_id: jobId, node_id: vals[0].address } };

        const members = vals.map(v => ({
          node_id: v.address,
          graph_root: graphRoot,
          model_root: modelRoot,
          program_root: programRoot,
          executor_root: executorRoot,
          evidence_root: '91'.repeat(32),
          score: 'a1'.repeat(32)
        }));
        const selection = { offer_id: offerId, target_epoch: '5001', challenge, members, root: '' };
        selection.root = resourceComputeSelectionHash(selection).toString('hex');
        const inputHash = resourceComputeInputHash(submittedParams.method_name, submittedParams.params_json).toString('hex');
        const inputBytes =
          Buffer.byteLength(submittedParams.method_name, 'utf8') + Buffer.byteLength(submittedParams.params_json, 'utf8');
        const request = {
          chain_id: 'octra-devnet-9871-cluster',
          epoch_id: '5001',
          expires_epoch: submittedParams.valid_until,
          validator_set_root: proofInitial.validator_set_hash,
          selection_root: selection.root,
          circle_id: circleId,
          state_root: stateRoot,
          model_epoch: submittedParams.model_epoch,
          model_state_root: submittedParams.model_state_root,
          graph_root: graphRoot,
          model_root: modelRoot,
          program_root: programRoot,
          executor_root: executorRoot,
          caller: callerW.address,
          session_id: submittedParams.session_id,
          sequence: submittedParams.sequence,
          input_hash: inputHash,
          input_bytes: inputBytes,
          max_output_bytes: submittedParams.max_output_bytes,
          fuel_limit: submittedParams.fuel_limit,
          guest_bytes: submittedParams.guest_bytes,
          memory_bytes: submittedParams.memory_bytes,
          unit_price: submittedParams.unit_price,
          fee_cap: submittedParams.fee_cap
        };
        const requestId = resourceComputeRequestHash(request).toString('hex');
        const outputJson = JSON.stringify({ text: 'hello from verified resource compute' });
        const outputBuf = Buffer.from(outputJson, 'utf8');
        const outputHash = computeDomainHash('octra:resource_compute_output', outputBuf).toString('hex');
        const traceRoot = 'b1'.repeat(32);
        const steps = '250000';
        const votes = [];
        const signers = [];
        let signedWeight = 0n;
        for (const v of vals.slice(1)) {
          const vote = {
            request_id: requestId,
            node_id: v.address,
            output_hash: outputHash,
            trace_root: traceRoot,
            output_bytes: outputBuf.length,
            steps,
            operations: '500000',
            signature: ''
          };
          vote.signature = cryptoMod.sign(null, resourceComputeVoteHash(vote), v.key).toString('base64');
          votes.push(vote);
          signers.push({ node_id: v.address, weight: v.weight, vote_id: resourceComputeVoteId(vote).toString('hex') });
          signedWeight += BigInt(v.weight);
        }
        const certificate = {
          request_id: requestId,
          output_hash: outputHash,
          trace_root: traceRoot,
          output_bytes: outputBuf.length,
          steps,
          operations: '500000',
          signed_weight: signedWeight.toString(),
          signer_count: signers.length,
          signers,
          votes,
          root: ''
        };
        certificate.root = resourceComputeCertificateHash(certificate).toString('hex');
        const maxQ = BigInt(submittedParams.unit_price) * BigInt(submittedParams.fuel_limit);
        const usedQ = BigInt(submittedParams.unit_price) * BigInt(steps);
        return {
          result: {
            status: 'finished',
            request,
            selection,
            certificate,
            output_json: outputJson,
            quote: { used: usedQ.toString(), unused: (maxQ - usedQ).toString() }
          }
        };
      }
      throw new Error(`unexpected rpc method ${method}`);
    }
  };

  const phases = [];
  const config = {
    rpc: mockRpc,
    signer,
    circleId,
    methodName: 'infer',
    paramsJson: ' { "prompt": "preserve this JSON text"  } ',
    graphRoot,
    modelRoot,
    programRoot,
    executorRoot,
    pollIntervalMs: 5,
    onStatus: s => phases.push(s.phase)
  };
  await assert.rejects(runResourceCompute(config), /validator-set-hash/);
  assert.equal(proofCalls, 0);
  const pinned = { ...config, expectedValidatorSetHash: proofInitial.validator_set_hash };
  await assert.rejects(runResourceCompute({ ...pinned, rpc: { ...mockRpc, network: 'mainnet' } }), /chain/i);
  assert.equal(submittedParams, null);
  const res = await runResourceCompute(pinned);
  assert.equal(submittedParams.params_json, config.paramsJson);
  assert.equal(res.verified, true);
  assert.equal(res.text, 'hello from verified resource compute');
  assert.equal(pollCount, 2);
  assert.equal(proofCalls, 2);
  assert.ok(phases.includes('proof') && phases.includes('submit') && phases.includes('poll') && phases.includes('verify'));
  assert.equal(res.quote.used, '250000');
  assert.equal(res.certificate.signer_count, 3);
});

test('CLI octra model set/show/clear and approval-gated octra compute work cleanly through the session daemon', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-compute-cli-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const modelCircle = generateWallet().address;
  const workspaceCircle = generateWallet().address;
  const primaryW = generateWallet();
  let executedSpec = null;

  const fakeClient = {
    circleId: workspaceCircle,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    signer: { address: primaryW.address },
    handle: 'owner',
    keyEpoch: 1,
    primaryOctraWalletMeta() {
      return { name: 'octra', chain: 'octra-devnet', address: primaryW.address, is_primary: true, has_signer: true };
    },
    async executeResourceCompute(spec) {
      executedSpec = spec;
      return {
        ok: true,
        verified: true,
        request_id: 'ab'.repeat(32),
        circle_id: spec.circle_id,
        method_name: spec.method_name,
        output_json: '{"text":"verified onchain reply"}',
        text: 'verified onchain reply',
        quote: { used: '1000', unused: '1999999000', fee_cap: spec.fee_cap },
        certificate: { root: 'cd'.repeat(32), signer_count: 3, selected_count: 4 }
      };
    }
  };
  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 120, writePid: false });
  const env = {
    HOME: tmpDir,
    OCTRA_HOME: tmpDir,
    OCTRA_SOCK: sockPath,
    OCTRA_OWNER_TOKEN: srv.ownerToken,
    PATH: process.env.PATH
  };
  const execFileAsync = promisify(execFile);
  const runCli = async (...args) => {
    const r = await execFileAsync(process.execPath, [path.join(ROOT, 'cli', 'cloud.js'), ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      timeout: 6000,
      env
    });
    return JSON.parse(r.stdout);
  };
  try {
    assert.equal((await runCli('model', 'show')).configured, false);
    const setOut = await runCli(
      'model',
      'set',
      '--circle',
      modelCircle,
      '--method',
      'infer',
      '--graph-root',
      '11'.repeat(32),
      '--model-root',
      '22'.repeat(32),
      '--program-root',
      '33'.repeat(32),
      '--executor-root',
      '44'.repeat(32),
      '--unit-price',
      '1',
      '--fee-cap',
      '2000000000',
      '--label',
      'qwen3-0.6b'
    );
    assert.equal(setOut.configured, true);
    assert.equal(setOut.model.circle_id, modelCircle);
    assert.equal((await runCli('model', 'show')).model.label, 'qwen3-0.6b');

    const queued = await runCli('compute', '--prompt', 'hello octra', '--propose');
    assert.equal(queued.status, 'pending_owner_approval');
    assert.equal(queued.kind, 'compute');
    assert.equal(queued.circle_id, modelCircle);
    assert.equal(executedSpec, null);

    const approved = await runCli('wallet', 'approve', String(queued.proposal_id), '--yes');
    assert.equal(approved.proposal.status, 'executed');
    assert.equal(approved.proposal.result.text, 'verified onchain reply');
    assert.equal(executedSpec.params_json, '["hello octra"]');

    assert.equal((await runCli('model', 'clear')).cleared, true);
    assert.equal((await runCli('model', 'show')).configured, false);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('scoped rollover refuses before locking parent, privacy class validates strictly, and public rollover updates agents.md circle ID', async t => {
  const { normalizePrivacyClass } = await import('../lib/rpc.js');
  const { seedStarterContexts } = await import('../lib/wizard.js');
  const wasmBytes = WASM_BYTES;
  assert.equal(normalizePrivacyClass('Public'), 'public');
  assert.equal(normalizePrivacyClass('SCOPED'), 'scoped');
  assert.throws(() => normalizePrivacyClass('invalid-mode'), /unsupported privacy class/i);

  const parentId = mkAddr(191);
  const childId = mkAddr(192);
  const parent = new MockHost();
  const child = new MockHost();
  parent.spawnReturn = childId;
  const hosts = new Map([
    [parentId, parent],
    [childId, child]
  ]);
  const rpcUrl = 'https://rollover-guard.invalid';
  let writeCalls = 0;

  t.mock.method(Rpc.prototype, 'call', async () => ({ error: { message: 'offline' } }));
  t.mock.method(Rpc.prototype, 'circleInfo', async function (id) {
    if (this === depPublic.client.rpc || this === depScoped.client.rpc) {
      return {
        circle_id: id,
        privacy_class: id === p2 ? 'public' : 'scoped',
        browser_mode: id === p2 ? 'gateway_allowed' : 'native_sealed',
        resource_mode: id === p2 ? 'public_resources' : 'sealed_read'
      };
    }
    throw new Error('circle info unavailable');
  });
  t.mock.method(Rpc.prototype, 'viewJson', async (id, method, args) => hosts.get(id).viewJson(method, args));
  t.mock.method(Signer.prototype, 'deployWasmCircle', async (_w, { privacyClass } = {}) => ({
    ok: true,
    circle_id: parentId,
    privacy_class: normalizePrivacyClass(privacyClass)
  }));
  t.mock.method(Signer.prototype, 'circleCall', async function (id, method, args) {
    writeCalls += 1;
    const r = hosts.get(id).update(this.address, method, args);
    return { ok: r.code === 0, receipt_return: r.value, receipt_error: `WASM ${r.code}` };
  });

  const pw = generatePassphrase();
  const depScoped = await AgentCloudClient.deployNew({
    rpcUrl,
    wallet: generateWallet(),
    password: pw,
    wasmBytes,
    privacyClass: 'scoped'
  });
  const beforeWrites = writeCalls;
  await assert.rejects(() => depScoped.client.rollover(wasmBytes), /public Circles/i);
  assert.equal(writeCalls, beforeWrites);
  assert.equal(parent.viewJson('get_meta').read_only, false);
  assert.equal(parent.viewJson('get_meta').archived, false);

  const parent2 = new MockHost();
  const child2 = new MockHost();
  const p2 = mkAddr(193);
  const c2 = mkAddr(194);
  parent2.spawnReturn = c2;
  hosts.set(p2, parent2);
  hosts.set(c2, child2);
  t.mock.method(Signer.prototype, 'deployWasmCircle', async (_w, { privacyClass } = {}) => ({
    ok: true,
    circle_id: p2,
    privacy_class: normalizePrivacyClass(privacyClass)
  }));

  const depPublic = await AgentCloudClient.deployNew({
    rpcUrl,
    wallet: generateWallet(),
    password: pw,
    wasmBytes,
    privacyClass: 'Public'
  });
  assert.equal(depPublic.privacy_class, 'public');
  await seedStarterContexts(depPublic.client, { privacyClass: 'public', circleId: p2 });
  const origPlaybook = await depPublic.client.getContext('agents.md');
  await depPublic.client.putContext({
    slot: 'agents.md',
    title: origPlaybook.title,
    body: origPlaybook.body + '\n- custom owner rule\n',
    tags: origPlaybook.tags,
    pin: true,
    expectedRev: origPlaybook.rev
  });

  const unlockedUnverified = await AgentCloudClient.unlock({ rpcUrl, circleId: p2, handle: 'owner', password: pw });
  await assert.rejects(() => unlockedUnverified.rollover(wasmBytes), /unable to verify/i);
  assert.equal(parent2.viewJson('get_meta').read_only, false);

  const rolled = await depPublic.client.rollover(wasmBytes);
  assert.equal(rolled.next_circle, c2);
  const migratedPlaybook = await depPublic.client.getContext('agents.md');
  assert.ok(migratedPlaybook.body.includes(`- circle ID: ${c2}`));
  assert.ok(migratedPlaybook.body.includes('- custom owner rule'));
});
