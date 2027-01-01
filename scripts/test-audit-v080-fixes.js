import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createActions } from '../lib/actions.js';
import { chatActions } from '../lib/actions-chat.js';
import { AgentCloudClient } from '../lib/client.js';
import { deriveP256FromSeed } from '../lib/crypto-e2e.js';
import {
  createVaultV2,
  generateEpochBundle,
  generatePassphrase,
  generateWallet,
  openVaultV2,
  sha256Hex
} from '../lib/crypto-kdf.js';
import { runCustomCliAgent, validateCustomAgentManifest } from '../lib/custom-agents.js';
import { dispatchRpc } from '../lib/daemon-ops.js';
import { startSessionServer } from '../lib/daemon-server.js';
import { AuthError, IoError, RpcError, ValidationError } from '../lib/errors.js';
import { formatHandoffMarkdown, parseHandoffMarkdown } from '../lib/handoff-markdown.js';
import { executeIntent, findWallet, parseIntent, transferWallets } from '../lib/intents.js';
import { executeTool, MCP_TOOLS } from '../lib/mcp.js';
import { resolveNetwork } from '../lib/networks.js';
import { AgentCloudClient as NodeClient } from '../lib/node-client.js';
import { assertSafeOnboardingQuestion, runPreCircleAgentHelp } from '../lib/onboarding.js';
import { parseRecoveryFile, verifyRecoveryRestore } from '../lib/recovery.js';
import {
  checkSigningNetwork,
  defaultStateDir,
  octraTxHash,
  readWalletFile,
  readWasmUpgradePayload,
  Rpc,
  Signer,
  writeAtomic
} from '../lib/rpc.js';
import { defaultSetupSteps, reconcileSetupState } from '../lib/setup-state.js';
import { generateExternalWallet, signAndBroadcastChainTx } from '../lib/wallets.js';
import { mockPinnedHttp } from './mock-http.js';
import {
  assertWritableStateDir,
  loadLocalConfig,
  ownerSessionToken,
  saveWorkspaceConfig,
  sessionCall,
  syncChatReset,
  updateWorkspaceVault
} from '../lib/session.js';
import { archiveNote, workspaceRecovery, workspaceVault } from '../lib/ui-helpers.js';
import { signAndBroadcastWoctBridge } from '../lib/bridge-exec.js';
import { saveBridgeWallet, verifyRpcNetwork } from '../lib/wizard-finish.js';
import { reviewBridge } from '../lib/wizard-funding.js';
import { createWorkspace, joinWorkspace } from '../lib/wizard-setup.js';
import { planEntry, shareNote } from '../lib/work-journal.js';
import { checkoutFiles } from '../lib/workspace-ops.js';
import { demoWorkspace } from '../lib/workspace.js';
import { keyboard } from '../lib/tui-loop.js';
import { connectWorkspace, lockSession } from '../cli/connection.js';
import { chat as chatCmd } from '../cli/cmd-work.js';
import { chatHeadSlot, createChatSyncEngine, loadChatSyncPolicy, saveChatSyncPolicy } from '../lib/chat-sync.js';
import { renderDashboard } from '../lib/repl.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const WASM_PATH = path.join(ROOT, 'dist', 'agent-cloud.wasm');

function withTempHome(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v080-audit-'));
  const prev = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prev;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

test('H1: custom RPC fails closed without explicit network across checkSigningNetwork, primary transfers, and verifyRpcNetwork', async () => {
  const mainRt = { chain_id: 'octra-mainnet', tx_signing: { mode: 'opening', domain: 'octra-mainnet' } };
  const devLegacyRt = { chain_id: 'octra-devnet-9871-cluster' };
  assert.throws(() => checkSigningNetwork(mainRt, 'custom'), /select mainnet or devnet explicitly/);
  assert.throws(() => checkSigningNetwork(devLegacyRt, 'custom'), /select mainnet or devnet explicitly/);
  assert.doesNotThrow(() => checkSigningNetwork(mainRt, 'custom', 'mainnet'));
  assert.throws(() => checkSigningNetwork(devLegacyRt, 'custom', 'mainnet'), /does not match the selected chain/);

  const wallet = generateWallet();
  const client = new AgentCloudClient({
    rpcUrl: 'http://127.0.0.1:9999/rpc',
    network: 'custom',
    circleId: generateWallet().address,
    signer: wallet,
    ownerAddress: wallet.address
  });
  client.getSecret = async () => null;
  await assert.rejects(
    () => client.prepareWalletTx({ name: 'octra', to: generateWallet().address, amount: '1' }),
    /select mainnet or devnet explicitly/
  );
  await assert.rejects(
    () =>
      client.executePreparedWalletTx('octra', {
        family: 'octra',
        chain: 'octra',
        from: wallet.address,
        to: generateWallet().address,
        amount_raw: '1000000'
      }),
    /select mainnet or devnet explicitly/
  );

  const customNet = resolveNetwork({ rpcUrl: 'http://127.0.0.1:9999/rpc' });
  await assert.rejects(() => verifyRpcNetwork(new Rpc(customNet.rpc_url), customNet), /select mainnet or devnet explicitly/);
});

test('H2: partial passwd/rotate failure invokes onPasswordCommitted and updateWorkspaceVault follows verified shard chain', async t => {
  withTempHome(t);
  const owner = generateWallet();
  const parentId = generateWallet().address;
  const childId = generateWallet().address;
  const bundle = generateEpochBundle();
  saveWorkspaceConfig({ network: 'devnet', rpc_url: 'https://offline.invalid', circle_id: parentId, vault_v2: 'V2:old' });

  const client = new AgentCloudClient({
    rpcUrl: 'https://offline.invalid',
    network: 'devnet',
    circleId: childId,
    signer: owner,
    ownerAddress: owner.address,
    password: 'old-password-1234',
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey
  });
  client.shardChain = [parentId, childId];
  client.syncKeys = async () => {};
  client._view = async method => (method === 'get_vault' ? { exists: true, handle: 'owner' } : {});
  client._write = async method => {
    if (method === 'update_pw_wraps') return { ok: true, tx_hash: 'tx_pw_wraps_1' };
    if (method === 'register_vault') throw new RpcError('rpc interrupted during register_vault');
    return { ok: true, tx_hash: 'tx_other' };
  };

  let persisted = '';
  await assert.rejects(
    () =>
      client.changePassword('new-password-5678', {
        onPasswordCommitted: ({ vault_v2 }) => {
          persisted = vault_v2;
          assert.equal(updateWorkspaceVault(client.circleId, vault_v2, client.shardChain), true);
        }
      }),
    err =>
      err instanceof RpcError &&
      /password already changed onchain/.test(err.message) &&
      err.details?.password_committed === true &&
      err.details?.vault_v2 === persisted
  );
  const cfg = loadLocalConfig();
  assert.equal(client.password, 'old-password-1234', 'client.password must not advance before register_vault succeeds');
  assert.equal(cfg.circle_id, childId);
  assert.equal(cfg.vault_v2, persisted);
  assert.equal(updateWorkspaceVault(generateWallet().address, 'V2:other'), false);
});

test('H3: dropped octra_submit reply yields unknown state and daemon wallet_approve preserves tx_hash over wire', async t => {
  const wallet = generateWallet();
  const recipient = generateWallet().address;
  const dropSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { method } = JSON.parse(body);
    if (method === 'octra_submit') return req.socket.destroy();
    res.writeHead(200, { 'content-type': 'application/json' });
    if (method === 'octra_runtimeVersion')
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { chain_id: 'octra-devnet-9871-cluster' } }));
    if (method === 'octra_balance')
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { balance: '10', balance_raw: '10000000', nonce: 5 } }));
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
  });
  await new Promise(r => dropSrv.listen(0, '127.0.0.1', r));
  t.after(() => dropSrv.close());
  const rpc = new Rpc(`http://127.0.0.1:${dropSrv.address().port}/rpc`, 'devnet');
  const signer = new Signer(rpc, wallet);
  const dropRes = await signer.transferOct(recipient, '1000000');
  assert.equal(dropRes.ok, false);
  assert.equal(dropRes.state, 'unknown');
  assert.match(dropRes.error.message, /submission status uncertain/i);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-h3-uds-'));
  const sockPath = path.join(tmpDir, 's.sock');
  const fakeHash = '0x' + 'ab'.repeat(32);
  let mode = 'throw';
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    network: 'devnet',
    handle: 'owner',
    keyEpoch: 1,
    signer: wallet,
    async prepareWalletTx() {
      return {
        wallet: 'eth',
        chain: 'evm',
        address: '0x' + '1'.repeat(40),
        prepared: {
          family: 'evm',
          chain: 'evm',
          from: '0x' + '1'.repeat(40),
          to: '0x' + '2'.repeat(40),
          amount: '0.1',
          unit: 'ETH'
        }
      };
    },
    async executePreparedWalletTx(_w, _p, { onSigned }) {
      await onSigned?.({ tx_hash: fakeHash, from: '0x' + '1'.repeat(40) });
      if (mode === 'throw') throw new RpcError('socket hang up');
      return { ok: false, pending: true, state: 'pending', tx_hash: fakeHash };
    }
  };
  const srv = await startSessionServer(fakeClient, { sockPath, ttlSec: 60, writePid: false, ownerToken: 'tok-h3' });
  t.after(async () => {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const q1 = await sessionCall('wallet_propose_tx', { name: 'eth', to: '0x' + '2'.repeat(40), amount: '0.1' }, sockPath);
  await assert.rejects(
    () => sessionCall('wallet_approve', { id: q1.proposal_id, owner_token: 'tok-h3' }, sockPath),
    err => err instanceof RpcError && err.tx_hash === fakeHash && err.state === 'unknown' && err.message.includes(fakeHash)
  );
  const props1 = await sessionCall('wallet_proposals', { status: 'all' }, sockPath);
  assert.equal(props1.proposals[0].status, 'unknown');
  assert.equal(props1.proposals[0].result.tx_hash, fakeHash);

  mode = 'pending';
  const q2 = await sessionCall('wallet_propose_tx', { name: 'eth', to: '0x' + '2'.repeat(40), amount: '0.1' }, sockPath);
  const approved2 = await sessionCall('wallet_approve', { id: q2.proposal_id, owner_token: 'tok-h3' }, sockPath);
  assert.equal(approved2.proposal.status, 'unknown');
  assert.equal(approved2.proposal.result.tx_hash, fakeHash);
});

