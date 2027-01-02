#!/usr/bin/env node
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mockPinnedHttp, PUBLIC_DNS } from './mock-http.js';

const TEST_CORE_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-core-suite-'));
process.env.OCTRA_HOME = TEST_CORE_HOME;
process.env.OCTRA_CLOUD_HOME = TEST_CORE_HOME;
process.on('exit', () => {
  try {
    fs.rmSync(TEST_CORE_HOME, { recursive: true, force: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') process.emitWarning(err);
  }
});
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
} from '../lib/crypto.js';
import {
  buildSolanaTransferTx,
  deriveSnsDomainKey,
  encodeErc20Call,
  ensNamehash,
  evmAddressFromPriv,
  isOnEd25519Curve,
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
} from '../lib/chains.js';
import {
  buildModelPromptParams,
  buildSignedComputeRead,
  buildSignedResourceComputeParams,
  computeDomainHash,
  computeReadHash,
  extractComputeText,
  resourceComputeCertificateHash,
  resourceComputeInputHash,
  resourceComputeIntentHash,
  resourceComputeRequestHash,
  resourceComputeSelectionHash,
  resourceComputeValidatorSetHash,
  resourceComputeVoteHash,
  resourceComputeVoteId,
  verifyResourceComputeFinished,
  verifyValidatorSetProof
} from '../lib/compute.js';
import { buildCloudBriefing, buildTurnPrompt, inspectAllAgents, resolveAgentId } from '../lib/agents.js';
import * as sdk from '../index.js';
import { parseIntent, tryParseIntent } from '../lib/intents.js';
import { formatOctRaw, parseOctRaw, resolveNetwork } from '../lib/networks.js';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from '../lib/playbook.js';
import { LOCAL_ONLY_TAG, isLocalOnlyContext, isLocalOnlyHandoff } from '../lib/client.js';
import { executeTool } from '../lib/mcp.js';
import {
  isLoopbackUrl,
  localTaskOptions,
  probeLocalRuntimes,
  runLocalModelTurn,
  validateLocalModelConfig
} from '../lib/local-model.js';
import { deployPayloadJson } from '../lib/rpc.js';
import { pkcs8FromRawEd25519, verifyEd25519 } from '../lib/crypto.js';
import { pingSession, sessionCall, startSessionServer } from '../lib/session.js';
import { parseMiniFlags } from '../lib/tui.js';
import {
  executeReadOnlyChainCall,
  fetchExternalTxHistory,
  generateExternalWallet,
  importExternalWallet,
  normalizeChain,
  resolveEnsName,
  resolveSnsName,
  validateRecipientSyntax
} from '../lib/wallets.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'cli', 'cloud.js');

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

test('PW1, signed W2 ECDH, E2E3 AAD binding, HKDF secret subkey separation, and tamper rejection', async () => {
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
  const trust = { ownerAddress: owner.address, recipientPubB64: p256Agent.pubB64 };
  const w2 = await wrapEpochForMember(b1.raw, p256Agent.pubB64, circleId, 1, agent.address, owner);
  const uMem = await unwrapEpochForMember(w2, p256Agent.privKey, circleId, 1, agent.address, trust);
  assert.deepEqual(uMem.encKey, b1.encKey);
  await assert.rejects(
    unwrapEpochForMember(w2, p256Agent.privKey, circleId, 1, agent.address, { ...trust, ownerAddress: agent.address }),
    /owner/
  );
  await assert.rejects(wrapEpochForMember(b1.raw, p256Agent.pubB64, circleId, 1, agent.address), /owner signature/);
  await assert.rejects(() => unwrapEpochForMember(w2, p256Owner.privKey, circleId, 1, agent.address, trust));

  const ctxTag = computeSlotTag(b1.slotKey, 'api/token');
  const secTag = computeSecretTag(b1.slotKey, 'api/token');
  assert.notEqual(ctxTag, secTag);

  const secKey1 = deriveSecretSubkey(b1.encKey, circleId, 1);
  assert.notDeepEqual(secKey1, b1.encKey);
  const secCt = encryptJsonE2E3(secKey1, 1, { value: 'sk-live-secret' }, recordAad(circleId, 1, 'sec_val', `${secTag}:0`));
  assert.throws(() => decryptJsonE2E3(secCt, new Map([[1, b1.encKey]]), ep => recordAad(circleId, ep, 'sec_val', `${secTag}:0`)));
  const decSec = decryptJsonE2E3(secCt, new Map([[1, secKey1]]), ep => recordAad(circleId, ep, 'sec_val', `${secTag}:0`));
  assert.equal(decSec.data.value, 'sk-live-secret');

  const b2 = generateEpochBundle(b1.slotKey);
  const ct2 = encryptE2E3(b2.encKey, 2, 'epoch-2 secret', recordAad(circleId, 2, 'handoff'));
  assert.throws(() => decryptE2E3(ct2, new Map([[1, b1.encKey]]), ep => recordAad(circleId, ep, 'handoff')));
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
  assert.equal(verifySecp256k1(digest, sig.r, sig.s, Buffer.alloc(64)), false);
  assert.equal(verifySecp256k1(digest, sig.r, sig.s, Buffer.alloc(64, 1)), false);
  const offCurve = Buffer.from(pub1);
  offCurve[63] ^= 1;
  assert.equal(verifySecp256k1(digest, sig.r, sig.s, offCurve), false);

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

  for (const variant of [
    `"send 0.1 oct to ${octDest}"`,
    `send 0.1oct to ${octDest}`,
    `send .1 oct to ${octDest}.`,
    `send 0.1 oct ${octDest}`,
    `send ${octDest} 0.1 oct`,
    `can you send 0.1 oct to ${octDest}`
  ]) {
    const p = parseIntent(variant);
    assert.equal(p.action, 'send', variant);
    assert.equal(p.amount, '0.1', variant);
    assert.equal(p.to, octDest, variant);
  }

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

  const hfGemini = parseIntent('handoff to gemini: test in-chat approvals');
  assert.equal(hfGemini.action, 'handoff_create');
  assert.equal(hfGemini.to_agent, 'agy');
  assert.equal(resolveAgentId('gemini'), 'agy');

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

test('session daemon and 24-tool MCP server enforce secret policies, wallet opacity, intents, docs lookup, compute quotes, and approval queue', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octracloud-test-'));
  const prevOctraHome = process.env.OCTRA_HOME;
  const prevCloudHome = process.env.OCTRA_CLOUD_HOME;
  process.env.OCTRA_HOME = tmpDir;
  process.env.OCTRA_CLOUD_HOME = tmpDir;
  const sockPath = path.join(tmpDir, 'session.sock');
  const privHex = '0x' + '00'.repeat(31) + '01';
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    signer: { address: generateWallet().address },
    handle: 'owner',
    keyEpoch: 1,
    async getStatus() {
      return { ok: true, circle_id: this.circleId, info: { name: 'Test Cloud' } };
    },
    async listContexts() {
      return { total: 1, contexts: [{ cid: 1, slot: 'core/readme', title: 'Readme', body: 'hello' }] };
    },
    async listHandoffs() {
      return { total: 1, handoffs: [{ hid: 1, status: 'open', title: 'Next task', to_agent: 'codex' }] };
    },
    async listSecrets() {
      return {
        total: 2,
        secrets: [
          { sid: 1, name: 'evm/treasury', kind: 'wallet', policy: 'owner-only' },
          { sid: 2, name: 'api/demo', kind: 'secret', policy: 'agent-readable' }
        ]
      };
    },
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
    async listWallets() {
      return {
        total: 1,
        wallets: [
          {
            sid: 1,
            name: 'evm/treasury',
            chain: 'base',
            address: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
            has_signer: true,
            policy: 'owner-only'
          }
        ]
      };
    },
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
      env: { ...process.env, OCTRA_CLOUD_SOCK: sockPath, OCTRA_HOME: tmpDir, OCTRA_CLOUD_HOME: tmpDir },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    const responses = [];
    let buf = '';
    mcp.stdout.on('data', d => {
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
    mcp.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'cloud_wallet_list', arguments: {} } }) + '\n'
    );
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: { name: 'cloud_get_secret', arguments: { name: 'evm/treasury' } }
      }) + '\n'
    );
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 5,
        method: 'tools/call',
        params: { name: 'cloud_get_secret', arguments: { name: 'api/demo' } }
      }) + '\n'
    );
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: {
          name: 'cloud_wallet_propose_sign',
          arguments: { name: 'evm/treasury', message: 'Login to DEX', agent: 'claude', reason: 'Auth challenge' }
        }
      }) + '\n'
    );
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 7,
        method: 'tools/call',
        params: { name: 'cloud_wallet_proposals', arguments: { status: 'pending' } }
      }) + '\n'
    );
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 8,
        method: 'tools/call',
        params: { name: 'cloud_intent', arguments: { intent: 'status', agent: 'claude' } }
      }) + '\n'
    );
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 9,
        method: 'tools/call',
        params: {
          name: 'cloud_circle_propose_compute',
          arguments: {
            circle_id: fakeClient.circleId,
            method_name: 'infer',
            params: ['hello'],
            graph_root: '11'.repeat(32),
            model_root: '22'.repeat(32),
            program_root: '33'.repeat(32),
            executor_root: '44'.repeat(32),
            unit_price: '1',
            fee_cap: '2000000000',
            agent: 'claude',
            reason: 'Run onchain Qwen inference'
          }
        }
      }) + '\n'
    );

    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: { name: 'cloud_docs', arguments: { action: 'search', query: 'bridging wOCT' } }
      }) + '\n'
    );
    mcp.stdin.write(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 11,
        method: 'tools/call',
        params: { name: 'cloud_docs', arguments: { action: 'get', page: 'bridge' } }
      }) + '\n'
    );

    for (let i = 0; i < 40 && responses.length < 11; i++) {
      await new Promise(r => setTimeout(r, 50));
    }
    mcp.kill();
    assert.equal(responses.length, 11);
    assert.equal(responses[0].result.serverInfo.name, 'octra');
    assert.equal(responses[1].result.tools.length, 24);
    assert.match(responses[9].result.content[0].text, /ethereum bridge/);
    assert.match(responses[9].result.content[0].text, /reference documentation only/);
    assert.match(responses[10].result.content[0].text, /0x4647e1fE715c9e23959022C2416C71867F5a6E80/);
    assert.match(responses[2].result.content[0].text, /0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf/);
    assert.equal(responses[3].result.isError, true);
    assert.match(responses[3].result.content[0].text, /access denied/);
    assert.equal(responses[4].result.isError, undefined);
    assert.match(responses[4].result.content[0].text, /demo-token-123/);
    assert.match(responses[5].result.content[0].text, /pending_owner_approval/);
    assert.match(responses[6].result.content[0].text, /Login to DEX/);
    assert.ok(!responses[6].result.content[0].text.includes(privHex));
    assert.match(responses[7].result.content[0].text, /Test Cloud/);
    assert.match(responses[8].result.content[0].text, /pending_owner_approval/);
    assert.match(responses[8].result.content[0].text, /"kind": "compute"/);

    assert.equal((await pingSession(sockPath)).pending_approvals, 2);
    await assert.rejects(sessionCall('wallet_approve', { id: 1 }, sockPath), /owner approval token/);
    const approved = await sessionCall('wallet_approve', { id: 1, owner_token: srv.ownerToken }, sockPath);
    assert.equal(approved.proposal.status, 'executed');
    assert.equal(approved.proposal.result.address, '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf');
    assert.equal((await pingSession(sockPath)).pending_approvals, 1);
  } finally {
    if (prevOctraHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevOctraHome;
    if (prevCloudHome === undefined) delete process.env.OCTRA_CLOUD_HOME;
    else process.env.OCTRA_CLOUD_HOME = prevCloudHome;
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('agent briefing builder & subscription inspector work for claude, codex, kimi, agy', () => {
  const prevPath = process.env.PATH;
  const emptyBin = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-empty-path-'));
  let subs;
  try {
    process.env.PATH = emptyBin;
    subs = inspectAllAgents();
  } finally {
    process.env.PATH = prevPath;
    fs.rmSync(emptyBin, { recursive: true, force: true });
  }
  assert.deepEqual(
    subs.map(s => s.id),
    ['claude', 'codex', 'kimi', 'agy']
  );
  const b = buildCloudBriefing({
    circleId: generateWallet().address,
    agentId: 'codex',
    contexts: [{ cid: 1, rev: 2, slot: 'infra/ops', title: 'Ops', agent: 'claude', tags: ['devnet'], body: 'Encrypted notes' }],
    handoff: {
      hid: 3,
      status: 'open',
      priority: 'high',
      from_agent: 'claude',
      to_agent: 'codex',
      title: 'Audit parser',
      summary: 'Check bounds',
      next_steps: ['run tests']
    },
    recentChat: [
      { kind: 'you / codex', text: 'check handoff #3' },
      { kind: 'codex', text: 'Found it' }
    ]
  });
  assert.match(b, /infra\/ops/);
  assert.match(b, /cloud_wallet_list/);
  assert.match(b, /cloud_circle_propose_compute/);
  assert.match(b, /Recent Workspace Chat/);
  assert.match(b, /check handoff #3/);
  assert.match(b, /https:\/\/octrascan\.io\/tx\.html\?hash=/);
  const bDev = buildCloudBriefing({ circleId: generateWallet().address, agentId: 'codex', networkId: 'devnet' });
  assert.match(bDev, /https:\/\/devnet\.octrascan\.io\/tx\.html\?hash=/);

  const pbMain = buildAgentsPlaybook({ cloudName: 'prod', networkId: 'mainnet', circleId: generateWallet().address });
  assert.match(pbMain, /https:\/\/octrascan\.io\/tx\.html\?hash=/);
  assert.match(pbMain, /circle privacy: unknown/);
  assert.ok(Buffer.byteLength(pbMain, 'utf8') < 14000);
  const pbPub = buildAgentsPlaybook({
    cloudName: 'prod',
    networkId: 'mainnet',
    circleId: generateWallet().address,
    privacyClass: 'public'
  });
  assert.match(pbPub, /circle privacy: public/);
  const bWithPb = buildCloudBriefing({
    circleId: generateWallet().address,
    agentId: 'claude',
    networkId: 'mainnet',
    contexts: [{ cid: 1, rev: 1, slot: AGENTS_PLAYBOOK_SLOT, title: 'AGENTS.md', body: 'CUSTOM PLAYBOOK' }]
  });
  assert.match(bWithPb, /CUSTOM PLAYBOOK/);
  assert.doesNotMatch(bWithPb, /## 1\. Workspace & Network/);
  assert.match(bWithPb, /## octra protocol & docs reference/);
  assert.match(bWithPb, /https:\/\/bridge\.octra\.org\//);
  assert.match(bWithPb, /0x4647e1fE715c9e23959022C2416C71867F5a6E80/);
  assert.match(bWithPb, /0xE7eD69b852fd2a1406080B26A37e8E04e7dA4caE/);
  assert.match(bWithPb, /oct5MrNfjiXFNRDLwsodn8Zm9hDKNGAYt3eQDCQ52bSpCHq/);
  assert.match(bWithPb, /https:\/\/docs\.octra\.org\/oct-docs\/bridging\//);
  assert.match(bWithPb, /burnToOctra/);

  const longReply = 'START ' + 'x'.repeat(3500) + ' Want me to pull it up here?';
  const tp = buildTurnPrompt('yes', [
    { kind: 'you / claude code', text: 'find my first response' },
    { kind: 'claude code', text: longReply }
  ]);
  assert.match(tp, /Want me to pull it up here\?/);
  assert.match(tp, /Latest user message:\nyes$/);

  const depScoped = JSON.parse(deployPayloadJson('AAAA'));
  assert.equal(depScoped.privacy_class, 'scoped');
  assert.equal(depScoped.browser_mode, 'native_sealed');
  assert.equal(depScoped.resource_mode, 'sealed_read');
  const depPublic = JSON.parse(deployPayloadJson('AAAA', { privacyClass: 'public' }));
  assert.equal(depPublic.privacy_class, 'public');
  assert.equal(depPublic.browser_mode, 'gateway_allowed');
  assert.equal(depPublic.resource_mode, 'public_resources');

  for (const sym of [
    'Rpc',
    'Signer',
    'AgentCloudClient',
    'generateWallet',
    'keccak256',
    'signEvmTx1559',
    'parseSolanaSecret',
    'importExternalWallet',
    'parseIntent',
    'tryParseIntent',
    'executeIntent',
    'NETWORKS',
    'runResourceCompute',
    'verifyResourceComputeFinished',
    'verifyValidatorSetProof',
    'resourceComputeIntentHash',
    'resourceComputeSelectionHash',
    'buildSignedResourceComputeParams'
  ]) {
    assert.ok(sdk[sym], `missing SDK export ${sym}`);
  }
});

test('Resource Compute signing, 5-key offer_id selection, dual validator-set domains, quorum certificates, and tamper rejections', async () => {
  const cryptoMod = await import('node:crypto');
  const callerW = generateWallet();
  const callerSigner = { address: callerW.address, pubB64: callerW.public_key, key: pkcs8FromRawEd25519(callerW.private_key) };
  const circleId = generateWallet().address;
  const graphRoot = '11'.repeat(32);
  const modelRoot = '22'.repeat(32);
  const programRoot = '33'.repeat(32);
  const executorRoot = '44'.repeat(32);
  const stateRoot = '55'.repeat(32);
  const sessionId = '66'.repeat(32);
  const challenge = '77'.repeat(32);
  const offerId = '88'.repeat(32);
  const evidenceRoot = '99'.repeat(32);
  const score = 'aa'.repeat(32);
  const traceRoot = 'bb'.repeat(32);

  const vals = Array.from({ length: 4 }, () => {
    const w = generateWallet();
    return { address: w.address, pubkey: w.public_key, key: pkcs8FromRawEd25519(w.private_key) };
  })
    .sort((a, b) => (a.address < b.address ? -1 : 1))
    .map((v, i) => ({ ...v, weight: String((i + 1) * 1000000) }));
  const totalWeight = vals.reduce((acc, v) => acc + BigInt(v.weight), 0n);
  const quorumWeight = (totalWeight * 2n) / 3n + 1n;

  const makeProof = (domain = 'octra:consensus_validator_set:v2', weighted = true, extra = {}) => {
    const proof = {
      version: 'octra-validator-set-proof-v4',
      chain_id: 'octra-devnet-9871-cluster',
      n: vals.length,
      f: 1,
      quorum: 3,
      weighted,
      ...(weighted ? { total_weight: totalWeight.toString(), quorum_weight: quorumWeight.toString() } : {}),
      validators: vals.map(v =>
        weighted ? { address: v.address, pubkey: v.pubkey, weight: v.weight } : { address: v.address, pubkey: v.pubkey }
      ),
      ...extra
    };
    proof.validator_set_hash = resourceComputeValidatorSetHash(proof, null, domain).toString('hex');
    return proof;
  };

  const proofV2 = makeProof('octra:consensus_validator_set:v2', true);
  assert.equal(verifyValidatorSetProof(proofV2).validator_set_domain, 'octra:consensus_validator_set:v2');
  const proofWeights = makeProof('octra:validator_set:weights', true);
  assert.equal(verifyValidatorSetProof(proofWeights).validator_set_domain, 'octra:validator_set:weights');
  const proofV1 = makeProof('octra:consensus_validator_set:v1', false);
  assert.equal(verifyValidatorSetProof(proofV1).validator_set_domain, 'octra:consensus_validator_set:v1');
  const proofMembers = makeProof('octra:validator_set:members', false);
  assert.equal(verifyValidatorSetProof(proofMembers).validator_set_domain, 'octra:validator_set:members');

  const reliefW = generateWallet();
  const proofRelief = makeProof('octra:consensus_validator_set:v2', true, {
    authors: { height: '100', validators: [{ address: reliefW.address, pubkey: reliefW.public_key, weight: '500' }] }
  });
  assert.equal(verifyValidatorSetProof(proofRelief).validator_set_hash, proofRelief.validator_set_hash);
  assert.throws(() => verifyValidatorSetProof(proofV2, { expectedValidatorSetHash: '00'.repeat(32) }), /pinned trust anchor/);
  assert.throws(
    () =>
      verifyValidatorSetProof({
        ...proofV2,
        validators: [{ ...proofV2.validators[0], weight: '9'.repeat(80) }, ...proofV2.validators.slice(1)]
      }),
    /weight digit limit/
  );

  const baseIntent = {
    chain_id: 'octra-devnet-9871-cluster',
    circle_id: circleId,
    model_epoch: 1000n,
    model_state_root: stateRoot,
    graph_root: graphRoot,
    model_root: modelRoot,
    program_root: programRoot,
    executor_root: executorRoot,
    caller: callerW.address,
    caller_public_key: callerW.public_key,
    session_id: sessionId,
    sequence: 0n,
    valid_until: 1064n,
    fuel_limit: 2000000000,
    guest_bytes: 67108864,
    memory_bytes: 1073741824,
    unit_price: 2n,
    fee_cap: 4000000000n,
    method_name: 'infer',
    params_json: '["what is 2+2?"]',
    max_output_bytes: 65536
  };
  const signed = buildSignedResourceComputeParams(baseIntent, callerSigner);
  assert.equal(verifyEd25519(callerW.public_key, resourceComputeIntentHash(baseIntent), signed.params.caller_signature), true);
  const validDigest = resourceComputeIntentHash(baseIntent);
  for (const malformed of [
    signed.params.caller_signature + ' ',
    ' ' + signed.params.caller_signature,
    signed.params.caller_signature + '\n',
    signed.params.caller_signature.replace(/=+$/, ''),
    signed.params.caller_signature.replace(/=+$/, '=')
  ]) {
    assert.equal(verifyEd25519(callerW.public_key, validDigest, malformed), false);
  }
  assert.equal(verifyEd25519(callerW.public_key + '\n', validDigest, signed.params.caller_signature), false);
  assert.throws(() => resourceComputeIntentHash({ ...baseIntent, fee_cap: 100n }), /fee limit/);
  assert.throws(() => resourceComputeIntentHash({ ...baseIntent, guest_bytes: 70000 }), /pages/);
  assert.throws(() => resourceComputeIntentHash({ ...baseIntent, valid_until: 999n }), /expiry/);

  const readSigned = buildSignedComputeRead(
    {
      chain_id: baseIntent.chain_id,
      node_id: vals[0].address,
      caller: callerW.address,
      public_key: callerW.public_key,
      job_id: 'cc'.repeat(32),
      epoch_id: 1001n,
      expires_epoch: 1017n
    },
    callerSigner
  );
  assert.equal(
    verifyEd25519(
      callerW.public_key,
      computeReadHash({ ...readSigned, public_key: callerW.public_key }),
      readSigned.caller_signature
    ),
    true
  );
  assert.throws(() => computeReadHash({ ...readSigned, public_key: callerW.public_key, expires_epoch: 1018n }), /scope refused/);

  const members = vals.map(v => ({
    node_id: v.address,
    graph_root: graphRoot,
    model_root: modelRoot,
    program_root: programRoot,
    executor_root: executorRoot,
    evidence_root: evidenceRoot,
    score
  }));
  const sel5 = { offer_id: offerId, target_epoch: '1001', challenge, members, root: '' };
  sel5.root = resourceComputeSelectionHash(sel5).toString('hex');
  const sel4 = { target_epoch: '1001', challenge, members, root: '' };
  sel4.root = resourceComputeSelectionHash(sel4).toString('hex');
  assert.notEqual(sel5.root, sel4.root);
  assert.throws(() => resourceComputeSelectionHash({ ...sel5, extra: 1 }), /selection fields differ/);
  assert.throws(
    () => resourceComputeSelectionHash({ ...sel5, members: [{ ...members[0], node_id: 'not-a-circle' }, ...members.slice(1)] }),
    /member fields differ/
  );

  const buildFinished = (selection, proofObj, outputJson = '{"text":"4"}', fuelUsed = '500000') => {
    const inputHash = resourceComputeInputHash(baseIntent.method_name, baseIntent.params_json).toString('hex');
    const inputBytes = Buffer.byteLength(baseIntent.method_name, 'utf8') + Buffer.byteLength(baseIntent.params_json, 'utf8');
    const request = {
      chain_id: baseIntent.chain_id,
      epoch_id: '1001',
      expires_epoch: '1064',
      validator_set_root: proofObj.validator_set_hash,
      selection_root: selection.root,
      circle_id: circleId,
      state_root: stateRoot,
      model_epoch: '1000',
      model_state_root: stateRoot,
      graph_root: graphRoot,
      model_root: modelRoot,
      program_root: programRoot,
      executor_root: executorRoot,
      caller: callerW.address,
      session_id: sessionId,
      sequence: '0',
      input_hash: inputHash,
      input_bytes: inputBytes,
      max_output_bytes: baseIntent.max_output_bytes,
      fuel_limit: baseIntent.fuel_limit,
      guest_bytes: baseIntent.guest_bytes,
      memory_bytes: baseIntent.memory_bytes,
      unit_price: baseIntent.unit_price.toString(),
      fee_cap: baseIntent.fee_cap.toString()
    };
    const requestId = resourceComputeRequestHash(request).toString('hex');
    const outputBuf = Buffer.from(outputJson, 'utf8');
    const outputHash = computeDomainHash('octra:resource_compute_output', outputBuf).toString('hex');
    const chosen = vals.slice(1);
    const votes = [];
    const signers = [];
    let signedWeight = 0n;
    for (const v of chosen) {
      const vote = {
        request_id: requestId,
        node_id: v.address,
        output_hash: outputHash,
        trace_root: traceRoot,
        output_bytes: outputBuf.length,
        steps: fuelUsed,
        operations: '1000000',
        signature: ''
      };
      const vh = resourceComputeVoteHash(vote);
      vote.signature = cryptoMod.sign(null, vh, v.key).toString('base64');
      votes.push(vote);
      signers.push({ node_id: v.address, weight: v.weight, vote_id: resourceComputeVoteId(vote).toString('hex') });
      signedWeight += BigInt(v.weight);
    }
    const certificate = {
      request_id: requestId,
      output_hash: outputHash,
      trace_root: traceRoot,
      output_bytes: outputBuf.length,
      steps: fuelUsed,
      operations: '1000000',
      signed_weight: signedWeight.toString(),
      signer_count: signers.length,
      signers,
      votes,
      root: ''
    };
    certificate.root = resourceComputeCertificateHash(certificate).toString('hex');
    const maxQ = baseIntent.unit_price * BigInt(baseIntent.fuel_limit);
    const usedQ = baseIntent.unit_price * BigInt(fuelUsed);
    return {
      status: 'finished',
      request,
      selection,
      certificate,
      output_json: outputJson,
      quote: { used: usedQ.toString(), unused: (maxQ - usedQ).toString() }
    };
  };

  const pin = { expectedValidatorSetHash: proofV2.validator_set_hash };
  assert.throws(() => verifyResourceComputeFinished(buildFinished(sel5, proofV2), proofV2, baseIntent), /trusted validator/);
  const ok5 = verifyResourceComputeFinished(buildFinished(sel5, proofV2), proofV2, baseIntent, pin);
  assert.equal(ok5.verified, true);
  assert.equal(ok5.text, '4');
  assert.equal(ok5.certificate.signer_count, 3);
  assert.equal(ok5.selection.offer_id, offerId);
  assert.equal(ok5.quote.used, '1000000');

  const ok4 = verifyResourceComputeFinished(buildFinished(sel4, proofWeights), proofWeights, baseIntent, {
    expectedValidatorSetHash: proofWeights.validator_set_hash
  });
  assert.equal(ok4.verified, true);
  assert.equal(ok4.selection.offer_id, null);

  const tamperedOut = buildFinished(sel5, proofV2);
  tamperedOut.output_json = '{"text":"5"}';
  assert.throws(() => verifyResourceComputeFinished(tamperedOut, proofV2, baseIntent, pin), /output binding/);

  const tamperedSig = buildFinished(sel5, proofV2);
  const badSigBuf = Buffer.from(tamperedSig.certificate.votes[0].signature, 'base64');
  badSigBuf[0] ^= 0xff;
  tamperedSig.certificate.votes[0].signature = badSigBuf.toString('base64');
  assert.throws(() => verifyResourceComputeFinished(tamperedSig, proofV2, baseIntent, pin), /vote signature refused/);

  const tamperedQuote = buildFinished(sel5, proofV2);
  tamperedQuote.quote.used = '1';
  assert.throws(() => verifyResourceComputeFinished(tamperedQuote, proofV2, baseIntent, pin), /quote differs/);

  const lowQuorum = buildFinished(sel5, proofV2);
  lowQuorum.certificate.votes.pop();
  lowQuorum.certificate.signers.pop();
  lowQuorum.certificate.signer_count = 2;
  assert.throws(() => verifyResourceComputeFinished(lowQuorum, proofV2, baseIntent, pin), /certificate fields differ/);

  assert.equal(extractComputeText('{"choices":[{"message":{"content":"hi"}}]}'), 'hi');
  assert.equal(buildModelPromptParams('hello "world"', '{"prompt":"{{prompt}}"}'), '{"prompt":"hello \\"world\\""}');
});

test('local-only isolation keeps private notes, private handoffs, and local chat invisible to cloud agents', async () => {
  const sharedCtx = { cid: 1, rev: 1, slot: 'team/shared', title: 'Shared', tags: ['shared'], body: 'public to agents' };
  const privateCtx = {
    cid: 2,
    rev: 1,
    slot: 'private/vault-plan',
    title: 'Private plan',
    tags: [LOCAL_ONLY_TAG],
    body: 'never send to cloud'
  };
  const sharedHf = {
    hid: 1,
    status: 'open',
    priority: 'normal',
    from_agent: 'owner',
    to_agent: 'codex',
    title: 'Public task',
    summary: 'ok'
  };
  const privateHf = {
    hid: 2,
    status: 'open',
    priority: 'high',
    from_agent: 'owner',
    to_agent: 'local',
    title: 'Private task',
    private: true,
    summary: 'local only summary'
  };

  assert.equal(isLocalOnlyContext(sharedCtx), false);
  assert.equal(isLocalOnlyContext(privateCtx), true);
  assert.equal(isLocalOnlyHandoff(sharedHf), false);
  assert.equal(isLocalOnlyHandoff(privateHf), true);

  const cloudBrief = buildCloudBriefing({
    circleId: generateWallet().address,
    agentId: 'codex',
    contexts: [sharedCtx, privateCtx],
    openHandoffs: [sharedHf, privateHf],
    recentChat: [
      { kind: 'you / codex', text: 'shared question' },
      { kind: 'you / local', text: 'top secret local prompt' },
      { kind: 'local (qwen3:8b)', text: 'top secret local answer' }
    ]
  });
  assert.match(cloudBrief, /team\/shared/);
  assert.match(cloudBrief, /Public task/);
  assert.match(cloudBrief, /shared question/);
  assert.doesNotMatch(cloudBrief, /private\/vault-plan|never send to cloud|Private task|local only summary|top secret local/);

  const localBrief = buildCloudBriefing({
    circleId: generateWallet().address,
    agentId: 'local',
    contexts: [sharedCtx, privateCtx],
    openHandoffs: [sharedHf, privateHf],
    recentChat: [
      { kind: 'you / local', text: 'top secret local prompt' },
      { kind: 'local (qwen3:8b)', text: 'top secret local answer' }
    ]
  });
  assert.match(localBrief, /private\/vault-plan/);
  assert.match(localBrief, /never send to cloud/);
  assert.match(localBrief, /Private task/);
  assert.match(localBrief, /top secret local prompt/);

  const cloudTurn = buildTurnPrompt('continue', [
    { kind: 'you / claude code', text: 'check repo' },
    { kind: 'you / local', text: 'private local thought' },
    { kind: 'local (qwen3:8b)', text: 'private local reply' }
  ]);
  assert.match(cloudTurn, /check repo/);
  assert.doesNotMatch(cloudTurn, /private local/);

  const localTurn = buildTurnPrompt(
    'continue',
    [
      { kind: 'you / local', text: 'private local thought' },
      { kind: 'local (qwen3:8b)', text: 'private local reply' }
    ],
    '',
    { includeLocal: true }
  );
  assert.match(localTurn, /private local thought/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-model-iso-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const contexts = [sharedCtx, privateCtx];
  const handoffs = [sharedHf, privateHf];
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    signer: { address: generateWallet().address },
    handle: 'owner',
    keyEpoch: 1,
    async getStatus() {
      return { ok: true, circle_id: this.circleId, info: { name: 'Iso Cloud' } };
    },
    async listContexts() {
      return { total: contexts.length, contexts: [...contexts] };
    },
    async getContext(slot) {
      return contexts.find(c => c.slot === slot) || null;
    },
    async putContext(spec) {
      return { cid: 9, rev: 2, slot: spec.slot };
    },
    async listHandoffs() {
      return { total: handoffs.length, handoffs: [...handoffs] };
    },
    async getHandoff(hid) {
      return handoffs.find(h => h.hid === hid) || null;
    },
    async claimHandoff(hid) {
      return { hid, status: 'claimed' };
    },
    async addHandoffNote(hid) {
      return { hid, note_id: 1 };
    },
    async updateHandoffStatus(hid, status) {
      return { hid, status };
    }
  };
  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 120, writePid: false });
  try {
    const cloudList = await executeTool('cloud_list_contexts', {}, { callerScope: 'cloud', sockPath });
    assert.deepEqual(
      cloudList.contexts.map(c => c.slot),
      ['team/shared']
    );
    await assert.rejects(
      executeTool('cloud_get_context', { slot: 'private/vault-plan' }, { callerScope: 'cloud', sockPath }),
      /local-only/
    );
    await assert.rejects(
      executeTool(
        'cloud_put_context',
        { slot: 'private/vault-plan', title: 'Overwrite', body: 'x' },
        { callerScope: 'cloud', sockPath }
      ),
      /local-only/
    );
    await assert.rejects(
      executeTool(
        'cloud_intent',
        { intent: 'remember private/vault-plan: overwrite', agent: 'claude' },
        { callerScope: 'cloud', sockPath }
      ),
      /local-only/
    );

    const cloudHfs = await executeTool('cloud_list_handoffs', {}, { callerScope: 'cloud', sockPath });
    assert.deepEqual(
      cloudHfs.handoffs.map(h => h.hid),
      [1]
    );
    await assert.rejects(executeTool('cloud_get_handoff', { hid: 2 }, { callerScope: 'cloud', sockPath }), /local-only/);
    await assert.rejects(
      executeTool('cloud_claim_handoff', { hid: 2, agent: 'codex' }, { callerScope: 'cloud', sockPath }),
      /local-only/
    );
    await assert.rejects(
      executeTool('cloud_add_handoff_note', { hid: 2, agent: 'codex', body: 'hi' }, { callerScope: 'cloud', sockPath }),
      /local-only/
    );
    await assert.rejects(
      executeTool('cloud_complete_handoff', { hid: 2, agent: 'codex', summary: 'done' }, { callerScope: 'cloud', sockPath }),
      /local-only/
    );

    const scope = { callerScope: 'local', defaultAgent: 'local', sockPath };
    assert.equal((await executeTool('cloud_list_contexts', {}, scope)).contexts.length, 1);
    await assert.rejects(executeTool('cloud_get_context', { slot: 'private/vault-plan' }, scope), /local-only/);
    assert.equal((await executeTool('cloud_list_handoffs', {}, scope)).handoffs.length, 1);
    await assert.rejects(executeTool('cloud_get_handoff', { hid: 2 }, scope), /local-only/);
    const owner = { owner_token: srv.ownerToken };
    assert.equal((await sessionCall('ctx_get', { ...owner, slot: 'private/vault-plan' }, sockPath)).body, 'never send to cloud');
    assert.equal((await sessionCall('handoff_get', { ...owner, hid: 2 }, sockPath)).private, true);
  } finally {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('local OpenAI-compatible runtime validates URLs, probes runtimes, runs multi-round MCP tool calls, and falls back when tools are unsupported', async t => {
  assert.equal(isLoopbackUrl('http://127.0.0.1:11434/v1'), true);
  assert.equal(isLoopbackUrl('http://localhost:8080/v1'), true);
  assert.equal(isLoopbackUrl('http://[::1]:1234/v1'), true);
  assert.equal(isLoopbackUrl('http://example.com/v1'), false);

  assert.throws(() => validateLocalModelConfig({ url: 'http://remote.example/v1', model: 'qwen3:8b' }), /https:\/\//i);
  assert.equal(
    validateLocalModelConfig({ url: 'http://127.0.0.1:11434/v1/', model: 'qwen3:8b' }).url,
    'http://127.0.0.1:11434/v1'
  );
  assert.equal(
    validateLocalModelConfig({ url: 'https://gpu.example/v1/chat/completions', model: 'qwen3:8b' }).url,
    'https://gpu.example/v1'
  );
  assert.equal(
    validateLocalModelConfig({ url: 'http://10.0.0.5:8000/v1', model: 'qwen3:8b', allow_insecure: true }).allow_insecure,
    true
  );

  let mode = 'tools';
  let calls = 0;
  let seenAuth = '';
  const mockServer = http.createServer(async (req, res) => {
    seenAuth = req.headers.authorization || '';
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'qwen3:8b' }] }));
      return;
    }
    if (req.url === '/v1/chat/completions') {
      let body = '';
      for await (const chunk of req) body += chunk;
      const payload = JSON.parse(body);
      calls++;
      if (mode === 'fallback' && payload.tools) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: { message: 'tools not supported' } }));
        return;
      }
      if (mode === 'tools' && calls === 1) {
        assert.ok(Array.isArray(payload.tools) && payload.tools.length === 24);
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            choices: [
              {
                message: {
                  role: 'assistant',
                  content: null,
                  tool_calls: [
                    { id: 'tc1', type: 'function', function: { name: 'cloud_list_contexts', arguments: '{}' } },
                    {
                      id: 'tc2',
                      type: 'function',
                      function: {
                        name: 'cloud_wallet_propose_sign',
                        arguments: JSON.stringify({ name: 'octra', message: 'attest', reason: 'test' })
                      }
                    }
                  ]
                }
              }
            ]
          })
        );
        return;
      }
      const toolMsgs = (payload.messages || []).filter(m => m.role === 'tool');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content:
                  mode === 'tools'
                    ? 'Read ' + toolMsgs.length + ' tools and queued sign proposal.'
                    : 'Fallback answer without tools.'
              }
            }
          ]
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });

  t.after(() => {
    if (mockServer.listening) return new Promise(resolve => mockServer.close(resolve));
  });
  await new Promise((resolve, reject) => {
    mockServer.once('error', reject);
    mockServer.listen(0, '127.0.0.1', resolve);
  });
  const { port } = mockServer.address();
  const baseUrl = `http://127.0.0.1:${port}/v1`;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-model-run-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    signer: { address: generateWallet().address },
    handle: 'owner',
    keyEpoch: 1,
    primaryOctraWalletMeta() {
      return { name: 'octra', chain: 'octra-devnet', address: this.signer.address, is_primary: true, has_signer: true };
    },
    async listContexts() {
      return {
        total: 1,
        contexts: [{ cid: 1, slot: 'private/notes', title: 'Private', tags: [LOCAL_ONLY_TAG], body: 'secret plan' }]
      };
    },
    async getSecret(name) {
      if (name === 'local/token') return { name, kind: 'secret', policy: 'agent-readable', value: 'bearer-xyz' };
      return null;
    }
  };
  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 120, writePid: false });
  try {
    const probed = await probeLocalRuntimes({ probes: [{ runtime: 'mock', url: baseUrl }], timeoutMs: 1500 });
    assert.equal(probed.length, 1);
    assert.deepEqual(probed[0].models, ['qwen3:8b']);

    const turn = await runLocalModelTurn({
      config: { url: baseUrl, model: 'qwen3:8b', token_secret: 'local/token' },
      prompt: 'Check private notes and propose signing attest',
      sessionSock: sockPath,
      client: fakeClient
    });
    assert.equal(seenAuth, 'Bearer bearer-xyz');
    assert.equal(turn.tool_calls.length, 2);
    assert.ok(turn.tool_calls.every(c => c.ok));
    assert.equal(turn.stdout, 'Read 2 tools and queued sign proposal.');
    const props = await sessionCall('wallet_proposals', { status: 'pending' }, sockPath);
    assert.equal(props.proposals.length, 1);
    assert.equal(props.proposals[0].agent, 'local');
    assert.equal(props.proposals[0].message, 'attest');

    mode = 'fallback';
    const fb = await runLocalModelTurn({
      config: { url: baseUrl, model: 'qwen3:8b' },
      prompt: 'Say hi',
      sessionSock: sockPath,
      client: fakeClient
    });
    assert.match(fb.stdout, /Fallback answer without tools\./);
    assert.match(fb.stdout, /does not support tool calling/);
  } finally {
    await srv.close();
    await new Promise(resolve => mockServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('the local model receives a selected handoff and only claims it when requested', async t => {
  const config = { url: 'http://localhost:11434/v1', model: 'test', max_tool_rounds: 0 };
  assert.throws(() => localTaskOptions({ handoff: true }), /handoff ID/);
  assert.throws(() => localTaskOptions({ handoff: 0 }), /handoff ID/);
  assert.throws(() => localTaskOptions({ claim: true }, ['hello']), /choose a handoff/);
  const calls = [];
  const client = {
    async getHandoff(hid, notes) {
      assert.equal(notes, true);
      return hid === 3 ? { hid, title: 'Test task', to_agent: 'local', ctx_slots: ['notes'] } : null;
    },
    async getContext(slot) {
      return { slot, title: 'Linked memo', body: 'Compare both totals' };
    },
    async claimHandoff(...args) {
      calls.push(args);
    }
  };
  const requests = [];
  mockPinnedHttp(t, async (_, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: { content: 'Reply' } }] });
  });
  const run = opts => runLocalModelTurn({ config, client, ...localTaskOptions(opts) });
  await run({ handoff: '3' });
  assert.equal(calls.length, 0);
  assert.equal(requests[0].tools, undefined);
  assert.match(requests[0].messages[0].content, /No tools are available/);
  assert.doesNotMatch(requests[0].messages[0].content, /You have 24 native/);
  assert.match(requests[0].messages[0].content, /Compare both totals/);
  assert.match(requests[0].messages[1].content, /Work on handoff #3: Test task/);
  await assert.rejects(run({ handoff: 2, claim: true }), /not found/);
  await run({ handoff: 3, claim: true, prompt: 'Summarize' });
  assert.deepEqual(calls, [[3, { agent: 'local' }]]);
  assert.equal(requests.length, 2);
  assert.match(requests[1].messages[1].content, /Summarize/);
});

