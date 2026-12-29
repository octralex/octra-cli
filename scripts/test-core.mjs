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
import {
  buildSolanaTransferTx,
  encodeErc20Call,
  evmAddressFromPriv,
  keccak256,
  parseDecimalUnits,
  parseSolanaSecret,
  privToEvmPub64,
  signEvmPersonalMessage,
  signEvmTx1559,
  signSecp256k1,
  signSolanaMessage,
  signSolanaWireTx,
  verifySecp256k1
} from '../lib/chains.mjs';
import { buildCloudBriefing, inspectAllAgents } from '../lib/agents.mjs';
import * as sdk from '../index.mjs';
import { parseIntent, tryParseIntent } from '../lib/intents.mjs';
import { formatOctRaw, parseOctRaw, resolveNetwork } from '../lib/networks.mjs';
import { pingSession, sessionCall, startSessionServer } from '../lib/session.mjs';
import { parseMiniFlags } from '../lib/tui.mjs';
import { executeReadOnlyChainCall, generateExternalWallet, importExternalWallet, normalizeChain } from '../lib/wallets.mjs';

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

  const evm = generateExternalWallet('base');
  assert.equal(evm.chain, 'base');
  assert.ok(normalizeChain('base').validateAddress(evm.address));

  const oct = generateExternalWallet('octra');
  assert.ok(CIRCLE_RE.test(oct.address));
  assert.ok(normalizeChain('evm').validateAddress('0x000000000000000000000000000000000000dEaD'));
  assert.ok(normalizeChain('btc').validateAddress('bc1qw508d6qejxtdg4y5r3zarvary0c5xw7kv8f3t4'));
});