test('H4: Rpc.call finality signal works on Node <20.3 without AbortSignal.any', async t => {
  const srv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'confirmed', epoch: 9 } }));
    });
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const origAny = AbortSignal.any;
  AbortSignal.any = undefined;
  t.after(() => {
    AbortSignal.any = origAny;
  });
  const rpc = new Rpc(`http://127.0.0.1:${srv.address().port}/rpc`, 'devnet');
  const reply = await rpc.call('octra_transaction', ['h1'], 1, AbortSignal.timeout(3000));
  assert.equal(reply.result.status, 'confirmed');
  const aborted = new AbortController();
  aborted.abort(new RpcError('cancelled'));
  await assert.rejects(() => rpc.call('octra_transaction', ['h1'], 1, aborted.signal), /cancelled/);
});

test('H5: assertWritableStateDir fails closed on symlinked OCTRA_HOME or symlinked config.json before any transaction', t => {
  if (process.platform === 'win32') return;
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-h5-sym-'));
  const realDir = path.join(base, 'real');
  const linkDir = path.join(base, 'link');
  fs.mkdirSync(realDir, { mode: 0o700 });
  fs.symlinkSync(realDir, linkDir, 'dir');
  const prev = process.env.OCTRA_HOME;
  t.after(() => {
    if (prev === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prev;
    fs.rmSync(base, { recursive: true, force: true });
  });
  process.env.OCTRA_HOME = linkDir;
  assert.throws(() => assertWritableStateDir(), IoError);

  process.env.OCTRA_HOME = realDir;
  assert.equal(assertWritableStateDir(), realDir);
  const target = path.join(base, 'other.json');
  fs.writeFileSync(target, '{}\n');
  fs.symlinkSync(target, path.join(realDir, 'config.json'));
  assert.throws(() => assertWritableStateDir(), IoError);
});

test('H6: v0.8.0 lockSession locks a real v0.7.1 legacy daemon requiring session_id and owner_token', async t => {
  const wallet = generateWallet();
  const circleId = generateWallet().address;
  const rpcUrl = 'https://devnet.octrascan.io/rpc';
  const sessionId = crypto.randomUUID();
  const client = { circleId, rpcUrl, signer: { address: wallet.address, privB64: wallet.private_key } };
  const expectedToken = ownerSessionToken(client, {
    session_id: sessionId,
    circle_id: circleId,
    address: wallet.address,
    rpc_url: rpcUrl
  });
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-h6-legacy-'));
  const sockPath = path.join(tmpDir, 'legacy.sock');
  let locked = false;
  const server = net.createServer(sock => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', chunk => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (req.op === 'ping') {
          const result = {
            ok: true,
            unlocked: true,
            session_id: sessionId,
            circle_id: circleId,
            rpc_url: rpcUrl,
            address: wallet.address,
            owner_token_required: true,
            session_protocol: 3
          };
          sock.write(JSON.stringify({ id: req.id || 0, ok: true, result }) + '\n');
        } else if (req.op === 'lock') {
          const p = req.params || {};
          if (p.session_id !== sessionId || p.owner_token !== expectedToken) {
            sock.write(JSON.stringify({ id: req.id || 0, ok: false, error: 'owner approval token required' }) + '\n');
          } else {
            locked = true;
            sock.write(JSON.stringify({ id: req.id || 0, ok: true, result: { ok: true, locked: true } }) + '\n');
          }
        }
      }
    });
  });
  await new Promise(r => server.listen(sockPath, r));
  t.after(() => {
    server.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  await assert.rejects(() => lockSession(sockPath, async () => 'wrong-token', 2000), AuthError);
  assert.equal(locked, false);

  const res = await lockSession(sockPath, async p => ownerSessionToken(client, p), 2000);
  assert.equal(res.result.locked, true);
  assert.equal(locked, true);
});

test('H7: deployNew surfaces tx_hash, circle_id, and journal_error on checkpoint failure without submitting init', async t => {
  const wallet = generateWallet();
  const submittedOps = [];
  let lastDeployHash = '';
  t.mock.method(Rpc.prototype, 'runtimeVersion', async () => ({ chain_id: 'octra-devnet-9871-cluster' }));
  t.mock.method(Rpc.prototype, 'call', async (method, params) => {
    if (method === 'octra_balance') return { result: { nonce: 1, pending_nonce: 1, balance_raw: '10000000' } };
    if (method === 'octra_submit') {
      submittedOps.push(params[0].op_type);
      lastDeployHash = octraTxHash(params[0]);
      return { result: { tx_hash: lastDeployHash } };
    }
    return { result: { status: 'confirmed', epoch: 1 } };
  });
  await assert.rejects(
    () =>
      AgentCloudClient.deployNew({
        rpcUrl: 'https://devnet.octrascan.io/rpc',
        network: 'devnet',
        wallet,
        wasmBytes: fs.readFileSync(WASM_PATH),
        password: 'strong-password-1234',
        handle: 'owner',
        onStep: ({ step, status }) => {
          if (step === 'deploy' && status === 'submitted') throw new IoError('simulated checkpoint disk full');
        }
      }),
    err =>
      err instanceof RpcError &&
      err.tx_hash === lastDeployHash &&
      /^oct/.test(err.circle_id) &&
      /simulated checkpoint disk full/.test(err.journal_error) &&
      err.state === 'unknown'
  );
  assert.deepEqual(submittedOps, ['deploy_circle']);
});

test('H8: archiveNote and daemon ctx_put preserve local-only tag so archived private notes stay hidden from cloud agents', async () => {
  const archived = archiveNote(
    { slot: 'private-memo', title: 'secret', body: 'TOP_SECRET', tags: ['local-only'], rev: 1 },
    'cli'
  );
  assert.deepEqual(archived.tags, ['local-only']);
  assert.equal(archived.archive, true);

  const stored = new Map([
    [
      'private-memo',
      { cid: 1, slot: 'private-memo', title: 'secret', body: 'TOP_SECRET', tags: ['local-only'], rev: 1, archived: false }
    ]
  ]);
  const client = {
    async getContext(slot) {
      return stored.get(slot) || null;
    },
    async putContext(p) {
      const next = {
        cid: 1,
        slot: p.slot,
        title: p.title,
        body: p.body,
        tags: p.tags || [],
        rev: 2,
        archived: Boolean(p.archive)
      };
      stored.set(p.slot, next);
      return next;
    },
    async listContexts({ includeArchived }) {
      const list = [...stored.values()].filter(c => includeArchived || !c.archived);
      return { total: list.length, contexts: list };
    }
  };
  const state = { proposals: new Map(), nextProposalId: 1 };
  await dispatchRpc(
    client,
    state,
    { op: 'ctx_put', params: { slot: 'private-memo', title: 'secret', body: 'TOP_SECRET', archive: true } },
    true
  );
  assert.deepEqual(stored.get('private-memo').tags, ['local-only']);
  const agentList = await dispatchRpc(client, state, { op: 'ctx_list', params: { includeArchived: true } }, false);
  assert.equal(agentList.contexts.length, 0);
  await assert.rejects(() => dispatchRpc(client, state, { op: 'ctx_get', params: { slot: 'private-memo' } }, false), AuthError);
});