test('the final local reply uses tool results and reports incomplete calls', async t => {
  const requests = [];
  const tool_calls = [{ id: '1', function: { name: 'cloud_status', arguments: '{' } }];
  const results = [{ tool_calls }, { content: '' }, { tool_calls }];
  mockPinnedHttp(t, async (_, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json({ choices: [{ message: results.shift() }] });
  });
  let actions = 0;
  const config = { url: 'http://localhost:11434/v1', model: 'test', max_tool_rounds: 1 };
  const executeToolFn = async () => {
    actions++;
  };
  const result = await runLocalModelTurn({ config, executeToolFn, prompt: 'status' });
  assert.equal(result.code, 1);
  assert.match(result.stdout, /0 completed, 1 failed/);
  assert.equal(requests[0].tools.length, 24);
  assert.equal(requests[1].tools, undefined);
  assert.equal(requests[1].messages.at(-1).role, 'tool');
  assert.equal(result.tool_calls[0].ok, false);
  config.max_tool_rounds = 0;
  await assert.rejects(runLocalModelTurn({ config, executeToolFn, prompt: 'status' }), /last request was not run/);
  assert.equal(actions, 0);
});

test('ENS (.eth), SNS (.sol), recipient syntax guards, and multi-chain tx history work cleanly', async () => {
  assert.equal(ensNamehash('vitalik.eth'), '0xee6c4522aab0003e8d14cd40a6af439055fd2577951148c14b6cea9a53475835');
  assert.equal(deriveSnsDomainKey('bonfida.sol').key, 'Crf8hzfthWGbGbLTVCiqRqV5MVnbpHB1L9KQMd6gsinb');
  assert.equal(deriveSnsDomainKey('toly.sol').key, 'FX1APjKbFu6M8GKb3dGXcZLXjxX4fGaYwvHqb5Vaee8q');

  assert.equal(validateRecipientSyntax('vitalik.eth', 'evm'), '');
  assert.match(validateRecipientSyntax('vitalik.eth', 'solana'), /EVM wallets/);
  assert.match(validateRecipientSyntax('vitalik.eth', 'octra'), /EVM wallets/);
  assert.equal(validateRecipientSyntax('toly.sol', 'solana'), '');
  assert.match(validateRecipientSyntax('toly.sol', 'evm'), /solana wallets/);
  assert.match(validateRecipientSyntax('toly.sol', 'octra'), /solana wallets/);
  assert.match(validateRecipientSyntax('alice.xyz', 'evm'), /unsupported domain/);
  assert.equal(validateRecipientSyntax('studio', 'evm', { knownWallets: [{ name: 'studio' }] }), '');
  assert.equal(parseIntent('send 0.01 eth vitalik.eth').to, 'vitalik.eth');
  assert.equal(parseIntent('send 0.1 sol to toly.sol').to, 'toly.sol');

  const { b58Decode } = await import('../lib/crypto.js');
  const tolyDerived = deriveSnsDomainKey('toly.sol');
  const offCurveDerived = deriveSnsDomainKey('wrapped.sol');
  const validOwnerBytes = b58Decode('86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY');
  const pdaOwnerBytes = b58Decode(tolyDerived.key);
  assert.equal(isOnEd25519Curve(validOwnerBytes), true);
  assert.equal(isOnEd25519Curve(pdaOwnerBytes), false);

  let octraAttempts = 0;
  const mockRpc = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    if (req.url.startsWith('/btc/address/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify([
          {
            txid: 'a'.repeat(64),
            status: { confirmed: true, block_height: 850000, block_time: 1700000000 },
            vin: [{ prevout: { scriptpubkey_address: 'bc1qotheraddress000000000000000000000000000', value: 500000 } }],
            vout: [{ scriptpubkey_address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa', value: 250000 }]
          }
        ])
      );
      return;
    }
    const payload = JSON.parse(body || '{}');
    const ok = result => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id || 1, result }));
    };
    const fail = (code, message) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: payload.id || 1, error: { code, message } }));
    };
    if (payload.method === 'eth_chainId') return ok('0x1');
    if (payload.method === 'eth_call') {
      const [{ to, data }] = payload.params;
      const vitalikNode = ensNamehash('vitalik.eth').slice(2);
      const ccipNode = ensNamehash('offchain.eth').slice(2);
      const missingNode = ensNamehash('missing.eth').slice(2);
      if (to.toLowerCase() === '0x00000000000c2e074ec69a0dfb2997ba6c7d2e1e') {
        if (data === '0x0178b8bf' + vitalikNode) return ok('0x' + '0'.repeat(24) + '1111111111111111111111111111111111111111');
        if (data === '0x0178b8bf' + ccipNode) return ok('0x' + '0'.repeat(24) + '2222222222222222222222222222222222222222');
        if (data === '0x0178b8bf' + missingNode) return ok('0x' + '0'.repeat(64));
      }
      if (to.toLowerCase() === '0x1111111111111111111111111111111111111111' && data === '0x3b3b57de' + vitalikNode) {
        return ok('0x' + '0'.repeat(24) + 'd8da6bf26964af9d7eed9e03e53415d37aa96045');
      }
      if (to.toLowerCase() === '0x2222222222222222222222222222222222222222') {
        return fail(3, 'execution reverted: OffchainLookup(0x556f1830)');
      }
      return ok('0x' + '0'.repeat(64));
    }
    if (payload.method === 'getAccountInfo') {
      const [key] = payload.params;
      if (key === tolyDerived.key) {
        const raw = Buffer.concat([b58Decode(tolyDerived.parent), validOwnerBytes, Buffer.alloc(32, 0)]);
        return ok({ value: { owner: tolyDerived.program, data: [raw.toString('base64'), 'base64'] } });
      }
      if (key === offCurveDerived.key) {
        const raw = Buffer.concat([b58Decode(offCurveDerived.parent), pdaOwnerBytes, Buffer.alloc(32, 0)]);
        return ok({ value: { owner: offCurveDerived.program, data: [raw.toString('base64'), 'base64'] } });
      }
      return ok({ value: null });
    }
    if (payload.method === 'octra_transactionsByAddress') {
      octraAttempts++;
      if (octraAttempts === 1) return fail(-32012, 'committed state changed during read; retry');
      return ok({
        total: 1,
        transactions: [
          {
            hash: 'f'.repeat(64),
            epoch: 2187936,
            from: payload.params[0],
            to: 'oct' + '2'.repeat(44),
            amount: '1.25',
            timestamp: 1798604858,
            op_type: 'standard'
          }
        ]
      });
    }
    if (payload.method === 'getSignaturesForAddress') {
      return ok([
        { signature: '5'.repeat(88), slot: 487658696, blockTime: 1798604418, confirmationStatus: 'finalized', err: null }
      ]);
    }
    if (payload.method === 'eth_getTransactionCount') {
      return ok('0x7');
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(resolve => mockRpc.listen(0, '127.0.0.1', resolve));
  const { port } = mockRpc.address();
  const rpcUrl = `http://127.0.0.1:${port}`;
  try {
    const ens = await resolveEnsName('vitalik.eth', { rpcUrl, allowLocalRpc: true });
    assert.equal(ens.address, '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045');
    assert.equal(ens.resolved_from, 'ens');
    await assert.rejects(resolveEnsName('missing.eth', { rpcUrl, allowLocalRpc: true }), /no resolver/);
    await assert.rejects(resolveEnsName('offchain.eth', { rpcUrl, allowLocalRpc: true }), /CCIP-read/);

    const sns = await resolveSnsName('toly.sol', { rpcUrl, allowLocalRpc: true });
    assert.equal(sns.address, '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY');
    assert.equal(sns.resolved_from, 'sns');
    await assert.rejects(resolveSnsName('wrapped.sol', { rpcUrl, allowLocalRpc: true }), /tokenized|PDA/);
    await assert.rejects(resolveSnsName('nobody12345.sol', { rpcUrl, allowLocalRpc: true }), /not found/);

    const octAddr = generateWallet().address;
    const octHist = await fetchExternalTxHistory({
      chain: 'octra-devnet',
      address: octAddr,
      rpcUrl,
      limit: 5,
      allowLocalRpc: true
    });
    assert.equal(octraAttempts, 2);
    assert.equal(octHist.transactions.length, 1);
    assert.equal(octHist.transactions[0].direction, 'out');
    assert.equal(octHist.transactions[0].amount, '1.25');

    const solHist = await fetchExternalTxHistory({
      chain: 'solana',
      address: '86xCnPeV69n6t3DnyGvkKobf9FdN2H9oiVDdaMpo2MMY',
      rpcUrl,
      limit: 5,
      allowLocalRpc: true
    });
    assert.equal(solHist.transactions.length, 1);
    assert.equal(solHist.transactions[0].status, 'finalized');

    const btcHist = await fetchExternalTxHistory({
      chain: 'btc',
      address: '1A1zP1eP5QGefi2DMPTfTL5SLmv7DivfNa',
      rpcUrl: `${rpcUrl}/btc`,
      limit: 5,
      allowLocalRpc: true
    });
    assert.equal(btcHist.transactions.length, 1);
    assert.equal(btcHist.transactions[0].direction, 'in');
    assert.equal(btcHist.transactions[0].amount, '0.0025');

    const baseHist = await fetchExternalTxHistory({
      chain: 'base',
      address: '0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045',
      rpcUrl,
      limit: 5,
      etherscanApiKey: '',
      allowLocalRpc: true
    });
    assert.equal(baseHist.source, 'rpc_nonce_only');
    assert.equal(baseHist.nonce, 7);
    assert.match(baseHist.explorer_url, /basescan\.org/);
  } finally {
    await new Promise(resolve => mockRpc.close(resolve));
  }
});

