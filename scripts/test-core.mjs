#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  CIRCLE_RE,
  computeSlotTag,
  createVaultV2,
  decryptE2E3,
  decryptJsonE2E3,
  deriveP256FromSeed,
  encryptE2E3,
  encryptJsonE2E3,
  generateEpochBundle,
  generateWallet,
  normalizeWallet,
  openVaultV2,
  randomSaltHex,
  recordAad,
  unwrapEpochForMember,
  unwrapEpochWithPassword,
  wrapEpochForMember,
  wrapEpochWithPassword
} from '../lib/crypto.mjs';
import { buildCloudBriefing, inspectAllAgents } from '../lib/agents.mjs';
import { pingSession, sessionCall, startSessionServer } from '../lib/session.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'cli', 'cloud.mjs');

test('wallet generation, normalization, and V2 password vault round-trip + wrong-password rejection', () => {
  const w = generateWallet();
  assert.ok(CIRCLE_RE.test(w.address), `invalid addr ${w.address}`);
  const norm = normalizeWallet({ priv: w.private_key });
  assert.equal(norm.address, w.address);
  assert.equal(norm.public_key, w.public_key);

  const pass = 'Strong-Octra-Cloud-Passphrase-2026!';
  const vault = createVaultV2(w, pass);
  assert.ok(vault.startsWith('V2:'));
  const opened = openVaultV2(vault, pass);
  assert.deepEqual(opened, w);
  assert.throws(() => openVaultV2(vault, 'Wrong-Password-123456!'), /wrong cloud password/);
});

test('PW1 password wraps, W1 ECDH wraps, E2E3 AAD binding, and tamper rejection', async () => {
  const owner = generateWallet();
  const agent = generateWallet();
  const circleId = generateWallet().address;
  const salt = randomSaltHex(16);
  const pass = 'Private-Agent-Cloud-Secret-9988!';

  const b1 = generateEpochBundle();
  const pw1 = wrapEpochWithPassword(b1.raw, pass, circleId, salt, 1);
  assert.ok(pw1.startsWith('PW1:'));
  const uPw = unwrapEpochWithPassword(pw1, pass, circleId, salt, 1);
  assert.deepEqual(uPw.encKey, b1.encKey);
  assert.deepEqual(uPw.slotKey, b1.slotKey);
  assert.throws(() => unwrapEpochWithPassword(pw1, 'wrong-password-12345', circleId, salt, 1));
  assert.throws(() => unwrapEpochWithPassword(pw1, pass, circleId, salt, 2));

  const p256Agent = await deriveP256FromSeed(agent.private_key);
  const p256Owner = await deriveP256FromSeed(owner.private_key);
  const w1 = await wrapEpochForMember(b1.raw, p256Agent.pubB64, circleId, 1, agent.address);
  assert.ok(w1.startsWith('W1:'));
  const uMem = await unwrapEpochForMember(w1, p256Agent.privKey, circleId, 1, agent.address);
  assert.deepEqual(uMem.encKey, b1.encKey);
  assert.deepEqual(uMem.slotKey, b1.slotKey);
  await assert.rejects(() => unwrapEpochForMember(w1, p256Owner.privKey, circleId, 1, agent.address));

  const tag1 = computeSlotTag(b1.slotKey, 'Project/Architecture');
  const tag2 = computeSlotTag(b1.slotKey, '/project/architecture/');
  assert.equal(tag1, tag2);
  assert.match(tag1, /^[0-9a-f]{32}$/);

  const keys = new Map([[1, b1.encKey]]);
  const aad = recordAad(circleId, 1, 'ctx', tag1);
  const ct = encryptJsonE2E3(b1.encKey, 1, { secret: 'deploy-plan-v1' }, aad);
  assert.ok(ct.startsWith('E2E3:1:'));
  assert.ok(!ct.includes('deploy-plan'));
  const dec = decryptJsonE2E3(ct, keys, (ep) => recordAad(circleId, ep, 'ctx', tag1));
  assert.equal(dec.epoch, 1);
  assert.equal(dec.data.secret, 'deploy-plan-v1');
  assert.throws(() => decryptE2E3(ct, keys, (ep) => recordAad(circleId, ep, 'ctx', '0'.repeat(32))));

  const b2 = generateEpochBundle(b1.slotKey);
  assert.deepEqual(b2.slotKey, b1.slotKey);
  const ct2 = encryptE2E3(b2.encKey, 2, 'epoch-2 secret', recordAad(circleId, 2, 'handoff'));
  assert.throws(() => decryptE2E3(ct2, keys, (ep) => recordAad(circleId, ep, 'handoff')));
  keys.set(2, b2.encKey);
  assert.equal(decryptE2E3(ct2, keys, (ep) => recordAad(circleId, ep, 'handoff')).plaintext, 'epoch-2 secret');
});