test('H9: TUI @local passes sessionSock: null when app.session is null and executeTool checks expectedCircleId', async t => {
  const circleA = generateWallet().address;
  const circleB = generateWallet().address;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-h9-iso-'));
  const sockB = path.join(tmpDir, 'b.sock');
  const srvB = await startSessionServer(
    {
      circleId: circleB,
      rpcUrl: 'https://devnet.octrascan.io/rpc',
      network: 'devnet',
      handle: 'b',
      keyEpoch: 1,
      signer: generateWallet()
    },
    { sockPath: sockB, ttlSec: 60, writePid: false }
  );
  t.after(async () => {
    await srvB.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const captured = [];
  const app = { ...demoWorkspace(), demo: false, session: null, localModel: { url: 'http://127.0.0.1:11434/v1', model: 'qwen' } };
  const actions = chatActions(app, {
    client: { circleId: circleA, rpcUrl: 'https://devnet.octrascan.io/rpc', signer: generateWallet() },
    notify() {},
    draw() {},
    open() {},
    feed() {},
    poll: async () => {},
    refresh: async () => {},
    rememberActiveAgent() {},
    runLocal: async opts => {
      captured.push(opts);
      return { code: 0, stdout: 'ok' };
    }
  });
  await actions.runLocalPrompt('hello');
  await new Promise(r => setTimeout(r, 20));
  assert.equal(captured.length, 1);
  assert.equal(captured[0].sessionSock, null);

  await assert.rejects(() => executeTool('cloud_status', {}, { sockPath: null }), AuthError);
  await assert.rejects(
    () => executeTool('cloud_status', {}, { sockPath: sockB, expectedCircleId: circleA }),
    /different workspace/
  );
});

test('H11: reviewBridge rolls back prior mainnet receipt on pre-signing RpcError or ValidationError', async () => {
  const recipient = generateWallet().address;
  const priv32 = crypto.randomBytes(32);
  const { evmAddressFromPriv } = await import('../lib/chains.js');
  const from = evmAddressFromPriv(priv32);
  const { encodeBurnToOctra } = await import('../lib/bridge-abi.js');
  const { OCTRA_BRIDGE_CONTRACTS } = await import('../lib/octra-docs.js');
  const badPrepared = {
    family: 'evm',
    chain: 'evm',
    chain_id: 1,
    from,
    to: OCTRA_BRIDGE_CONTRACTS.ethereum_bridge_address,
    amount: '0',
    amount_raw: '0',
    data: encodeBurnToOctra(recipient, 2000000n),
    nonce: 0,
    gas_limit: '120000',
    gas_estimated: true,
    simulation_ok: true,
    max_fee_wei: '20000000000',
    max_priority_fee_wei: '1000000000',
    rpc_url: 'https://127.0.0.1:8545'
  };
  await assert.rejects(
    () => signAndBroadcastWoctBridge({ priv32, prepared: badPrepared, expectedRecipient: recipient, expectedWoctRaw: '2000000' }),
    err => err instanceof ValidationError && err.before_sign === true
  );

  const prior = { status: 'submitted', hash: '0x' + '9'.repeat(64), amount: '2', recipient, from };
  let saved = prior;
  const sessionEvm = {
    priv32,
    address: from,
    record: prior,
    remember: r => {
      saved = r;
      sessionEvm.record = r;
    }
  };
  let menuCalls = 0;
  const res = await reviewBridge({
    menu: async title => {
      menuCalls++;
      if (/review ethereum bridge transaction/.test(title)) return 'sign';
      return 'wait';
    },
    ask: async () => '2',
    run: async (label, fn) => {
      if (/simulating/.test(label)) {
        return {
          woct_amount: '2',
          woct_raw: '2000000',
          octra_recipient: recipient,
          prepared: { ...badPrepared, simulation_ok: true }
        };
      }
      return fn();
    },
    address: recipient,
    net: { id: 'mainnet' },
    sessionEvm,
    snap: { woct_balance: '10' },
    alreadyFunded: false,
    limit: 10000000n,
    minRaw: 2000000n,
    minNeededOct: '2',
    recRaw: 5000000n,
    recNeededOct: '5'
  });
  assert.match(res, /bridge refused before signing/);
  assert.equal(saved.hash, prior.hash);
  assert.equal(menuCalls, 1);
  priv32.fill(0);
});

test('H12 & M10 & M11(devnet EVM wipe): wizard handle validation, joinWorkspace custom RPC review prompt, and saveBridgeWallet mainnet gate', async t => {
  const dir = withTempHome(t);
  const wallet = generateWallet();
  const circleId = generateWallet().address;
  fs.writeFileSync(
    path.join(dir, 'setup-devnet.json'),
    JSON.stringify({
      version: 1,
      network: 'devnet',
      wallet,
      circle_id: '',
      cloud_name: 'alpha',
      handle: 'alice.eth',
      steps: {
        deploy: { status: 'pending', tx_hash: '', circle_id: '' },
        init: { status: 'pending', tx_hash: '' },
        member_keys: { status: 'pending', tx_hash: '' },
        vault: { status: 'pending', tx_hash: '' }
      }
    })
  );
  t.mock.method(Rpc.prototype, 'call', async () => ({ result: { balance_raw: '3000000' } }));
  t.mock.method(Rpc.prototype, 'runtimeVersion', async () => ({ chain_id: 'octra-devnet-9871-cluster' }));
  let promptedHandle = false;
  let validatorRejectedBad = false;
  let resumedOnce = false;
  await assert.rejects(
    () =>
      createWorkspace({
        interactive: true,
        version: '0.8.0',
        presetNetwork: 'devnet',
        presetRpc: '',
        sessionEvm: { priv32: Buffer.alloc(32, 9), address: '0x' + '1'.repeat(40), record: null },
        privacyDisplayLabel: () => 'scoped',
        setupPrivacyNotes: [],
        ok() {},
        say() {},
        step: (_n, text) => text,
        run: async (_l, fn) => fn({ update() {} }),
        retry: async (_t, fn) => fn(),
        help: async () => {},
        menu: async title => (/existing setup/.test(title) && !resumedOnce ? ((resumedOnce = true), 'resume') : 'back'),
        ask: async (title, extra) => {
          if (/public handle/.test(title)) {
            promptedHandle = true;
            validatorRejectedBad = Boolean(extra.validate?.('alice.eth'));
            assert.equal(extra.validate?.('alice_ok'), '');
          }
          return null;
        },
        secret: async () => null
      }),
    err => err.code === 'OCTRA_WELCOME'
  );
  assert.equal(promptedHandle, true);
  assert.equal(validatorRejectedBad, true);

  let savedOnDevnet = false;
  const evm = { priv32: Buffer.alloc(32, 3), address: '0x' + '2'.repeat(40) };
  await saveBridgeWallet(
    {
      network: 'devnet',
      async importWallet() {
        savedOnDevnet = true;
      }
    },
    evm,
    { menu: async () => 'save', run: async (_l, fn) => fn(), ok() {} }
  );
  assert.equal(savedOnDevnet, false);
  assert.equal(evm.priv32, null);

  assert.throws(
    () =>
      parseRecoveryFile({
        schema: 'octra-workspace-recovery',
        version: 1,
        network: 'mainnet',
        circle_id: circleId,
        rpc_url: 'http://169.254.169.254/rpc'
      }),
    ValidationError
  );

  const recPath = path.join(dir, 'custom.octra.json');
  fs.writeFileSync(
    recPath,
    JSON.stringify({
      schema: 'octra-workspace-recovery',
      version: 1,
      network: 'mainnet',
      circle_id: circleId,
      handle: 'owner',
      rpc_url: 'https://evil-custom.example/rpc'
    })
  );
  let sawRpcReview = false;
  let networkProbed = false;
  const joinSteps = [
    { kind: 'menu', match: /restore or join/, pick: 'file' },
    { kind: 'ask', match: /restore from recovery file/, pick: recPath },
    {
      kind: 'menu',
      match: /review recovery RPC endpoint/,
      assert: ({ choices, fields }) => {
        sawRpcReview = true;
        assert.equal(networkProbed, false, 'must prompt before connecting to recovery custom RPC');
        assert.equal(choices[0].value, 'default');
        assert.equal(fields['recovery RPC'], 'https://evil-custom.example/rpc');
      },
      pick: 'back'
    },
    { kind: 'ask', match: /restore from recovery file/, pick: null },
    { kind: 'menu', match: /restore or join/, pick: 'back' }
  ];
  let idx = 0;
  await assert.rejects(
    () =>
      joinWorkspace({
        interactive: true,
        presetNetwork: '',
        presetRpc: '',
        run: async (_l, fn) => {
          networkProbed = true;
          return fn();
        },
        retry: async (_t, fn) => fn(),
        menu: async (title, choices, fields) => {
          const step = joinSteps[idx++];
          assert.match(title, step.match);
          step.assert?.({ choices, fields });
          return step.pick;
        },
        ask: async (title, spec) => {
          const step = joinSteps[idx++];
          assert.match(title, step.match);
          if (step.pick) assert.equal(spec.validate(step.pick), '');
          return step.pick;
        },
        secret: async () => null
      }),
    err => err.code === 'OCTRA_WELCOME'
  );
  assert.equal(sawRpcReview, true);
  assert.equal(networkProbed, false);
});

test('M1, M4, L8: cli/cloud.mjs shim, octra-cli/rpc + client exports with Signer.fromFile, and OCTRA_SOCK in /tmp & 0755 dir', async t => {
  const ver = spawnSync(process.execPath, [path.join(ROOT, 'cli/cloud.mjs'), '--version'], { encoding: 'utf8', timeout: 10000 });
  assert.equal(ver.status, 0, ver.stderr);
  const pkgVer = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  assert.equal(ver.stdout.trim(), 'octra ' + pkgVer);

  const mcp = spawn(process.execPath, [path.join(ROOT, 'cli/cloud.mjs'), 'mcp-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => mcp.kill('SIGKILL'));
  const mcpReply = await new Promise((resolve, reject) => {
    let out = '';
    mcp.stdout.on('data', c => {
      out += c.toString('utf8');
      if (out.includes('\n')) resolve(JSON.parse(out.trim()));
    });
    mcp.on('error', reject);
    mcp.stdin.end('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n');
  });
  assert.equal(mcpReply.result.protocolVersion, '2025-06-18');

  assert.equal(typeof defaultStateDir, 'function');
  assert.equal(typeof readWalletFile, 'function');
  assert.equal(typeof writeAtomic, 'function');
  assert.equal(typeof readWasmUpgradePayload, 'function');
  assert.equal(typeof NodeClient.deployNew, 'function');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m4-l8-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const wallet = generateWallet();
  const wFile = path.join(tmpDir, 'w.json');
  fs.writeFileSync(wFile, JSON.stringify(wallet));
  const signer = Signer.fromFile(new Rpc('https://devnet.octrascan.io/rpc', 'devnet'), wFile);
  assert.equal(signer.address, wallet.address);
  assert.equal(Signer.fromFile(wFile).address, wallet.address);

  fs.chmodSync(tmpDir, 0o755);
  const sockIn755 = path.join(tmpDir, 'custom.sock');
  const sockInTmp = path.join(os.tmpdir(), `octra-l8-${process.pid}-${Date.now()}.sock`);
  const fakeClient = {
    circleId: generateWallet().address,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    network: 'devnet',
    signer: wallet
  };
  const s1 = await startSessionServer(fakeClient, { sockPath: sockIn755, ttlSec: 30, writePid: false });
  const s2 = await startSessionServer(fakeClient, { sockPath: sockInTmp, ttlSec: 30, writePid: false });
  t.after(async () => {
    await s1.close();
    await s2.close();
    fs.rmSync(sockInTmp, { force: true });
  });
  assert.equal(fs.statSync(tmpDir).mode & 0o777, 0o755, 'user 0755 socket parent dir must keep permissions');
  assert.equal(fs.statSync(sockIn755).mode & 0o777, 0o600);
  assert.equal(fs.statSync(sockInTmp).mode & 0o777, 0o600);
});

test('M2, M5, M7, M8, M9, M11: archived W1 history, TUI token refresh, intent/privacy/onboarding/custom-agent hardening', async t => {
  const owner = generateWallet();
  const member = generateWallet();
  const parentId = generateWallet().address;
  const childId = generateWallet().address;
  const bundle = generateEpochBundle();
  const { pubB64 } = await deriveP256FromSeed(member.private_key);
  const eph = crypto.createECDH('prime256v1');
  eph.generateKeys();
  const ephPub = eph.getPublicKey().toString('base64');
  const shared = eph.computeSecret(Buffer.from(pubB64, 'base64'));
  const info = Buffer.from(`octra:cloud:w1:${parentId}:1:${member.address}:${ephPub}`, 'utf8');
  const kek = Buffer.from(crypto.hkdfSync('sha256', shared, Buffer.alloc(32), info, 32));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  cipher.setAAD(info);
  const ct = Buffer.concat([cipher.update(bundle.raw), cipher.final()]);
  const w1 = `W1:${ephPub}:${Buffer.concat([iv, ct, cipher.getAuthTag()]).toString('base64')}`;

  const memberClient = new AgentCloudClient({
    rpcUrl: 'https://offline.invalid',
    network: 'devnet',
    circleId: childId,
    signer: member,
    ownerAddress: owner.address,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey
  });
  memberClient.rpc.viewJson = async (cid, method) => {
    if (method === 'get_meta' && cid === childId)
      return {
        initialized: true,
        archived: false,
        next_circle: '',
        prev_circle: parentId,
        owner: owner.address,
        shard_index: 2,
        kv_bytes: 10,
        key_epoch: 1
      };
    if (method === 'get_meta' && cid === parentId)
      return {
        initialized: true,
        archived: true,
        next_circle: childId,
        prev_circle: '',
        owner: owner.address,
        shard_index: 1,
        kv_bytes: 10,
        key_epoch: 1
      };
    if (method === 'get_epoch_keys' && cid === parentId)
      return { key_epoch: 1, salt: 'aa'.repeat(16), pw_wraps: [], member_wraps: [{ epoch: 1, wrap: w1 }], next_epoch: 0 };
    return {};
  };
  const opened = [];
  for await (const shard of memberClient.workspaceHistory()) opened.push(shard.circle);
  assert.deepEqual(opened, [childId, parentId]);
  await assert.rejects(async () => {
    for await (const _ of memberClient.workspaceHistory({ allowUnsignedLegacy: false })) assert.ok(_);
  }, /unsigned W1/);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m5-tok-'));
  const sockPath = path.join(tmpDir, 'session.sock');
  const prevSock = process.env.OCTRA_SOCK;
  process.env.OCTRA_SOCK = sockPath;
  t.after(() => {
    if (prevSock === undefined) delete process.env.OCTRA_SOCK;
    else process.env.OCTRA_SOCK = prevSock;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const liveClient = {
    circleId: childId,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    network: 'devnet',
    handle: 'owner',
    keyEpoch: 1,
    signer: { address: owner.address, privB64: owner.private_key, pubB64: owner.public_key }
  };
  const s2 = await startSessionServer(liveClient, { sockPath, ttlSec: 60, writePid: false, ownerToken: 's2-secret' });
  t.after(() => s2.close());
  const ping2 = await sessionCall('ping', {}, sockPath);
  const app = { ...demoWorkspace(), demo: false, session: ping2, errors: {} };
  let quitCalled = false;
  const actions = createActions(app, {
    client: liveClient,
    ownerToken: 'stale-s1-token',
    notify() {},
    draw() {},
    open() {},
    feed() {},
    busy() {},
    quit() {
      quitCalled = true;
    }
  });
  await actions.submit('/lock');
  assert.equal(quitCalled, true);

  assert.throws(() => parseIntent('transfer treasury 10 oct to alice'), /ambiguous transfer order/);
  assert.throws(
    () => parseIntent('send 1 eth to 0x1111111111111111111111111111111111111111 on\u200b base'),
    /invisible characters/
  );
  assert.throws(() => parseIntent(`send 2 oct f\u200brom octra to ${owner.address}`), /invisible characters/);
  await assert.rejects(
    () =>
      executeIntent(
        {
          async listWallets() {
            return {
              primary_wallet: { name: 'octra', chain: 'octra', address: owner.address, is_primary: true, has_signer: true },
              wallets: [
                { name: 'eth1', chain: 'evm', address: '0x' + '1'.repeat(40), has_signer: true },
                { name: 'eth2', chain: 'evm', address: '0x' + '2'.repeat(40), has_signer: true }
              ]
            };
          }
        },
        'send 0.1 eth to 0x3333333333333333333333333333333333333333'
      ),
    /multiple evm signing wallets/
  );

  const parsedMd = parseHandoffMarkdown('---\nvisibility: Local-Only\nprivate: false\nprivate: true\n---\n# H\nbody\n');
  assert.equal(parsedMd.private, true);
  const exportedMd = formatHandoffMarkdown({
    title: 'secret task',
    from_agent: 'owner',
    to_agent: 'codex',
    status: 'open',
    tags: ['local-only'],
    created_at: '2027-01-01T00:00:00Z'
  });
  assert.match(exportedMd, /^private: true$/m);

  const lockedClient = {
    circleId: childId,
    handle: 'owner',
    async getContext() {
      return { rev: 7, locked: true };
    }
  };
  await assert.rejects(() => planEntry(lockedClient, { op: 'add', kind: 'decision', text: 'new' }), /locked/);
  await assert.rejects(() => shareNote(lockedClient, { slot: 'memory/note', body: 'hi' }), /locked/);

  const sha = sha256Hex('---\nprivate: true\n---\n# Secret\n');
  const slot = 'records/handoffs/' + sha;
  const files = await checkoutFiles({
    async listContexts() {
      return { truncated: false, contexts: [{ slot: 'memory/locked', locked: true }] };
    },
    async *workspaceHistory() {
      yield {
        archived: false,
        async listHeaders() {
          return [];
        },
        async listHandoffs() {
          return {
            truncated: false,
            handoffs: [{ hid: 1, status: 'open', to_agent: 'codex', refs: ['markdown:sha256:' + sha] }]
          };
        },
        async getHandoff() {
          return {
            hid: 1,
            title: 't',
            from_agent: 'owner',
            to_agent: 'codex',
            status: 'open',
            refs: ['markdown:sha256:' + sha],
            ctx_slots: [slot]
          };
        },
        async getContext() {
          return { slot, body: '---\nprivate: true\n---\n# Secret\n', tags: ['local-only'] };
        }
      };
    }
  });
  assert.equal(files.length, 0);

  assert.throws(() => assertSafeOnboardingQuestion('my pw is ' + generatePassphrase()), /recovery secret/);
  assert.throws(
    () => assertSafeOnboardingQuestion('abandon ability able about above absent absorb abstract absurd abuse deploy accident'),
    /seed phrase/
  );
  assert.throws(() => assertSafeOnboardingQuestion('[' + new Array(32).fill(7).join(',') + ']'), /recovery secret/);
  let kimiArgs = null;
  await runPreCircleAgentHelp({
    agentId: 'kimi',
    question: 'how do i fund?',
    spawnFn: async (_bin, argv) => ((kimiArgs = argv), { code: 0, signal: null, stdout: 'ok', stderr: '' })
  });
  assert.ok(kimiArgs.some(a => a.startsWith('--prompt=')));

  assert.throws(() => validateCustomAgentManifest({ id: 'mycli', command: 'echo', interactive_args: ['bad\0arg'] }), /NUL bytes/);
  await assert.rejects(
    () =>
      runCustomCliAgent(
        { id: 'mycli', type: 'cli', command: 'echo', args: ['{{prompt}}'], model_flag: '--m' },
        { model: '--inject' }
      ),
    /invalid model id/
  );
  const resCustom = await runCustomCliAgent(
    { id: 'mycli', type: 'cli', command: process.execPath, args: ['-e', 'console.log(process.argv[1])', '{{prompt}}'] },
    { briefing: 'BRIEFING_ONCE', prompt: 'literal {{briefing}} token' }
  );
  assert.equal(resCustom.stdout.split('BRIEFING_ONCE').length - 1, 1);
});

test('M3 & M11(propose attribution): chat sync now fails on pull error and agent --yes refuses without orphaned proposal', async t => {
  const dir = withTempHome(t);
  const owner = generateWallet();
  const circleId = generateWallet().address;
  const bundle = generateEpochBundle();
  saveWorkspaceConfig({
    network: 'devnet',
    rpc_url: 'https://devnet.octrascan.io/rpc',
    circle_id: circleId,
    owner: owner.address,
    handle: 'owner'
  });
  saveChatSyncPolicy(
    { network: 'devnet', circleId, owner: owner.address },
    { mode: 'sync', consented_at: new Date().toISOString() },
    dir
  );

  const prevExit = process.exitCode;
  t.after(() => {
    process.exitCode = prevExit;
  });
  t.mock.method(AgentCloudClient, 'unlock', async () => {
    const c = new AgentCloudClient({
      rpcUrl: 'https://devnet.octrascan.io/rpc',
      network: 'devnet',
      circleId,
      signer: owner,
      ownerAddress: owner.address,
      keyEpoch: 1,
      keysByEpoch: new Map([[1, bundle.encKey]]),
      slotKey: bundle.slotKey
    });
    c.getContext = async () => {
      throw new RpcError('fixture RPC temporarily unavailable');
    };
    return c;
  });
  process.exitCode = 0;
  const chatRes = await chatCmd({
    pos: ['chat', 'sync', 'now'],
    opts: { json: true, password: 'test-password-1234' },
    activeSock: null
  });
  assert.equal(chatRes.ok, false);
  assert.match(chatRes.error, /fixture RPC temporarily unavailable/);
  assert.equal(process.exitCode, 1);
  process.exitCode = 0;

  const sockPath = path.join(dir, 'agent-attr.sock');
  const prevSock = process.env.OCTRA_SOCK;
  const prevAgent = process.env.OCTRA_AGENT;
  process.env.OCTRA_SOCK = sockPath;
  process.env.OCTRA_AGENT = 'codex';
  t.after(() => {
    if (prevSock === undefined) delete process.env.OCTRA_SOCK;
    else process.env.OCTRA_SOCK = prevSock;
    if (prevAgent === undefined) delete process.env.OCTRA_AGENT;
    else process.env.OCTRA_AGENT = prevAgent;
  });
  const srv = await startSessionServer(
    {
      circleId,
      rpcUrl: 'https://devnet.octrascan.io/rpc',
      network: 'devnet',
      handle: 'owner',
      keyEpoch: 1,
      signer: owner,
      async prepareWalletTx() {
        return {
          wallet: 'octra',
          chain: 'octra-devnet',
          address: owner.address,
          prepared: {
            family: 'octra',
            chain: 'octra-devnet',
            from: owner.address,
            to: generateWallet().address,
            amount: '1',
            unit: 'OCT'
          }
        };
      }
    },
    { sockPath, ttlSec: 60, writePid: false }
  );
  t.after(() => srv.close());

  const connYes = await connectWorkspace({
    cmd: 'wallet',
    pos: ['wallet', 'send', 'octra'],
    opts: { yes: true },
    isAgentSubprocess: true
  });
  await assert.rejects(
    () => connYes.propose('wallet_propose_tx', { name: 'octra', to: generateWallet().address, amount: '1' }),
    AuthError
  );
  const afterYes = await sessionCall('wallet_proposals', { status: 'all' }, sockPath);
  assert.equal(afterYes.total, 0, 'rejected agent --yes must not leave an orphaned pending proposal');

  const connProp = await connectWorkspace({
    cmd: 'wallet',
    pos: ['wallet', 'send', 'octra'],
    opts: { propose: true },
    isAgentSubprocess: true
  });
  await connProp.propose('wallet_propose_tx', { name: 'octra', to: generateWallet().address, amount: '1' });
  const afterProp = await sessionCall('wallet_proposals', { status: 'all' }, sockPath);
  assert.equal(afterProp.total, 1);
  assert.equal(afterProp.proposals[0].agent, 'codex');
});

test('v0.8.0 adversarial fixes: dropped Octra/circle/Solana broadcasts keep tx_hash & unknown state, private recovery RPC gated, duplicate wallets rejected, Node 20.0 finality confirms', async t => {
  const wallet = generateWallet();
  const recipient = generateWallet().address;
  const dropSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { method } = JSON.parse(body);
    if (method === 'octra_submit') return req.socket.destroy();
    res.writeHead(200, { 'content-type': 'application/json' });
    if (method === 'octra_runtimeVersion')
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { chain_id: 'octra-devnet-9871-cluster' } }));
    if (method === 'octra_balance')
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { balance: '10', balance_raw: '10000000', nonce: 7 } }));
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
  });
  await new Promise(r => dropSrv.listen(0, '127.0.0.1', r));
  t.after(() => dropSrv.close());
  const dropUrl = `http://127.0.0.1:${dropSrv.address().port}/rpc`;
  const signer = new Signer(new Rpc(dropUrl, 'devnet'), wallet);

  const octSigned = [];
  const octRes = await signAndBroadcastChainTx({
    walletSecretValue: '',
    prepared: {
      family: 'octra',
      chain: 'octra-devnet',
      op: 'transfer',
      from: wallet.address,
      to: recipient,
      amount: '1',
      amount_raw: '1000000',
      unit: 'OCT',
      rpc_url: dropUrl
    },
    octraSigner: signer,
    onSigned: info => octSigned.push(info)
  });
  assert.equal(octRes.ok, false);
  assert.equal(octRes.pending, true);
  assert.equal(octRes.state, 'unknown');
  assert.match(octRes.tx_hash, /^[0-9a-f]{64}$/);
  assert.equal(octSigned[0]?.tx_hash, octRes.tx_hash);

  const circleSigned = [];
  const circleRes = await signAndBroadcastChainTx({
    walletSecretValue: '',
    prepared: {
      family: 'octra',
      chain: 'octra-devnet',
      op: 'circle_call',
      method: 'ping',
      params: [],
      from: wallet.address,
      to: recipient,
      amount: '0',
      amount_raw: '0',
      unit: 'OCT',
      rpc_url: dropUrl
    },
    octraSigner: signer,
    onSigned: info => circleSigned.push(info)
  });
  assert.equal(circleRes.ok, false);
  assert.equal(circleRes.pending, true);
  assert.equal(circleRes.state, 'unknown');
  assert.match(circleRes.tx_hash, /^[0-9a-f]{64}$/);
  assert.equal(circleSigned[0]?.tx_hash, circleRes.tx_hash);

  assert.match(
    octraTxHash({
      from: wallet.address,
      to_: recipient,
      amount: '1',
      nonce: 1,
      ou: '1000',
      timestamp: 1700000000.5,
      signature: 'sig',
      op_type: 'standard',
      public_key: wallet.public_key
    }),
    /^[0-9a-f]{64}$/
  );

  let unlocks = 0;
  await assert.rejects(
    () =>
      verifyRecoveryRestore({
        recovery: {
          schema: 'octra-workspace-recovery',
          version: 1,
          network: 'devnet',
          circle_id: wallet.address,
          handle: 'owner',
          rpc_url: 'http://127.0.0.1:1/private'
        },
        password: 'recovery-password-1234',
        unlockFn: async () => {
          unlocks++;
          return {};
        }
      }),
    ValidationError
  );
  assert.equal(unlocks, 0, 'verifyRecoveryRestore must reject unreviewed private/custom rpc_url before calling unlockFn');

  const dupWallets = [
    { name: 'same', chain: 'evm', address: '0x' + '1'.repeat(40), has_signer: true },
    { name: 'same', chain: 'evm', address: '0x' + '2'.repeat(40), has_signer: true }
  ];
  assert.throws(() => findWallet(dupWallets, 'same'), /duplicate wallet name/i);
  assert.throws(
    () => transferWallets({ chain: 'evm', asset: 'ETH', wallet: 'same', explicit_chain: true, reason: '' }, dupWallets),
    /duplicate wallet name/i
  );

  const finSrv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'confirmed', epoch: 42 } }));
    });
  });
  await new Promise(r => finSrv.listen(0, '127.0.0.1', r));
  t.after(() => finSrv.close());
  const origAny = AbortSignal.any;
  AbortSignal.any = undefined;
  t.after(() => {
    AbortSignal.any = origAny;
  });
  const finRpc = new Rpc(`http://127.0.0.1:${finSrv.address().port}/rpc`, 'devnet');
  finRpc._finalityTimeoutMs = 150;
  const finSigner = new Signer(finRpc, wallet);
  const finOut = await finSigner._awaitFinality({ tx_hash: 'h_node20', op_type: 'standard' });
  assert.equal(finOut.ok, true);
  assert.equal(finOut.state, 'confirmed');
  assert.equal(finOut.status, 'confirmed');

  const solWallet = generateExternalWallet('solana');
  const solRecipient = generateExternalWallet('solana').address;
  const freshBh = generateExternalWallet('solana').address;
  const solSigned = [];
  let solBlockhashFetches = 0;
  mockPinnedHttp(t, async (url, init) => {
    const { method } = JSON.parse(String(init?.body || '{}'));
    if (String(url).includes('sol-drop.offline.invalid')) {
      if (method === 'getGenesisHash')
        return { ok: true, json: async () => ({ result: '5eykt4UsFv8P8NJdTREpY1vzqKqZKvdpKuc147dw2N9d' }) };
      if (method === 'getLatestBlockhash') {
        solBlockhashFetches++;
        return { ok: true, json: async () => ({ result: { value: { blockhash: freshBh } } }) };
      }
      if (method === 'sendTransaction') throw new RpcError('socket hang up');
    }
    throw new RpcError(`unexpected mock rpc ${url} ${method}`);
  });
  await assert.rejects(
    () =>
      signAndBroadcastChainTx({
        walletSecretValue: JSON.stringify(solWallet.secret),
        prepared: {
          family: 'solana',
          chain: 'solana',
          from: solWallet.address,
          to: solRecipient,
          amount: '0.01',
          amount_raw: '10000000',
          unit: 'SOL',
          recent_blockhash: solWallet.address,
          rpc_url: 'https://sol-drop.offline.invalid/rpc'
        },
        onSigned: info => solSigned.push(info)
      }),
    err =>
      typeof err.tx_hash === 'string' &&
      err.tx_hash.length > 20 &&
      err.state === 'unknown' &&
      solSigned[0]?.tx_hash === err.tx_hash
  );
  assert.equal(solBlockhashFetches, 1, 'Solana approval must fetch a fresh blockhash at signing time');
});