test('v0.5.0 models, custom agents, routines, pure-JS stealth scan, and ownerToken session guard work cleanly', async () => {
  const { estimateContextStatus, getAgentModel, modelCliArgs, parseProviderJsonOutput, saveAgentModel, shortModelName } =
    await import('../lib/models.js');
  const {
    buildCustomAgentInitPrompt,
    loadCustomAgents,
    removeCustomAgent,
    runCustomCliAgent,
    saveCustomAgent,
    validateCustomAgentManifest
  } = await import('../lib/custom-agents.js');
  const { buildCloudRoutineGuide, createRoutineRecord, formatCrontabLine, parseRoutinesDoc, validateCronExpr } =
    await import('../lib/routines.js');
  const {
    computeStealthTag,
    decryptStealthAmount,
    ed25519SeedToX25519Private,
    fetchOctraEncryptedBalance,
    scanOctraStealthOutputs,
    stealthSharedSecret,
    x25519SharedSecret
  } = await import('../lib/octra-privacy.js');

  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v050-core-'));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = tmpHome;
  try {
    assert.equal(getAgentModel('claude'), 'haiku');
    assert.equal(getAgentModel('codex'), 'low');
    assert.equal(getAgentModel('kimi'), 'kimi-code/k3.2-flash');
    assert.equal(getAgentModel('agy'), 'gemini-4-carbon-low');
    assert.deepEqual(modelCliArgs('claude', 'haiku'), ['--model', 'haiku']);
    assert.deepEqual(modelCliArgs('codex', 'low'), ['-c', 'model_reasoning_effort="low"']);
    assert.equal(shortModelName('codex', 'low'), 'fast-low');
    saveAgentModel('claude', 'sonnet');
    assert.equal(getAgentModel('claude'), 'sonnet');
    saveAgentModel('claude', '');
    assert.equal(getAgentModel('claude'), 'haiku');

    const claudeParsed = parseProviderJsonOutput(
      'claude',
      JSON.stringify({
        result: 'done',
        usage: { input_tokens: 1000, output_tokens: 200 },
        modelUsage: { 'claude-haiku-4-5': { contextWindow: 200000 } }
      })
    );
    assert.equal(claudeParsed.text, 'done');
    assert.equal(claudeParsed.usage.used, 1200);
    assert.equal(claudeParsed.usage.context_window, 200000);
    const ctxStat = estimateContextStatus(
      { memory: [], feed: [], customAgents: [], contextUsage: new Map([['claude', { used: 20000, context_window: 200000 }]]) },
      'claude'
    );
    assert.equal(ctxStat.pctLeft, 90);

    assert.throws(() => validateCustomAgentManifest({ id: 'claude', command: 'echo' }), /reserved/);
    const saved = saveCustomAgent({
      id: 'echo-bot',
      name: 'Echo Bot',
      type: 'cli',
      command: process.execPath,
      args: ['-e', 'process.stdout.write(process.env.OCTRA_OWNER_TOKEN ? "LEAK" : process.argv[1])', '{{prompt}}'],
      menu_actions: [{ label: 'ping', prompt: 'hello' }]
    });
    assert.equal(loadCustomAgents().length, 1);
    const prevOwnerTok = process.env.OCTRA_OWNER_TOKEN;
    process.env.OCTRA_OWNER_TOKEN = 'top-secret-token';
    try {
      const cliRes = await runCustomCliAgent(saved.manifest, {
        prompt: 'world',
        sockPath: '/tmp/x.sock',
        circleId: 'oct' + '1'.repeat(44)
      });
      assert.equal(cliRes.code, 0);
      assert.equal(cliRes.stdout, 'world');
    } finally {
      if (prevOwnerTok === undefined) delete process.env.OCTRA_OWNER_TOKEN;
      else process.env.OCTRA_OWNER_TOKEN = prevOwnerTok;
    }
    assert.match(buildCustomAgentInitPrompt({ cliPath: 'octra' }), /menu_actions/);
    assert.equal(removeCustomAgent('echo-bot'), true);
    assert.equal(loadCustomAgents().length, 0);

    assert.equal(validateCronExpr('*/15 * * * *'), '*/15 * * * *');
    assert.throws(() => validateCronExpr('bad cron'), /invalid 5-field/);
    const job = createRoutineRecord({ name: 'Handoff Sweeper', schedule: '*/15 * * * *', agent: 'codex', task: 'sweep' });
    const parsedDoc = parseRoutinesDoc({ rev: 2, body: JSON.stringify({ version: 1, routines: [job] }) });
    assert.equal(parsedDoc.routines.length, 1);
    assert.equal(parsedDoc.rev, 2);
    assert.match(formatCrontabLine(job), /octra-routine:/);
    assert.match(buildCloudRoutineGuide(job, { circleId: 'oct' + '1'.repeat(44), network: 'devnet' }), /cloud routines/);

    const nodeCrypto = (await import('node:crypto')).default;
    const receiver = generateWallet();
    const rxPriv = ed25519SeedToX25519Private(Buffer.from(receiver.private_key, 'base64'));
    const rxPubKeyObj = nodeCrypto.createPublicKey(
      nodeCrypto.createPrivateKey({
        key: Buffer.concat([Buffer.from('302e020100300506032b656e04220420', 'hex'), rxPriv]),
        format: 'der',
        type: 'pkcs8'
      })
    );
    const rxPubRaw = rxPubKeyObj.export({ format: 'der', type: 'spki' }).subarray(-32);
    const eph = nodeCrypto.generateKeyPairSync('x25519');
    const ephPubRaw = eph.publicKey.export({ format: 'der', type: 'spki' }).subarray(-32);
    const rawShared = nodeCrypto.diffieHellman({
      privateKey: eph.privateKey,
      publicKey: nodeCrypto.createPublicKey({
        key: Buffer.concat([Buffer.from('302a300506032b656e032100', 'hex'), rxPubRaw]),
        format: 'der',
        type: 'spki'
      })
    });
    assert.deepEqual(x25519SharedSecret(rxPriv, ephPubRaw), rawShared);
    const shared = nodeCrypto.createHash('sha256').update(rawShared).digest();
    assert.deepEqual(stealthSharedSecret(rxPriv, ephPubRaw), shared);
    const tag = computeStealthTag(shared);
    const nonce = nodeCrypto.randomBytes(12);
    const pt = Buffer.alloc(40, 0);
    pt.writeBigUInt64LE(3500000n, 0);
    const cipher = nodeCrypto.createCipheriv('aes-256-gcm', shared, nonce);
    const ct = Buffer.concat([cipher.update(pt), cipher.final()]);
    const encAmount = Buffer.concat([nonce, ct, cipher.getAuthTag()]).toString('base64');
    const dec = decryptStealthAmount(shared, encAmount);
    assert.equal(dec.amount, '3.5');

    const fakeRpc = {
      async call(method, params) {
        if (method === 'octra_encryptedBalance') {
          assert.equal(params[0], receiver.address);
          return { result: { cipher: '0', has_pvac_pubkey: false } };
        }
        if (method === 'octra_stealthOutputsPage') {
          return {
            result: {
              outputs: [
                {
                  id: 7,
                  claimed: 0,
                  eph_pub: ephPubRaw.toString('base64'),
                  stealth_tag: tag,
                  enc_amount: encAmount,
                  epoch_id: 99,
                  sender_addr: 'oct' + '5'.repeat(44),
                  tx_hash: 'bb'.repeat(32)
                }
              ],
              has_more: false
            }
          };
        }
        return { error: { message: 'unknown' } };
      }
    };
    const encBal = await fetchOctraEncryptedBalance({
      rpc: fakeRpc,
      address: receiver.address,
      privateKeyB64: receiver.private_key,
      publicKeyB64: receiver.public_key
    });
    assert.equal(encBal.ok, true);
    assert.equal(encBal.encrypted_balance, '0');
    const scan = await scanOctraStealthOutputs({ rpc: fakeRpc, privateKeyB64: receiver.private_key });
    assert.equal(scan.claimable.length, 1);
    assert.equal(scan.claimable[0].amount, '3.5');

    const sockPath = path.join(tmpHome, 'owner-guard.sock');
    const ownerToken = 'owner-ram-secret-123';
    const fakeClient = {
      circleId: 'oct' + '1'.repeat(44),
      rpcUrl: 'https://offline.invalid',
      signer: { address: receiver.address },
      handle: 'owner',
      keyEpoch: 1,
      primaryOctraWalletMeta: () => ({
        name: 'octra',
        chain: 'octra-devnet',
        address: receiver.address,
        is_primary: true,
        has_signer: true
      }),
      async getSecret() {
        return null;
      },
      async signWalletMessage() {
        return { signature: 'sig-ok' };
      }
    };
    const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 60, ownerToken });
    try {
      const ping = await sessionCall('ping', {}, sockPath);
      assert.equal(ping.owner_token_required, true);
      const { proposal_id } = await sessionCall('wallet_propose_sign', { name: 'octra', message: 'hi' }, sockPath);
      await assert.rejects(sessionCall('wallet_approve', { id: proposal_id }, sockPath), /owner approval token required/);
      await assert.rejects(
        sessionCall('wallet_approve', { id: proposal_id, owner_token: 'wrong' }, sockPath),
        /owner approval token required/
      );
      await assert.rejects(
        sessionCall('wallet_approve', { id: proposal_id, owner_token: ownerToken, callerScope: 'cloud' }, sockPath),
        /agents cannot approve/
      );
      await assert.rejects(sessionCall('wallet_reject', { id: proposal_id }, sockPath), /owner approval token required/);
      const okRes = await sessionCall('wallet_approve', { id: proposal_id, owner_token: ownerToken }, sockPath);
      assert.equal(okRes.proposal.status, 'executed');
    } finally {
      await srv.close();
    }
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('diff-only docs sync supports onchain docs circle, HTTP llms.txt verification, hash guards, and cloud_docs queries', async () => {
  const cryptoMod = await import('node:crypto');
  const {
    estimateCircleAssetFeeFloor,
    getDocsCacheStatus,
    parseLlmsTxt,
    planDocsCircleSync,
    queryDocsCache,
    syncDocsFromCircle,
    syncDocsFromHttp,
    validateDocsManifest
  } = await import('../lib/docs-sync.js');

  const sha = s => cryptoMod.createHash('sha256').update(Buffer.from(s, 'utf8')).digest('hex');
  const llmsV1 = [
    '# octra documentation',
    '',
    '## welcome to octra',
    '',
    'https://docs.octra.org/',
    '',
    'octra overview content.',
    '',
    '## bridging',
    '',
    'https://docs.octra.org/oct-docs/bridging/',
    '',
    'bridge OCT and wOCT on mainnet via bridge.octra.org.',
    '',
    '## stealth transactions',
    '',
    'https://docs.octra.org/user-docs/stealth-transactions/',
    '',
    'send encrypted OCT and claim stealth outputs.'
  ].join('\n');

  const pagesV1 = parseLlmsTxt(llmsV1);
  assert.equal(pagesV1.length, 3);
  assert.deepEqual(
    pagesV1.map(p => p.slug),
    ['index', 'oct-docs--bridging', 'user-docs--stealth-transactions']
  );

  const llmsV2 = llmsV1
    .replace('bridge OCT and wOCT on mainnet via bridge.octra.org.', 'bridge OCT and wOCT with burnToOctra updated.')
    .replace(/\n## stealth transactions[\s\S]*$/, '');
  const pagesV2 = parseLlmsTxt(llmsV2);
  assert.equal(pagesV2.length, 2);

  const plan1 = planDocsCircleSync({ pages: pagesV1, commit: 'aaaa1111' });
  assert.equal(plan1.total_uploads, 4);
  assert.equal(estimateCircleAssetFeeFloor(2000), 5000);
  assert.equal(estimateCircleAssetFeeFloor(166000), 80000);
  const planNoDiff = planDocsCircleSync({ pages: pagesV1, onchainManifest: plan1.manifest, commit: 'aaaa1111' });
  assert.equal(planNoDiff.total_uploads, 0);
  assert.equal(planNoDiff.unchanged_count, 3);
  const plan2 = planDocsCircleSync({ pages: pagesV2, onchainManifest: plan1.manifest, commit: 'bbbb2222' });
  assert.equal(plan2.diff.updated.length, 1);
  assert.equal(plan2.diff.unchanged.length, 1);
  assert.equal(plan2.diff.removed.length, 1);
  assert.equal(plan2.total_uploads, 2);
  assert.deepEqual(
    plan2.uploads.map(u => u.path),
    ['/pages/oct-docs--bridging.md', '/manifest.json']
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-docs-diff-'));
  try {
    assert.equal(getDocsCacheStatus({ stateDir: tmpDir }).synced, false);
    const bundled = queryDocsCache({ action: 'search', query: 'wOCT', stateDir: tmpDir });
    assert.equal(bundled.source, 'bundled');
    assert.ok(bundled.matches.length > 0);

    const docsCircleId = generateWallet().address;
    let activeAssets = new Map();
    const putAssets = plan => {
      activeAssets = new Map();
      for (const p of plan.manifest.pages) {
        const body =
          plan.uploads.find(u => u.slug === p.slug)?.body ||
          pagesV1.find(x => x.slug === p.slug)?.body ||
          pagesV2.find(x => x.slug === p.slug)?.body;
        activeAssets.set(`/pages/${p.slug}.md`, body);
      }
      activeAssets.set('/manifest.json', JSON.stringify(plan.manifest));
    };
    putAssets(plan1);

    const circleCalls = [];
    const fakeRpc = {
      url: 'https://offline.invalid',
      async call(method, [cid, assetPath]) {
        assert.equal(method, 'circle_asset');
        assert.equal(cid, docsCircleId);
        circleCalls.push(assetPath);
        const body = activeAssets.get(assetPath);
        if (body === null || body === undefined) return { error: { code: 112, message: 'not found' } };
        const buf = Buffer.from(body, 'utf8');
        return { result: { body_b64: buf.toString('base64'), blob_hash: sha(body), resource_mode: 'public_resources' } };
      }
    };

    const c1 = await syncDocsFromCircle({ circleId: docsCircleId, rpc: fakeRpc, stateDir: tmpDir });
    assert.equal(c1.source, 'circle');
    assert.equal(c1.fetched, 3);
    assert.equal(c1.unchanged, 0);
    assert.equal(circleCalls.length, 4);

    circleCalls.length = 0;
    const c2 = await syncDocsFromCircle({ circleId: docsCircleId, rpc: fakeRpc, stateDir: tmpDir });
    assert.equal(c2.fetched, 0);
    assert.equal(c2.unchanged, 3);
    assert.deepEqual(circleCalls, ['/manifest.json']);

    putAssets(plan2);
    circleCalls.length = 0;
    const c3 = await syncDocsFromCircle({ circleId: docsCircleId, rpc: fakeRpc, stateDir: tmpDir });
    assert.equal(c3.fetched, 1);
    assert.equal(c3.unchanged, 1);
    assert.equal(c3.removed, 1);
    assert.deepEqual(circleCalls, ['/manifest.json', '/pages/oct-docs--bridging.md']);

    const searchRes = queryDocsCache({ action: 'search', query: 'burnToOctra', stateDir: tmpDir });
    assert.equal(searchRes.source, 'circle');
    assert.equal(searchRes.matches[0].slug, 'oct-docs--bridging');
    const pageRes = queryDocsCache({ action: 'get', page: '/oct-docs/bridging/', stateDir: tmpDir });
    assert.match(pageRes.body, /burnToOctra updated/);
    assert.throws(() => queryDocsCache({ action: 'get', page: 'stealth', stateDir: tmpDir }), /not found/);

    assert.throws(
      () =>
        validateDocsManifest({
          schema: 'octra-docs-manifest-v1',
          pages: [{ slug: '../escape', route: '/x/', title: 'bad', sha256: 'a'.repeat(64), bytes: 10 }]
        }),
      /invalid docs manifest page slug/
    );

    activeAssets.set('/pages/oct-docs--bridging.md', 'TAMPERED CONTENT');
    const badManifest = {
      ...plan2.manifest,
      pages: plan2.manifest.pages.map(p => (p.slug === 'oct-docs--bridging' ? { ...p, sha256: 'f'.repeat(64) } : p))
    };
    activeAssets.set('/manifest.json', JSON.stringify(badManifest));
    await assert.rejects(syncDocsFromCircle({ circleId: docsCircleId, rpc: fakeRpc, stateDir: tmpDir }), /integrity mismatch/);

    await assert.rejects(syncDocsFromHttp({ baseUrl: 'https://evil.example', stateDir: tmpDir }), /official origin/);

    const httpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-docs-http-'));
    try {
      let llmsHits = 0;
      let curLlms = llmsV1;
      let curCommit = '1111aaaa';
      let curEtag = '"v1"';
      const mockFetch = async (url, opts = {}) => {
        if (url.endsWith('/release.json')) {
          if (opts.headers?.['If-None-Match'] === curEtag) {
            return { status: 304, ok: false, headers: new Headers({ etag: curEtag }) };
          }
          return {
            status: 200,
            ok: true,
            headers: new Headers({ etag: curEtag }),
            async json() {
              return { commit: curCommit, files: { 'llms.txt': sha(curLlms) } };
            }
          };
        }
        if (url.endsWith('/llms.txt')) {
          llmsHits++;
          return {
            status: 200,
            ok: true,
            async arrayBuffer() {
              return Buffer.from(curLlms, 'utf8');
            }
          };
        }
        return { status: 404, ok: false };
      };
      const h1 = await syncDocsFromHttp({
        baseUrl: 'https://mock.local',
        stateDir: httpDir,
        fetchFn: mockFetch,
        lookupFn: PUBLIC_DNS,
        allowCustomOrigin: true
      });
      assert.equal(h1.fetched, 3);
      assert.equal(llmsHits, 1);

      const h2 = await syncDocsFromHttp({
        baseUrl: 'https://mock.local',
        stateDir: httpDir,
        fetchFn: mockFetch,
        lookupFn: PUBLIC_DNS,
        allowCustomOrigin: true
      });
      assert.equal(h2.fetched, 0);
      assert.equal(h2.unchanged, 3);
      assert.equal(llmsHits, 1);

      curLlms = llmsV2;
      curCommit = '2222bbbb';
      curEtag = '"v2"';
      const h3 = await syncDocsFromHttp({
        baseUrl: 'https://mock.local',
        stateDir: httpDir,
        fetchFn: mockFetch,
        lookupFn: PUBLIC_DNS,
        allowCustomOrigin: true
      });
      assert.equal(h3.fetched, 1);
      assert.equal(h3.unchanged, 1);
      assert.equal(h3.removed, 1);
      assert.equal(llmsHits, 2);

      const badFetch = async url =>
        url.endsWith('/release.json')
          ? {
              status: 200,
              ok: true,
              headers: new Headers(),
              async json() {
                return { commit: 'bad', files: { 'llms.txt': '0'.repeat(64) } };
              }
            }
          : {
              status: 200,
              ok: true,
              async arrayBuffer() {
                return Buffer.from(llmsV2, 'utf8');
              }
            };
      await assert.rejects(
        syncDocsFromHttp({
          baseUrl: 'https://mock.local',
          stateDir: httpDir,
          force: true,
          fetchFn: badFetch,
          lookupFn: PUBLIC_DNS,
          allowCustomOrigin: true
        }),
        /SHA-256 mismatch/
      );
    } finally {
      fs.rmSync(httpDir, { recursive: true, force: true });
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AES-GCM rejects truncated authentication tags and wrong IV lengths with CryptoError', async () => {
  const { openGcm, sealGcm } = await import('../lib/crypto-kdf.js');
  const { CryptoError } = await import('../lib/errors.js');
  const key = Buffer.alloc(32, 7);
  const iv = Buffer.alloc(12, 9);
  const plain = Buffer.from('authenticated test payload', 'utf8');
  const sealed = sealGcm(key, iv, plain);
  assert.deepEqual(openGcm(key, iv, sealed), plain);
  for (const truncated of [sealed.subarray(0, 4), sealed.subarray(0, 15)]) {
    assert.throws(
      () => openGcm(key, iv, truncated),
      err => {
        assert.ok(err instanceof CryptoError);
        assert.match(err.message, /16-byte authentication tag/);
        return true;
      }
    );
  }
  for (const wrongIv of [Buffer.alloc(0), Buffer.alloc(11), Buffer.alloc(13)]) {
    assert.throws(
      () => openGcm(key, wrongIv, sealed),
      err => {
        assert.ok(err instanceof CryptoError);
        assert.match(err.message, /IV must be 12 bytes/);
        return true;
      }
    );
  }
});

test('Solana signing accepts Uint8Array seeds and produces verifiable message and transaction signatures', async () => {
  const { b58Decode, b58Encode, verifyEd25519 } = await import('../lib/crypto.js');
  const { randomBytes: cryptoRandomBytes } = await import('node:crypto');
  const seedSource = cryptoRandomBytes(32);
  const parsed = parseSolanaSecret(seedSource.toString('hex'));
  const seed = Uint8Array.from(parsed.seed32);
  const original = Buffer.from(seed);
  try {
    const signed = signSolanaMessage(seed, 'Uint8Array seed test');
    assert.equal(signed.address, b58Encode(parsed.pub32));
    const publicKey = parsed.pub32.toString('base64');
    const message = Buffer.from(signed.signed_payload_b64, 'base64');
    const signature = Buffer.from(b58Decode(signed.signature_b58)).toString('base64');
    assert.equal(verifyEd25519(publicKey, message, signature), true);

    const transfer = buildSolanaTransferTx({
      seed32: seed,
      toAddress: parsed.address,
      lamports: 250000000n,
      recentBlockhash: parsed.address
    });
    const transferMessage = transfer.raw.subarray(65);
    const transferSignature = Buffer.from(b58Decode(transfer.signature)).toString('base64');
    assert.equal(verifyEd25519(publicKey, transferMessage, transferSignature), true);
    const resigned = signSolanaWireTx({ seed32: seed, txB64: transfer.raw_b64 });
    assert.equal(resigned.signature, transfer.signature);
    assert.equal(resigned.raw.equals(transfer.raw), true);
    assert.deepEqual(Buffer.from(seed), original);
  } finally {
    seed.fill(0);
    seedSource.fill(0);
    parsed.seed32.fill(0);
    parsed.keypair64.fill(0);
  }
});