test('local 0600 UNIX socket session daemon serves encrypted operations and locks cleanly', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-cloud-test-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    signer: { address: generateWallet().address },
    handle: 'owner',
    keyEpoch: 1,
    async getStatus() { return { ok: true, circle_id: this.circleId, info: { name: 'Test Cloud' } }; },
    async listContexts() { return { total: 1, contexts: [{ cid: 1, slot: 'core/readme', title: 'Readme', body: 'hello' }] }; },
    async listHandoffs() { return { total: 1, handoffs: [{ hid: 1, status: 'open', title: 'Next task', to_agent: 'codex' }] }; }
  };

  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 120, writePid: false });
  try {
    const mode = fs.statSync(sockPath).mode & 0o777;
    assert.equal(mode, 0o600, `socket mode should be 0600, got ${mode.toString(8)}`);
    const p = await pingSession(sockPath);
    assert.equal(p.unlocked, true);
    assert.equal(p.circle_id, fakeClient.circleId);
    const st = await sessionCall('status', {}, sockPath);
    assert.equal(st.info.name, 'Test Cloud');
    const ctxs = await sessionCall('ctx_list', {}, sockPath);
    assert.equal(ctxs.contexts[0].slot, 'core/readme');

    const mcp = spawn(process.execPath, [CLI_PATH, 'mcp-server'], {
      env: { ...process.env, OCTRA_CLOUD_SOCK: sockPath },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const responses = [];
    let buf = '';
    mcp.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const l = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (l) responses.push(JSON.parse(l));
      }
    });
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }) + '\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cloud_list_contexts', arguments: {} } }) + '\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cloud_list_handoffs', arguments: {} } }) + '\n');

    for (let i = 0; i < 40 && responses.length < 4; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    mcp.kill();
    assert.equal(responses.length, 4);
    assert.equal(responses[0].result.serverInfo.name, 'octra-agent-cloud');
    assert.equal(responses[1].result.tools.length, 10);
    assert.match(responses[2].result.content[0].text, /core\/readme/);
    assert.match(responses[3].result.content[0].text, /Next task/);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agent briefing builder & subscription inspector work for claude, codex, kimi, agy', () => {
  const subs = inspectAllAgents();
  assert.deepEqual(subs.map((s) => s.id), ['claude', 'codex', 'kimi', 'agy']);
  const b = buildCloudBriefing({
    circleId: generateWallet().address,
    agentId: 'codex',
    contexts: [{ cid: 1, rev: 2, slot: 'infra/ops', title: 'Ops', agent: 'claude', tags: ['devnet'], body: 'Encrypted notes' }],
    handoff: { hid: 3, status: 'open', priority: 'high', from_agent: 'claude', to_agent: 'codex', title: 'Audit parser', summary: 'Check bounds', next_steps: ['run tests'] }
  });
  assert.match(b, /infra\/ops/);
  assert.match(b, /Audit parser/);
  assert.match(b, /cloud_put_context/);
});