test('a9 audit fixes: lost-submit recovery (setup/reset/chat/nonce), 2xx/5xx submit shapes, chat poll flush, lazy/async SDK, rollover retry, MCP wallet kind, Unix sock cap', async t => {
  const dir = withTempHome(t);
  const wallet = generateWallet();
  const recipient = generateWallet().address;
  const circleId = generateWallet().address;

  let submitMode = 'accepted_no_hash';
  let chainNonce = 4;
  const seenNonces = [];
  const rpcSrv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { method, params } = JSON.parse(body);
    if (method === 'octra_runtimeVersion') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { chain_id: 'octra-devnet-9871-cluster' } }));
    }
    if (method === 'octra_balance') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { balance_raw: '10000000', nonce: chainNonce } }));
    }
    if (method === 'octra_transaction') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'confirmed', epoch: 5 } }));
    }
    if (method === 'octra_submit') {
      seenNonces.push(params[0].nonce);
      if (submitMode === 'drop') return req.socket.destroy();
      if (submitMode === 'accepted_no_hash') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { accepted: true } }));
      }
      if (submitMode === 'string_hash') {
        chainNonce = params[0].nonce;
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: octraTxHash(params[0]) }));
      }
      if (submitMode === 'mismatch_hash') {
        res.writeHead(200, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tx_hash: 'f'.repeat(64) } }));
      }
      if (submitMode === 'json_504') {
        res.writeHead(504, { 'content-type': 'application/json' });
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'gateway timeout' } }));
      }
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
  });
  await new Promise(r => rpcSrv.listen(0, '127.0.0.1', r));
  t.after(() => rpcSrv.close());
  const signer = new Signer(new Rpc(`http://127.0.0.1:${rpcSrv.address().port}/rpc`, 'devnet'), wallet);

  const cbHashes = [];
  const rAccepted = await signer.transferOct(recipient, '1000', info => cbHashes.push(info.tx_hash));
  assert.equal(rAccepted.state, 'unknown');
  assert.match(rAccepted.tx_hash, /^[0-9a-f]{64}$/);
  assert.equal(cbHashes.length, 1);

  submitMode = 'json_504';
  const r504 = await signer.transferOct(recipient, '1000', info => cbHashes.push(info.tx_hash));
  assert.equal(r504.state, 'unknown');
  assert.match(r504.tx_hash, /^[0-9a-f]{64}$/);
  assert.equal(cbHashes.length, 2);

  submitMode = 'drop';
  const rDrop = await signer.transferOct(recipient, '1000');
  assert.equal(rDrop.state, 'unknown');
  submitMode = 'string_hash';
  const rNext = await signer.transferOct(recipient, '1000');
  assert.equal(rNext.ok, true);
  assert.match(rNext.tx_hash, /^[0-9a-f]{64}$/);
  assert.equal(seenNonces.at(-1), seenNonces.at(-2), 'lost submit must not advance _lastSubmittedNonce and cause a nonce gap');

  submitMode = 'mismatch_hash';
  const rMismatch = await signer.transferOct(recipient, '1000');
  assert.equal(rMismatch.ok, false);
  assert.equal(rMismatch.state, 'unknown');
  assert.notEqual(rMismatch.tx_hash, 'f'.repeat(64), 'mismatched RPC hash must not override signed localTxHash');

  const notFoundRpc = {
    async call(method) {
      if (method === 'octra_balance') return { result: { balance_raw: '5000000' } };
      if (method === 'octra_transaction' || method === 'contract_receipt')
        return { error: { code: 112, message: 'transaction not found' } };
      return { result: null };
    },
    async circleInfo() {
      throw new RpcError('octra_circleInfo: {"code":112,"message":"circle not found"}');
    }
  };
  const setupState = {
    network: 'devnet',
    circle_id: circleId,
    steps: { ...defaultSetupSteps(), deploy: { status: 'submitted', tx_hash: 'b'.repeat(64), circle_id: circleId } }
  };
  const recSetup = await reconcileSetupState({ rpc: notFoundRpc, signer, state: setupState });
  assert.equal(recSetup.action, 'continue', 'not-found lost deploy submit must unblock setup resume');
  assert.equal(recSetup.state.steps.deploy.status, 'pending');
  assert.equal(recSetup.state.steps.deploy.tx_hash, '');

  let resetSubmitted = 0;
  const resetClient = {
    circleId,
    rpc: notFoundRpc,
    async clearChatContext({ onSubmitted }) {
      resetSubmitted++;
      await onSubmitted?.({ tx_hash: 'c'.repeat(64) });
      return { ok: true, state: 'confirmed', tx_hash: 'c'.repeat(64) };
    }
  };
  const resetRes = await syncChatReset(resetClient, { pending: 'd'.repeat(64) });
  assert.equal(resetSubmitted, 1, 'syncChatReset must retry when prior lost tx is code 112 not found');
  assert.equal(resetRes.ok, true);

  const bundle = generateEpochBundle();
  const chatSlots = new Map();
  let chatSubmitCount = 0;
  const chatClient = {
    circleId,
    network: 'devnet',
    signer: {
      ...wallet,
      async balance() {
        return { balance_raw: '10000000' };
      }
    },
    slotKey: bundle.slotKey,
    rpc: {
      ...notFoundRpc,
      async resolveFee() {
        return 10000;
      },
      async viewJson() {
        return { archived: false, read_only: false };
      }
    },
    async getContext(slot) {
      return chatSlots.get(slot) || null;
    },
    async putContext({ slot, body, onSubmitted }) {
      chatSubmitCount++;
      if (chatSubmitCount === 1) {
        await onSubmitted?.({ tx_hash: 'e'.repeat(64), ou: 10000, uncertain: true });
        return { ok: false, state: 'unknown', tx_hash: 'e'.repeat(64) };
      }
      const prev = chatSlots.get(slot);
      chatSlots.set(slot, { rev: (prev?.rev || 0) + 1, body });
      await onSubmitted?.({ tx_hash: 'f'.repeat(64), ou: 10000 });
      return { ok: true, state: 'confirmed', tx_hash: 'f'.repeat(64), ou: 10000 };
    }
  };
  const ctrl = createChatSyncEngine({ client: chatClient, network: 'devnet', stateDir: dir, quietMs: 20, maxWaitMs: 40 });
  t.after(() => ctrl.stop());
  ctrl.setMode('sync', { maxBudgetOu: 500000 });
  ctrl.captureMessage({ role: 'user', text: 'hello world' });
  await ctrl.flush();
  assert.equal(chatSubmitCount, 1);
  await ctrl.flush();
  assert.equal(chatSubmitCount, 2, 'chat sync must reconcile code 112 not-found lost submit and resend');
  assert.equal(ctrl.getStatus().queued, 0);

  const missingWasm = path.join(dir, 'missing.wasm');
  const pDeploy = NodeClient.deployNew({
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    wallet,
    password: 'strong-password-1234',
    wasmPath: missingWasm
  });
  assert.equal(typeof pDeploy?.then, 'function', 'NodeClient.deployNew must return a rejected Promise, not throw sync');
  await assert.rejects(pDeploy, /ENOENT|no such file|unable to read/i);
  const pUpgrade = signer.upgradeProgram(circleId, missingWasm);
  assert.equal(typeof pUpgrade?.then, 'function', 'Signer.upgradeProgram must return a rejected Promise');
  await assert.rejects(pUpgrade, /ENOENT|no such file|unable to read/i);

  const listSecrets = MCP_TOOLS.find(tool => tool.name === 'cloud_list_secrets');
  assert.ok(listSecrets.inputSchema.properties.kind.enum.includes('wallet'), 'cloud_list_secrets must include wallet kind');

  if (process.platform !== 'win32') {
    const longSock = path.join(dir, 'a'.repeat(120) + '.sock');
    await assert.rejects(
      () =>
        startSessionServer(
          { circleId, rpcUrl: 'https://devnet.octrascan.io/rpc', network: 'devnet', signer: wallet },
          { sockPath: longSock }
        ),
      /107-byte Unix limit/
    );
  }
});

