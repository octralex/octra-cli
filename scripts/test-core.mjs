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
  computeSecretTag,
  computeSlotTag,
  createVaultV2,
  decryptE2E3,
  decryptJsonE2E3,
  deriveP256FromSeed,
  deriveSecretSubkey,
  encryptE2E3,
  encryptJsonE2E3,
  generateEpochBundle,
  generatePassphrase,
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
import { formatOctRaw, parseOctRaw, resolveNetwork } from '../lib/networks.mjs';
import { pingSession, sessionCall, startSessionServer } from '../lib/session.mjs';
import { generateExternalWallet, normalizeChain } from '../lib/wallets.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'cli', 'cloud.mjs');

test('wallet generation, normalization, passphrase gen, and V2 password vault round-trip', () => {
  const w = generateWallet();
  assert.ok(CIRCLE_RE.test(w.address), `invalid addr ${w.address}`);
  const norm = normalizeWallet({ priv: w.private_key });
  assert.equal(norm.address, w.address);
  assert.equal(norm.public_key, w.public_key);

  const gp = generatePassphrase();
  assert.equal(gp.length, 27);
  const vault = createVaultV2(w, gp);
  assert.ok(vault.startsWith('V2:'));
  const opened = openVaultV2(vault, gp);
  assert.deepEqual(opened, w);
  assert.throws(() => openVaultV2(vault, 'Wrong-Password-123456!'), /wrong cloud password/);
});

test('PW1, W1 ECDH, E2E3 AAD binding, HKDF secret subkey separation, and tamper rejection', async () => {
  const owner = generateWallet();
  const agent = generateWallet();
  const circleId = generateWallet().address;
  const salt = randomSaltHex(16);
  const pass = 'Private-Agent-Cloud-Secret-9988!';

  const b1 = generateEpochBundle();
  const pw1 = wrapEpochWithPassword(b1.raw, pass, circleId, salt, 1);
  const uPw = unwrapEpochWithPassword(pw1, pass, circleId, salt, 1);
  assert.deepEqual(uPw.encKey, b1.encKey);
  assert.deepEqual(uPw.slotKey, b1.slotKey);
  assert.throws(() => unwrapEpochWithPassword(pw1, 'wrong-password-12345', circleId, salt, 1));

  const p256Agent = await deriveP256FromSeed(agent.private_key);
  const p256Owner = await deriveP256FromSeed(owner.private_key);
  const w1 = await wrapEpochForMember(b1.raw, p256Agent.pubB64, circleId, 1, agent.address);
  const uMem = await unwrapEpochForMember(w1, p256Agent.privKey, circleId, 1, agent.address);
  assert.deepEqual(uMem.encKey, b1.encKey);
  await assert.rejects(() => unwrapEpochForMember(w1, p256Owner.privKey, circleId, 1, agent.address));

  const ctxTag = computeSlotTag(b1.slotKey, 'api/token');
  const secTag = computeSecretTag(b1.slotKey, 'api/token');
  assert.notEqual(ctxTag, secTag);

  const secKey1 = deriveSecretSubkey(b1.encKey, circleId, 1);
  assert.notDeepEqual(secKey1, b1.encKey);
  const secCt = encryptJsonE2E3(secKey1, 1, { value: 'sk-live-secret' }, recordAad(circleId, 1, 'sec_val', `${secTag}:0`));
  assert.throws(() => decryptJsonE2E3(secCt, new Map([[1, b1.encKey]]), (ep) => recordAad(circleId, ep, 'sec_val', `${secTag}:0`)));
  const decSec = decryptJsonE2E3(secCt, new Map([[1, secKey1]]), (ep) => recordAad(circleId, ep, 'sec_val', `${secTag}:0`));
  assert.equal(decSec.data.value, 'sk-live-secret');

  const b2 = generateEpochBundle(b1.slotKey);
  const ct2 = encryptE2E3(b2.encKey, 2, 'epoch-2 secret', recordAad(circleId, 2, 'handoff'));
  assert.throws(() => decryptE2E3(ct2, new Map([[1, b1.encKey]]), (ep) => recordAad(circleId, ep, 'handoff')));
});

test('devnet/mainnet network resolution, OCT unit helpers, and external chain wallets', () => {
  const dn = resolveNetwork({ network: 'devnet' });
  const mn = resolveNetwork({ network: 'mainnet' });
  assert.equal(dn.rpc_url, 'https://devnet.octrascan.io/rpc');
  assert.equal(mn.rpc_url, 'https://octra.network/rpc');
  assert.equal(parseOctRaw('2.5'), '2500000');
  assert.equal(formatOctRaw('2500000'), '2.5');

  const sol = generateExternalWallet('solana');
  assert.equal(sol.chain, 'solana');
  assert.ok(normalizeChain('solana').validateAddress(sol.address));

  const oct = generateExternalWallet('octra');
  assert.ok(CIRCLE_RE.test(oct.address));
  assert.ok(normalizeChain('evm').validateAddress('0x000000000000000000000000000000000000dEaD'));
  assert.ok(normalizeChain('btc').validateAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'));
});

test('session daemon and 15-tool MCP server enforce secret policies and wallet opacity', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-test-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    signer: { address: generateWallet().address },
    handle: 'owner',
    keyEpoch: 1,
    async getStatus() { return { ok: true, circle_id: this.circleId, info: { name: 'Test Cloud' } }; },
    async listContexts() { return { total: 1, contexts: [{ cid: 1, slot: 'core/readme', title: 'Readme', body: 'hello' }] }; },
    async listHandoffs() { return { total: 1, handoffs: [{ hid: 1, status: 'open', title: 'Next task', to_agent: 'codex' }] }; },
    async listSecrets() { return { total: 2, secrets: [{ sid: 1, name: 'evm/treasury', kind: 'wallet', policy: 'owner-only' }, { sid: 2, name: 'api/demo', kind: 'secret', policy: 'agent-readable' }] }; },
    async getSecret(name, { callerRole }) {
      if (name === 'evm/treasury' && callerRole === 'agent') throw new Error('access denied: owner-only');
      return { sid: 2, name, policy: 'agent-readable', value: 'demo-token-123' };
    },
    async listWallets() { return { total: 1, wallets: [{ sid: 1, name: 'evm/treasury', chain: 'evm', address: '0x000000000000000000000000000000000000dEaD', policy: 'owner-only' }] }; }
  };

  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 120, writePid: false });
  try {
    const mode = fs.statSync(sockPath).mode & 0o777;
    assert.equal(mode, 0o600);
    assert.equal((await pingSession(sockPath)).unlocked, true);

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
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cloud_wallet_list', arguments: {} } }) + '\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'cloud_get_secret', arguments: { name: 'evm/treasury' } } }) + '\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'cloud_get_secret', arguments: { name: 'api/demo' } } }) + '\n');

    for (let i = 0; i < 40 && responses.length < 5; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    mcp.kill();
    assert.equal(responses.length, 5);
    assert.equal(responses[0].result.serverInfo.name, 'octracloud');
    assert.equal(responses[1].result.tools.length, 15);
    assert.match(responses[2].result.content[0].text, /0x000000000000000000000000000000000000dEaD/);
    assert.equal(responses[3].result.isError, true);
    assert.match(responses[3].result.content[0].text, /access denied/);
    assert.equal(responses[4].result.isError, undefined);
    assert.match(responses[4].result.content[0].text, /demo-token-123/);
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
  assert.match(b, /cloud_wallet_list/);
});