test('zero-dep EVM (Keccak, secp256k1, EIP-55, EIP-1559) and Solana (import, transfer, wire tx) cryptography', async () => {
  assert.equal(keccak256('').toString('hex'), 'c5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470');
  assert.equal(keccak256('transfer(address,uint256)').toString('hex').slice(0, 8), 'a9059cbb');
  assert.equal(encodeErc20Call('balanceOf', '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf').slice(0, 10), '0x70a08231');

  const priv1 = Buffer.from('0000000000000000000000000000000000000000000000000000000000000001', 'hex');
  assert.equal(evmAddressFromPriv(priv1), '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
  const impEvm = importExternalWallet({ chain: 'base', secretInput: '0x' + priv1.toString('hex') });
  assert.equal(impEvm.address, '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');

  const pub1 = privToEvmPub64(priv1);
  const digest = keccak256('octracloud-secp256k1-vector');
  const sig = signSecp256k1(digest, priv1);
  assert.equal(verifySecp256k1(digest, sig.r, sig.s, pub1), true);
  assert.equal(verifySecp256k1(keccak256('tampered'), sig.r, sig.s, pub1), false);

  const pmsg = signEvmPersonalMessage(priv1, 'Approve Base call');
  assert.equal(pmsg.address, '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
  assert.equal(pmsg.signature.length, 132);

  const tx = signEvmTx1559(priv1, {
    chainId: 8453,
    nonce: 3,
    maxPriorityFeePerGas: 1000000000n,
    maxFeePerGas: 2000000000n,
    gasLimit: 21000n,
    to: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
    value: parseDecimalUnits('0.01', 18),
    data: '0x'
  });
  assert.ok(tx.raw_tx.startsWith('0x02'));
  assert.equal(tx.tx_hash.length, 66);

  const sol = parseSolanaSecret('0x' + '22'.repeat(32));
  const impJson = importExternalWallet({ chain: 'solana', secretInput: JSON.stringify(Array.from(sol.keypair64)) });
  assert.equal(impJson.address, sol.address);
  const bad64 = Buffer.from(sol.keypair64);
  bad64[63] ^= 1;
  assert.throws(() => parseSolanaSecret(JSON.stringify(Array.from(bad64))), /does not match seed/);

  const solMsg = signSolanaMessage(sol.seed32, 'hello solana');
  assert.equal(solMsg.address, sol.address);
  assert.ok(solMsg.signature_b58.length >= 64);

  const solTx = buildSolanaTransferTx({
    seed32: sol.seed32,
    toAddress: sol.address,
    lamports: parseDecimalUnits('0.25', 9),
    recentBlockhash: sol.address
  });
  const resigned = signSolanaWireTx({ seed32: sol.seed32, txB64: solTx.raw_b64 });
  assert.equal(resigned.signature, solTx.signature);

  await assert.rejects(
    () => executeReadOnlyChainCall({ chain: 'base', method: 'eth_sendRawTransaction', params: ['0x02'] }),
    /read-only allowlist/
  );
  await assert.rejects(
    () => executeReadOnlyChainCall({ chain: 'solana', method: 'sendTransaction', params: ['AAAA'] }),
    /read-only allowlist/
  );

  const parsed = parseMiniFlags(['codex', '--handoff', '1', '--claim', '--print', 'Run this prompt']);
  assert.equal(parsed.opts.claim, true);
  assert.equal(parsed.opts.print, true);
  assert.equal(parsed.opts.handoff, '1');
  assert.deepEqual(parsed.pos, ['codex', 'Run this prompt']);
});

test('natural-language intent parser handles Octra, Circle, EVM, Solana, signing, handoffs, memory, and balances', () => {
  const octDest = generateWallet().address;
  const sOct = parseIntent(`send 2.5 oct to ${octDest}`);
  assert.equal(sOct.action, 'send');
  assert.equal(sOct.chain, 'octra');
  assert.equal(sOct.amount, '2.5');
  assert.equal(sOct.to, octDest);

  const sBase = parseIntent('send 0.01 eth on base from base-ops to 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
  assert.equal(sBase.action, 'send');
  assert.equal(sBase.chain, 'base');
  assert.equal(sBase.wallet, 'base-ops');

  const sSol = parseIntent('transfer 0.25 sol to 9y9zMj3x24r4d5QMq15KYVwptGz3yQEWUhpgP5hSHios');
  assert.equal(sSol.action, 'send');
  assert.equal(sSol.chain, 'solana');

  const vCirc = parseIntent(`view circle ${octDest} get_meta`);
  assert.equal(vCirc.action, 'circle_view');
  assert.equal(vCirc.method, 'get_meta');

  const cCirc = parseIntent(`call circle ${octDest} set_read_only [0]`);
  assert.equal(cCirc.action, 'circle_call');
  assert.deepEqual(cCirc.params, [0]);

  const sg = parseIntent('sign with octra: hello octra');
  assert.equal(sg.action, 'sign');
  assert.equal(sg.wallet, 'octra');
  assert.equal(sg.message, 'hello octra');

  const hf = parseIntent('handoff to codex: audit parser edge cases');
  assert.equal(hf.action, 'handoff_create');
  assert.equal(hf.to_agent, 'codex');

  const hfAntigravity = parseIntent('handoff to antigravity: audit rollout');
  assert.equal(hfAntigravity.action, 'handoff_create');
  assert.equal(hfAntigravity.to_agent, 'agy');

  const hfClaudeCode = parseIntent('handoff to claude code: review patch');
  assert.equal(hfClaudeCode.action, 'handoff_create');
  assert.equal(hfClaudeCode.to_agent, 'claude');

  const mem = parseIntent('remember projects/app: deployed v0.3.3');
  assert.equal(mem.action, 'ctx_put');
  assert.equal(mem.slot, 'projects/app');

  assert.equal(parseIntent('check balances').action, 'balances_all');
  assert.equal(parseIntent('what is my balance?').action, 'balances_all');
  assert.equal(parseIntent('my address').action, 'address');
  assert.equal(parseIntent('approve 3').action, 'approve_proposal');
  assert.equal(parseIntent('approve #3').id, 3);
  assert.equal(parseIntent('reject 4 too high').action, 'reject_proposal');
  assert.equal(parseIntent('reject 4 too high').reason, 'too high');
  assert.equal(parseIntent('balance octra').action, 'balance');
  assert.equal(parseIntent('list wallets').action, 'list_wallets');
  assert.equal(parseIntent('approvals').action, 'list_proposals');
  assert.equal(parseIntent('status').action, 'status');
  assert.equal(tryParseIntent('summarize my handoffs for me'), null);
  assert.throws(() => parseIntent('do something completely unsupported'), /could not parse intent/);
});

test('session daemon and 21-tool MCP server enforce secret policies, wallet opacity, intents, and approval queue', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-test-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const privHex = '0x' + '00'.repeat(31) + '01';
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
      if (name === 'evm/treasury') {
        return {
          sid: 1,
          name: 'evm/treasury',
          kind: 'wallet',
          chain: 'base',
          address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
          policy: 'owner-only',
          value: JSON.stringify({ format: 'evm-privkey-hex', private_key_hex: privHex })
        };
      }
      return { sid: 2, name, policy: 'agent-readable', value: 'demo-token-123' };
    },
    async listWallets() { return { total: 1, wallets: [{ sid: 1, name: 'evm/treasury', chain: 'base', address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf', has_signer: true, policy: 'owner-only' }] }; },
    async signWalletMessage(name, message) {
      const signed = signEvmPersonalMessage(Buffer.from(privHex.slice(2), 'hex'), message);
      return { wallet: name, chain: 'base', ...signed };
    }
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
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'cloud_wallet_propose_sign', arguments: { name: 'evm/treasury', message: 'Login to DEX', agent: 'claude', reason: 'Auth challenge' } } }) + '\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'cloud_wallet_proposals', arguments: { status: 'pending' } } }) + '\n');
    mcp.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'cloud_intent', arguments: { intent: 'status', agent: 'claude' } } }) + '\n');

    for (let i = 0; i < 40 && responses.length < 8; i++) {
      await new Promise((r) => setTimeout(r, 50));
    }
    mcp.kill();
    assert.equal(responses.length, 8);
    assert.equal(responses[0].result.serverInfo.name, 'octra');
    assert.equal(responses[1].result.tools.length, 21);
    assert.match(responses[2].result.content[0].text, /0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf/);
    assert.equal(responses[3].result.isError, true);
    assert.match(responses[3].result.content[0].text, /access denied/);
    assert.equal(responses[4].result.isError, undefined);
    assert.match(responses[4].result.content[0].text, /demo-token-123/);
    assert.match(responses[5].result.content[0].text, /pending_owner_approval/);
    assert.match(responses[6].result.content[0].text, /Login to DEX/);
    assert.ok(!responses[6].result.content[0].text.includes(privHex));
    assert.match(responses[7].result.content[0].text, /Test Cloud/);

    assert.equal((await pingSession(sockPath)).pending_approvals, 1);
    const approved = await sessionCall('wallet_approve', { id: 1 }, sockPath);
    assert.equal(approved.proposal.status, 'executed');
    assert.equal(approved.proposal.result.address, '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
    assert.equal((await pingSession(sockPath)).pending_approvals, 0);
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

  for (const sym of ['Rpc', 'Signer', 'AgentCloudClient', 'generateWallet', 'keccak256', 'signEvmTx1559', 'parseSolanaSecret', 'importExternalWallet', 'parseIntent', 'tryParseIntent', 'executeIntent', 'NETWORKS']) {
    assert.ok(sdk[sym], `missing SDK export ${sym}`);
  }
});