test('a10 release-gate E2E: agent-spawned mcp-server + OCTRA_CIRCLE isolation, v0.7.1 daemon upgrade, not_found finality/setup, scrypt compat, recovery vault & member --owner', async t => {
  const dir = withTempHome(t);
  const wallet = generateWallet();
  const circleA = generateWallet().address;
  const circleB = generateWallet().address;
  const sockPath = path.join(dir, 'e2e.sock');
  const srv = await startSessionServer(
    {
      circleId: circleA,
      rpcUrl: 'https://devnet.octrascan.io/rpc',
      network: 'devnet',
      handle: 'owner',
      keyEpoch: 1,
      signer: wallet,
      async getStatus() {
        return { circle_id: circleA, address: wallet.address, handle: 'owner', key_epoch: 1 };
      }
    },
    { sockPath, ttlSec: 60, writePid: false }
  );
  t.after(() => srv.close());

  const runMcp = envExtra =>
    new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, [path.join(ROOT, 'cli/cloud.js'), 'mcp-server'], {
        env: { ...process.env, OCTRA_SOCK: sockPath, OCTRA_AGENT: 'claude', OCTRA_CLOUD_AGENT: 'claude', ...envExtra },
        stdio: ['pipe', 'pipe', 'pipe']
      });
      let out = '';
      let err = '';
      proc.stdout.on('data', c => (out += c.toString('utf8')));
      proc.stderr.on('data', c => (err += c.toString('utf8')));
      proc.on('error', reject);
      proc.on('close', code =>
        resolve({
          code,
          lines: out
            .trim()
            .split('\n')
            .filter(Boolean)
            .map(l => JSON.parse(l)),
          err
        })
      );
      proc.stdin.write('{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18"}}\n');
      proc.stdin.write('{"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}\n');
      proc.stdin.write('{"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"cloud_status","arguments":{}}}\n');
      proc.stdin.end();
    });

  const okMcp = await runMcp({ OCTRA_CIRCLE: circleA });
  assert.equal(okMcp.code, 0, okMcp.err);
  assert.equal(okMcp.lines.length, 3);
  assert.equal(okMcp.lines[1].result.tools.length, 24);
  assert.equal(okMcp.lines[2].result.isError, undefined);
  assert.match(okMcp.lines[2].result.content[0].text, new RegExp(circleA));

  const wrongCircle = await runMcp({ OCTRA_CIRCLE: circleB });
  assert.equal(wrongCircle.code, 0, wrongCircle.err);
  assert.equal(wrongCircle.lines[2].result.isError, true);
  assert.match(wrongCircle.lines[2].result.content[0].text, /different workspace/);

  let polls = 0;
  const nfSrv = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      polls++;
      res.writeHead(200, { 'content-type': 'application/json' });
      const status = polls === 1 ? 'not_found' : 'confirmed';
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status, epoch: 7 } }));
    });
  });
  await new Promise(r => nfSrv.listen(0, '127.0.0.1', r));
  t.after(() => nfSrv.close());
  const nfSigner = new Signer(new Rpc(`http://127.0.0.1:${nfSrv.address().port}/rpc`, 'devnet'), wallet);
  const nfOut = await nfSigner._awaitFinality({ tx_hash: 'c'.repeat(64), op_type: 'standard' });
  assert.equal(nfOut.ok, true);
  assert.equal(nfOut.state, 'confirmed');
  assert.ok(polls >= 2, '_awaitFinality must keep polling after status: not_found');

  let circleChecked = false;
  const setupRes = await reconcileSetupState({
    rpc: {
      async call(m) {
        if (m === 'octra_balance') return { result: { balance_raw: '5000000' } };
        if (m === 'octra_transaction') return { result: { status: 'not_found' } };
        return { result: null };
      },
      async circleInfo() {
        circleChecked = true;
        return { circle_id: circleA, privacy_class: 'public' };
      },
      async viewJson() {
        return { initialized: false };
      }
    },
    signer: nfSigner,
    state: {
      network: 'devnet',
      circle_id: circleA,
      steps: { ...defaultSetupSteps(), deploy: { status: 'submitted', tx_hash: 'd'.repeat(64), circle_id: circleA } }
    }
  });
  assert.equal(circleChecked, true, 'status: not_found must still check circleInfo before allowing redeploy');
  assert.equal(setupRes.state.steps.deploy.status, 'confirmed');

  for (const params of [
    { logN: 17, r: 8, p: 3 },
    { logN: 15, r: 4, p: 1 },
    { logN: 15, r: 8, p: 5 }
  ]) {
    const v = createVaultV2(wallet, 'compat-passphrase-123', params);
    assert.equal(openVaultV2(v, 'compat-passphrase-123').address, wallet.address);
  }

  const oldVault = createVaultV2(wallet, 'old-passphrase-1234', { kdf: 'pbkdf2' });
  const newVault = createVaultV2(wallet, 'new-passphrase-5678', { kdf: 'pbkdf2' });
  const otherWallet = generateWallet();
  const wrongOwnerVault = createVaultV2(otherWallet, 'new-passphrase-5678', { kdf: 'pbkdf2' });
  const exportClient = {
    circleId: circleA,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    handle: 'owner',
    password: 'new-passphrase-5678',
    signer: { address: wallet.address, pubB64: wallet.public_key, privB64: wallet.private_key },
    rpc: {
      async viewJson(_c, _m, [q]) {
        if (q === 'owner') return { exists: true, addr: otherWallet.address, vault: wrongOwnerVault };
        if (q === wallet.address) return { exists: true, addr: wallet.address, vault: newVault };
        return { exists: false };
      }
    }
  };
  const chosenVault = await workspaceVault(exportClient, { circle_id: circleA, vault_v2: oldVault }, 'owner', () => {});
  assert.equal(chosenVault, newVault, 'workspaceVault must skip stale cached vault and wrong-owner handle vault');
  const rec = await workspaceRecovery(
    exportClient,
    { circle_id: circleA, vault_v2: oldVault },
    'devnet',
    'owner',
    () => {},
    circleA
  );
  assert.equal(rec.vault_v2, newVault);

  let seenOwnerAddress = '';
  await verifyRecoveryRestore({
    recovery: {
      schema: 'octra-workspace-recovery',
      version: 1,
      network: 'devnet',
      circle_id: circleA,
      handle: 'member',
      owner: wallet.address,
      vault_v2: newVault
    },
    password: 'new-passphrase-5678',
    ownerAddress: otherWallet.address,
    unlockFn: async params => {
      seenOwnerAddress = params.ownerAddress || '';
      return {
        circleId: circleA,
        signer: { address: wallet.address },
        handle: 'member',
        keyEpoch: 1,
        async getStatus() {
          return { address: wallet.address, circle_id: circleA, meta: { owner: otherWallet.address, key_epoch: 1 } };
        }
      };
    }
  });
  assert.equal(seenOwnerAddress, otherWallet.address, 'verifyRecoveryRestore must forward --owner to unlock');

  const legacySock = path.join(dir, 'legacy-v071.sock');
  const legacySessionId = crypto.randomUUID();
  let legacyLocked = false;
  const legacySrv = net.createServer(sock => {
    let buf = '';
    sock.setEncoding('utf8');
    sock.on('data', chunk => {
      buf += chunk;
      for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
        const req = JSON.parse(buf.slice(0, nl));
        buf = buf.slice(nl + 1);
        if (req.op === 'ping') {
          const result = {
            ok: true,
            unlocked: true,
            session_id: legacySessionId,
            circle_id: circleA,
            rpc_url: 'https://devnet.octrascan.io/rpc',
            address: wallet.address,
            session_protocol: 2
          };
          sock.write(JSON.stringify({ id: req.id || 0, ok: true, result }) + '\n');
        } else if (req.op === 'lock') {
          legacyLocked = true;
          sock.write(JSON.stringify({ id: req.id || 0, ok: true, result: { ok: true, locked: true } }) + '\n');
        }
      }
    });
  });
  await new Promise(r => legacySrv.listen(legacySock, r));
  t.after(() => legacySrv.close());
  const prevSockEnv = process.env.OCTRA_SOCK;
  process.env.OCTRA_SOCK = legacySock;
  t.after(() => {
    if (prevSockEnv === undefined) delete process.env.OCTRA_SOCK;
    else process.env.OCTRA_SOCK = prevSockEnv;
  });
  const dashLog = t.mock.method(console, 'log', () => {});
  await renderDashboard({
    circleId: circleA,
    async getStatus() {
      return { circle_id: circleA, address: wallet.address, handle: 'owner', balance: '1.0' };
    },
    async listContexts() {
      return { contexts: [], truncated: false };
    },
    async listHandoffs() {
      return { handoffs: [], truncated: false };
    },
    async listSecrets() {
      return { secrets: [], truncated: false };
    }
  });
  dashLog.mock.restore();
  await lockSession(
    legacySock,
    p =>
      ownerSessionToken(
        {
          circleId: circleA,
          rpcUrl: 'https://devnet.octrascan.io/rpc',
          signer: { address: wallet.address, privB64: wallet.private_key }
        },
        p
      ),
    2000
  );
  assert.equal(legacyLocked, true, 'v0.7.1 legacy daemon must lock cleanly during upgrade');

  let mismatchSent = null;
  const mismatchSrv = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', c => (body += c));
    req.on('end', () => {
      const { method } = JSON.parse(body);
      res.writeHead(200, { 'content-type': 'application/json' });
      if (method === 'octra_runtimeVersion')
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { chain_id: 'octra-devnet-9871-cluster' } }));
      if (method === 'octra_balance')
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { nonce: 1, pending_nonce: 1, balance_raw: '9000000' } }));
      if (method === 'octra_submit')
        return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tx_hash: 'e'.repeat(64) } }));
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: null }));
    });
  });
  await new Promise(r => mismatchSrv.listen(0, '127.0.0.1', r));
  t.after(() => mismatchSrv.close());
  const mmSigner = new Signer(new Rpc(`http://127.0.0.1:${mismatchSrv.address().port}/rpc`, 'devnet'), wallet);
  const mmRes = await mmSigner.transferOct(circleA, '1', s => (mismatchSent = s));
  assert.equal(mmRes.state, 'unknown');
  assert.equal(mmRes.ok, false);
  assert.notEqual(mmRes.tx_hash, 'e'.repeat(64));
  assert.equal(mismatchSent?.tx_hash, mmRes.tx_hash);
  assert.equal(mismatchSent?.uncertain, true);

  const chatSlotKey = crypto.randomBytes(32);
  const chatStore = new Map();
  const chatHeadKey = chatHeadSlot('initial');
  const bigBody = 'x'.repeat(3000);
  const oldMsgs = Array.from({ length: 4 }, (_, i) => ({
    id: `m_old_${i}`,
    role: 'user',
    from: 'owner',
    to: 'claude',
    source: 'chat',
    visibility: 'shared',
    text: bigBody,
    ts: '2027-01-01T00:00:0' + i + 'Z'
  }));
  chatStore.set(chatHeadKey, { slot: chatHeadKey, rev: 1, body: JSON.stringify({ v: 1, gen: 'initial', messages: oldMsgs }) });
  const chatScope = { network: 'devnet', circleId: circleA, owner: wallet.address };
  saveChatSyncPolicy(chatScope, { mode: 'sync', max_budget_ou: 500000, spent_ou: 0, paused: false }, dir);
  const pageHash = '1'.repeat(64);
  const headHash = '2'.repeat(64);
  let sawPageWrite = false;
  const chatClient = {
    circleId: circleA,
    network: 'devnet',
    slotKey: chatSlotKey,
    signer: {
      address: wallet.address,
      async balance() {
        return { balance_raw: '9000000' };
      }
    },
    rpc: {
      async resolveFee() {
        return 10000;
      },
      async viewJson() {
        return { archived: false, read_only: false };
      },
      async call(m, [h]) {
        if (m === 'contract_receipt' && h === headHash) return { result: { success: false } };
        if (m === 'octra_transaction' && h === headHash) return { result: { status: 'failed' } };
        return { result: { success: true } };
      }
    },
    async getContext(slot) {
      return chatStore.get(slot) || null;
    },
    async putContext(doc) {
      if (doc.slot.startsWith('chat/sync/v1/page/')) {
        sawPageWrite = true;
        doc.onSubmitted?.({ tx_hash: pageHash, ou: 10000 });
        chatStore.set(doc.slot, { slot: doc.slot, rev: 1, body: doc.body });
        return { ok: true, tx_hash: pageHash, ou: 10000 };
      }
      doc.onSubmitted?.({ tx_hash: headHash, ou: 10000 });
      return { ok: false, state: 'unknown', tx_hash: headHash, ou: 10000 };
    }
  };
  const chatEng = createChatSyncEngine({ client: chatClient, network: 'devnet', stateDir: dir, auto: false });
  t.after(() => chatEng.stop());
  await chatEng.pull();
  const cap = chatEng.captureMessage({ id: 'm_new_1', role: 'user', from: 'owner', to: 'claude', text: bigBody });
  assert.equal(cap.queued, true, cap.reason);
  await chatEng.flush();
  assert.equal(sawPageWrite, true, 'chat sync must seal older messages into a page write');
  await chatEng.pull();
  const afterPolicy = loadChatSyncPolicy(chatScope, dir);
  assert.equal(afterPolicy.spent_ou, 10000, 'confirmed sealed page OU must be retained when head submit fails');
});

test('a11 Claude regressions: non-owner member primary wallet send/sign/balance (H1), frozen rollover read_only preservation (M3), and @agent prompt wording (M4)', async () => {
  const memberWallet = generateWallet();
  const recipient = generateWallet().address;
  const circleId = generateWallet().address;
  const bundle = generateEpochBundle();
  const memberClient = new AgentCloudClient({
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    network: 'devnet',
    circleId,
    signer: memberWallet,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey,
    handle: 'member',
    ownerAddress: recipient
  });
  memberClient.rpc = {
    network: 'devnet',
    async viewJson(_c, method) {
      if (method === 'get_secret') throw new RpcError('circle_view get_secret: wasm export returned 190');
      throw new RpcError('unexpected view: ' + method);
    },
    async call(method) {
      if (method === 'octra_balance') return { result: { balance: '5.0', balance_raw: '5000000', nonce: 1 } };
      return { result: {} };
    },
    async resolveFee() {
      return 1000;
    }
  };
  const signed = await memberClient.signWalletMessage('octra', 'hello member');
  assert.equal(signed.wallet, 'octra');
  assert.equal(signed.address, memberWallet.address);
  assert.ok(signed.signature);

  const prepared = await memberClient.prepareWalletTx({ name: 'octra', to: recipient, amount: '1' });
  assert.equal(prepared.is_primary, true);
  assert.equal(prepared.address, memberWallet.address);

  const bal = await memberClient.getWalletBalance('octra');
  assert.equal(bal.is_primary, true);
  assert.equal(bal.address, memberWallet.address);

  await assert.rejects(() => memberClient.signWalletMessage('non-primary-vault', 'hello'), /wasm export returned 190/);

  const childId = generateWallet().address;
  let reopenCalled = false;
  const rolloverClient = Object.assign(Object.create(AgentCloudClient.prototype), {
    circleId,
    network: 'devnet',
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey,
    password: 'strong-password-1234',
    signer: { address: memberWallet.address, pubB64: memberWallet.public_key, privB64: memberWallet.private_key },
    shardChain: [circleId],
    async _requirePublicSource() {},
    async _readMeta() {
      return { owner: memberWallet.address, archived: false, read_only: true, key_epoch: 1, next_circle: '', write_seq: 1 };
    },
    async _completeRoster() {},
    async _requireReadableRecords() {},
    async _checkPassword() {},
    async syncKeys() {},
    async _writeReadOnly() {
      throw new Error('should not freeze an already read_only circle');
    },
    async _copyToChild() {
      return {
        seq: 1,
        moved: { contexts: 0, handoffs: 0, secrets: 0 },
        child: { circleId: childId, keysByEpoch: new Map([[1, bundle.encKey]]) }
      };
    },
    async _sealParent() {},
    async _reopen() {
      reopenCalled = true;
    }
  });
  const rolled = await rolloverClient.rollover(fs.readFileSync(WASM_PATH), 'strong-password-1234');
  assert.equal(rolled.ok, true);
  assert.equal(rolled.next_circle, childId);
  assert.equal(reopenCalled, false, 'rolling over a frozen read_only Circle must keep child read_only');

  const app = demoWorkspace();
  app.agents = [{ id: 'claude', name: 'Claude', authenticated: true, access: 'circle-only' }];
  app.customAgents = [];
  let reachedAgent = '';
  const actions = createActions(app, {
    open() {},
    notify() {},
    info(title) {
      reachedAgent = title;
    }
  });
  await actions.submit('@claude fix the password reset form validation');
  assert.match(reachedAgent, /claude/i);
  await assert.rejects(() => actions.submit('my password is foo'), /use \/secret for private values/);
});

test('v0.8.1 regression: TUI browseKey moves cursor with up/down/j/k/home/end across tabs with creation actions and activates + add wallet', () => {
  const app = demoWorkspace();
  let createdTab = '';
  let loadedDetails = 0;
  const noop = () => {};
  const kb = keyboard(
    app,
    {
      loadDetail: () => loadedDetails++,
      activate: noop,
      newItem: tab => (createdTab = tab),
      refresh: noop,
      submit: noop,
      cycleAgent: noop,
      setDefault: noop
    },
    { open: tab => (app.tab = tab), draw: noop, notify: noop, task: fn => fn(), dialog: noop, quit: noop, height: () => 30 }
  );

  app.tab = 'wallets';
  app.wallets = [{ name: 'octra', chain: 'octra', is_primary: true }];
  app.cursor.wallets = 0;
  kb.browseKey({ name: 'down', text: '' });
  assert.equal(app.cursor.wallets, 1, 'down arrow must move from primary wallet to + add wallet');
  kb.browseKey({ name: 'enter', text: '' });
  assert.equal(createdTab, 'wallets', 'enter on + add wallet must trigger newItem');
  kb.browseKey({ name: 'up', text: '' });
  assert.equal(app.cursor.wallets, 0, 'up arrow must return to primary wallet');
  kb.browseKey({ name: 'text', text: 'j' });
  assert.equal(app.cursor.wallets, 1, 'j must move down');
  kb.browseKey({ name: 'text', text: 'k' });
  assert.equal(app.cursor.wallets, 0, 'k must move up');
  kb.browseKey({ name: 'end', text: '' });
  assert.equal(app.cursor.wallets, 1, 'end must jump to + add wallet');
  kb.browseKey({ name: 'home', text: '' });
  assert.equal(app.cursor.wallets, 0, 'home must jump to row 0');
  assert.ok(loadedDetails >= 6);

  for (const tab of ['agents', 'handoffs', 'memory', 'secrets']) {
    app.tab = tab;
    app.cursor[tab] = 0;
    kb.browseKey({ name: 'down', text: '' });
    assert.ok(Number.isInteger(app.cursor[tab]), `${tab} cursor must stay an integer, not NaN`);
  }
});

test('v0.8.1 Kirill regression: recovery export fails closed when workspaceVault is empty instead of writing a vault-less file', async t => {
  const dir = withTempHome(t);
  const wallet = generateWallet();
  const otherWallet = generateWallet();
  const circleId = generateWallet().address;
  const otherVault = createVaultV2(otherWallet, 'other-passphrase-1234', { kdf: 'pbkdf2' });
  const rpcFailClient = {
    circleId,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    network: 'devnet',
    handle: 'owner',
    signer: { address: wallet.address, pubB64: wallet.public_key, privB64: wallet.private_key },
    rpc: {
      async viewJson() {
        throw new RpcError('rpc offline');
      }
    }
  };
  const emptyVault = await workspaceVault(
    rpcFailClient,
    { circle_id: circleId, owner: otherWallet.address, vault_v2: otherVault },
    'owner',
    () => {}
  );
  assert.equal(emptyVault, '', 'passwordless lookup must skip cached vault from a different owner');
  await assert.rejects(
    () => workspaceRecovery(rpcFailClient, { circle_id: circleId }, 'devnet', 'owner', () => {}, circleId),
    err => err instanceof AuthError && /no recovery file was written/i.test(err.message)
  );

  const outFile = path.join(dir, 'should-not-exist.octra.json');
  const app = demoWorkspace();
  app.demo = false;
  app.network = 'devnet';
  app.status = { circle_id: circleId, address: wallet.address, privacy_class: 'public' };
  let showedSaved = false;
  const actions = createActions(app, {
    client: rpcFailClient,
    open() {},
    notify() {},
    feed() {},
    async pick() {
      return 'export';
    },
    async ask() {
      return outFile;
    },
    info(title) {
      if (/saved/i.test(title)) showedSaved = true;
    }
  });
  await assert.rejects(() => actions.submit('/recovery'), AuthError);
  assert.equal(showedSaved, false, 'TUI /recovery export must not show success when vault is empty');
  assert.equal(fs.existsSync(outFile), false, 'TUI /recovery export must not write file when vault is empty');

  const withPassword = { ...rpcFailClient, password: 'fresh-password-1234' };
  const synthesized = await workspaceRecovery(withPassword, { circle_id: circleId }, 'devnet', 'owner', () => {}, circleId);
  assert.equal(openVaultV2(synthesized.vault_v2, 'fresh-password-1234').address, wallet.address);

  const memberVault = createVaultV2(wallet, 'member-passphrase-1234', { kdf: 'pbkdf2' });
  const memberCached = await workspaceVault(
    { ...rpcFailClient, password: 'member-passphrase-1234' },
    { circle_id: circleId, owner: otherWallet.address, vault_v2: memberVault },
    'member',
    () => {}
  );
  assert.equal(
    memberCached,
    memberVault,
    'member with password must still read their own cached local vault when cfg.owner is circle owner'
  );
});
