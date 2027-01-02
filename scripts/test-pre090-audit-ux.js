import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createActions } from '../lib/actions.js';
import { formatAgentMessage } from '../lib/chat-format.js';
import { generateWallet } from '../lib/crypto.js';
import { redactProposal } from '../lib/daemon-local.js';
import { dispatchProposal } from '../lib/daemon-ops.js';
import { RpcError } from '../lib/errors.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { rewritePlaybookBody } from '../lib/local-graduate-copy.js';
import { abortGraduation, graduateLocalWorkspace, loadGraduationJournal } from '../lib/local-graduate.js';
import { clearOctPriceCache, fetchOctPrice } from '../lib/octra-price.js';
import {
  computeStealthTag,
  ed25519PubToX25519,
  encryptStealthAmount,
  generateEphemeralX25519,
  stealthSharedSecret
} from '../lib/octra-privacy.js';
import { executeClaim, readStealthFirstOutput } from '../lib/octra-privacy-stealth.js';
import { buildAgentsPlaybook } from '../lib/playbook.js';
import { isAuthDenialError, Rpc } from '../lib/rpc-core.js';
import { Signer } from '../lib/rpc-signer.js';
import { txSigningPayload } from '../lib/rpc-tx.js';
import { loadSettings, resetDisplaySettings, setAgentModelSetting, setSetting } from '../lib/settings.js';
import { field, plain, theme } from '../lib/terminal.js';
import { keyboard } from '../lib/tui-loop.js';
import { detailLines, frame } from '../lib/views.js';
import { CIRCLE_BACKUP_BRIEFING, createLocalWorkspace, openCircleBackupBriefing } from '../lib/wizard-local.js';
import { joinWorkspace } from '../lib/wizard-setup.js';
import {
  balance,
  chainName,
  commands,
  createWorkspace,
  demoWorkspace,
  formatCompactBalance,
  getWalletCache,
  setWalletCache,
  walletCacheKey
} from '../lib/workspace.js';
import { mockPinnedHttp } from './mock-http.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function tmpDir(t, prefix = 'octra-pre090-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withTempHome(t, prefix = 'octra-pre090-home-') {
  const dir = tmpDir(t, prefix);
  const prev = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prev;
  });
  return dir;
}

function readLengthPrefixedFrames(buf) {
  const out = [];
  let off = 0;
  while (off < buf.length) {
    const len = buf.readUInt32BE(off);
    off += 4;
    out.push(buf.subarray(off, off + len).toString('utf8'));
    off += len;
  }
  return out;
}

test('Part A #1: opening-mode txSigningPayload uses exact mainnet domains for stealth, claim, circle, program, network, and scope', () => {
  const w = generateWallet();
  const baseTx = { from: w.address, to: w.address, amount: '0', nonce: 1, ou: '1000', timestamp: 1700000000 };
  const rtMain = { chain_id: 'octra-mainnet', tx_signing: { mode: 'opening', domain: 'octra-mainnet' } };
  const rtScope = { chain_id: 'octra-mainnet', tx_signing: { mode: 'opening', domain: 'octra-custom-scope' } };

  const cases = [
    ['stealth', 'octra:transaction:stealth'],
    ['claim', 'octra:transaction:claim'],
    ['deploy_circle', 'octra:transaction:circle'],
    ['circle_call', 'octra:transaction:circle'],
    ['circle_create', 'octra:transaction:circle'],
    ['deploy', 'octra:transaction:program'],
    ['program_deploy', 'octra:transaction:program'],
    ['program_upgrade', 'octra:transaction:program'],
    ['call', 'octra:transaction:program'],
    ['program_exec', 'octra:transaction:program'],
    ['multi_exec', 'octra:transaction:program'],
    ['upgrade', 'octra:transaction:program'],
    ['program_owner', 'octra:transaction:program'],
    ['encrypt', 'octra:transaction:network'],
    ['decrypt', 'octra:transaction:network'],
    ['key_switch', 'octra:transaction:network'],
    ['standard', 'octra:transaction:network']
  ];

  for (const [opType, expectedPrefix] of cases) {
    const frames = readLengthPrefixedFrames(txSigningPayload({ ...baseTx, op_type: opType }, rtMain));
    const expectedLen = expectedPrefix === 'octra:transaction:network' ? 3 : 4;
    assert.equal(frames.length, expectedLen, `expected ${expectedLen} frames for ${opType}`);
    assert.equal(frames[0], expectedPrefix, `wrong domain prefix for ${opType}`);
    assert.equal(frames[1], 'octra-mainnet');
    if (expectedLen === 4) assert.equal(frames[2], 'octra-mainnet');
  }

  const scopedFrames = readLengthPrefixedFrames(txSigningPayload({ ...baseTx, op_type: 'standard' }, rtScope));
  assert.equal(scopedFrames[0], 'octra:transaction:scope');
  assert.equal(scopedFrames[1], 'octra-mainnet');
  assert.equal(scopedFrames[2], 'octra-custom-scope');
});

test('Part A #2 (Mythos M-1): octra_pvacStatus receives [address], unmatched claim returns empty claimable without blinding_hex, and wallet_proposals redacts non-owner privacy details', async () => {
  const wallet = generateWallet();
  const recipientXPub = ed25519PubToX25519(Buffer.from(wallet.public_key, 'base64'));
  const makeOutput = (id, rawAmount, blindHex) => {
    const eph = generateEphemeralX25519();
    const shared = stealthSharedSecret(eph.xSk32, recipientXPub);
    const enc = encryptStealthAmount(shared, rawAmount, Buffer.from(blindHex, 'hex'));
    return {
      id,
      epoch: 100,
      sender: 'octRealSender',
      eph_pub: eph.xPub32.toString('base64'),
      stealth_tag: computeStealthTag(shared),
      enc_amount: enc,
      claimed: 0
    };
  };
  const out460 = makeOutput(460, '5000000', 'aa'.repeat(32));
  const out470 = makeOutput(470, '12500000', 'cc'.repeat(32));
  const seenParams = [];
  const rpc = {
    async call(method, params) {
      if (method === 'octra_pvacStatus') {
        seenParams.push(params);
        return { result: { payment_rules: { first_output: '463' } } };
      }
      if (method === 'octra_stealthOutputsPage') {
        return { result: { outputs: [out460, out470], has_more: false } };
      }
      throw new RpcError('unexpected method: ' + method);
    }
  };
  const firstOut = await readStealthFirstOutput(rpc, wallet.address);
  assert.equal(firstOut, 463);
  assert.deepEqual(seenParams, [[wallet.address]], 'octra_pvacStatus must receive [address]');

  const claimCtx = { checkAborted() {}, requireEngine: e => e || {} };
  const unmatched = await executeClaim(claimCtx, {
    rpc,
    signer: { address: wallet.address, privB64: wallet.private_key },
    pvacEngine: {},
    outputId: 999999
  });
  assert.equal(unmatched.ok, true);
  assert.deepEqual(unmatched.claimable, [], 'unmatched outputId must not return unrelated incoming stealth outputs');
  assert.equal(JSON.stringify(unmatched).includes('cc'.repeat(32)), false, 'blinding_hex must never appear');
  assert.equal(JSON.stringify(unmatched).includes('octRealSender'), false, 'unrelated sender must not appear');
  assert.equal(seenParams.length, 2);
  assert.deepEqual(seenParams[1], [wallet.address]);

  const skippedLow = await executeClaim(claimCtx, {
    rpc,
    signer: { address: wallet.address, privB64: wallet.private_key },
    pvacEngine: {},
    outputId: 460
  });
  assert.deepEqual(skippedLow.claimable, [], 'output below mainnet payment_rules.first_output must be filtered out');

  const rawClaimProp = {
    id: 1,
    kind: 'privacy',
    status: 'executed',
    wallet: 'octra',
    prepared: { op: 'claim', encrypted_balance: '88.5 OCT', pvac_key_status: 'registered' },
    result: {
      ok: true,
      op: 'claim',
      wallet: 'octra',
      tx_hash: 'tx123',
      scanned: 5,
      claimed: [{ id: 470, amount: '12.5', sender: 'octRealSender', blinding_hex: 'dd'.repeat(32) }],
      claimable: [{ id: 471, amount: '9.9', sender: 'octAnotherSender', blinding_hex: 'ee'.repeat(32) }]
    },
    error: ''
  };
  const agentClaim = redactProposal(rawClaimProp, false);
  assert.equal(agentClaim.prepared.encrypted_balance, 'owner_only');
  assert.equal(agentClaim.result.claimed_count, 1);
  assert.equal(agentClaim.result.claimed, undefined);
  assert.equal(agentClaim.result.claimable, undefined);
  assert.equal(JSON.stringify(agentClaim).includes('12.5'), false);
  assert.equal(JSON.stringify(agentClaim).includes('octRealSender'), false);
  assert.equal(JSON.stringify(agentClaim).includes('dd'.repeat(32)), false);

  const rawDecryptErr = {
    id: 2,
    kind: 'privacy',
    status: 'failed',
    wallet: 'octra',
    prepared: { op: 'decrypt', amount: '100', encrypted_balance: '42.5 OCT' },
    error: 'insufficient encrypted balance: need 100 OCT, have 42.5 OCT'
  };
  const agentErr = redactProposal(rawDecryptErr, false);
  assert.equal(agentErr.error, 'privacy operation failed (see owner session for details)');
  assert.equal(JSON.stringify(agentErr).includes('42.5'), false);
  assert.equal(redactProposal(rawDecryptErr, true).error, rawDecryptErr.error, 'owner view keeps full error details');

  const state = {
    proposals: new Map([
      [1, rawClaimProp],
      [2, rawDecryptErr]
    ])
  };
  const fakeClient = { workspaceMode: 'local', workspaceId: 'local:' + 'a'.repeat(32), signer: { address: wallet.address } };
  const agentList = await dispatchProposal(fakeClient, state, 'wallet_proposals', { status: 'all' }, false);
  const serializedAgent = JSON.stringify(agentList);
  assert.equal(serializedAgent.includes('42.5'), false, 'daemon wallet_proposals must not leak balance errors to agents');
  assert.equal(serializedAgent.includes('octRealSender'), false, 'daemon wallet_proposals must not leak stealth senders');
  assert.equal(serializedAgent.includes('dd'.repeat(32)), false, 'daemon wallet_proposals must not leak blinding_hex');
  const agentClaimProp = agentList.proposals.find(p => p.id === 1);
  assert.equal(agentClaimProp.result.claimed_count, 1);

  const ownerList = await dispatchProposal(fakeClient, state, 'wallet_proposals', { status: 'all' }, true);
  assert.match(ownerList.proposals.find(p => p.id === 2).error, /42\.5 OCT/);
});

test('Part A #3 (Mythos M-3): code 112 / -32004 trigger signed viewAuthRaw fallback while -32005 / -32012 retry unsigned', async t => {
  assert.equal(isAuthDenialError({ code: 112, message: 'not found' }), true);
  assert.equal(isAuthDenialError({ code: -32004, message: 'access denied' }), true);
  assert.equal(isAuthDenialError({ code: -32005, message: 'Program view busy' }), false);
  assert.equal(isAuthDenialError({ code: -32012, message: 'Busy' }), false);

  const wallet = generateWallet();
  const circleId = generateWallet().address;
  const calls = [];
  let busyAttempts = 0;
  mockPinnedHttp(t, async (_url, { body }) => {
    const req = JSON.parse(body || '{}');
    calls.push(req.method);
    if (req.method === 'octra_runtimeVersion') {
      return { json: async () => ({ result: { chain_id: 'octra-devnet', tx_signing: { mode: 'opening' } } }) };
    }
    if (req.method === 'circle_view') {
      const m = req.params[1];
      if (m === 'scoped_meta')
        return { json: async () => ({ error: { code: 112, message: 'not found', data: 'circle not found' } }) };
      if (m === 'busy_meta') {
        busyAttempts++;
        if (busyAttempts < 2) return { json: async () => ({ error: { code: -32005, message: 'Program view busy' } }) };
        return { json: async () => ({ result: { result: JSON.stringify({ ok: true, attempts: busyAttempts }) } }) };
      }
    }
    if (req.method === 'octra_circleViewAuth') {
      return { json: async () => ({ result: { result: JSON.stringify({ scoped: true }) } }) };
    }
    return { json: async () => ({ result: {} }) };
  });

  const rpc = new Rpc('https://devnet.octrascan.io/rpc', 'devnet');
  rpc._retryDelayMs = 1;
  const signer = new Signer(rpc, wallet);

  const scopedRes = await rpc.viewJson(circleId, 'scoped_meta', [], signer);
  assert.deepEqual(scopedRes, { scoped: true });
  assert.ok(calls.includes('octra_circleViewAuth'), 'code 112 must fall back to signed octra_circleViewAuth');

  calls.length = 0;
  const publicCircleId = generateWallet().address;
  const busyRes = await rpc.viewJson(publicCircleId, 'busy_meta', [], signer);
  assert.deepEqual(busyRes, { ok: true, attempts: 2 });
  assert.equal(calls.includes('octra_circleViewAuth'), false, '-32005 busy must retry unsigned without signed fallback');
});

test('Part A #4 (Mythos M-2): definite deploy_circle refusal rolls back graduation journal for abort/RPC change while unknown stays fail-closed', async t => {
  const dir = withTempHome(t, 'octra-m2-grad-');
  const pw = 'mythos-m2-rollback-passphrase-123';
  const { client, workspace_id: wid } = await LocalWorkspaceClient.create({
    workspaceName: 'M2 Test',
    handle: 'owner',
    password: pw,
    network: 'devnet',
    stateDir: dir
  });

  const rpcStub = {
    network: 'devnet',
    async call(method) {
      if (method === 'octra_balance') return { result: { balance_raw: '50000000' } };
      if (method === 'octra_feeQuote') return { result: { min_fee_raw: '1000' } };
      return { result: {} };
    },
    async resolveFee() {
      return 1000n;
    }
  };

  await assert.rejects(
    () =>
      graduateLocalWorkspace({
        localClient: client,
        password: pw,
        network: 'devnet',
        rpcUrl: 'https://devnet.octrascan.io/rpc',
        rpc: rpcStub,
        stateDir: dir,
        wasmBytes: Buffer.from('0061736d01000000', 'hex'),
        deployFn: async ({ onBeforeBroadcast }) => {
          onBeforeBroadcast({
            step: 'deploy',
            tx_hash: 'failed_tx_1',
            nonce: 1,
            op_type: 'deploy_circle',
            to: client.signer.address,
            circle_id: generateWallet().address
          });
          throw Object.assign(new RpcError('deploy rejected by node'), { state: 'failed', tx_hash: 'failed_tx_1' });
        }
      }),
    /deploy rejected by node/
  );

  const afterFail = loadGraduationJournal(wid, dir);
  assert.ok(afterFail, 'journal exists on disk after definite refusal');
  assert.equal(afterFail.broadcast_count, 0, 'definite refusal must roll back broadcast_count to 0');
  assert.equal(afterFail.circle_id, '', 'definite refusal must clear circle_id');
  assert.equal(afterFail.steps.deploy.status, 'pending', 'definite refusal must reset deploy step to pending');

  const aborted = await abortGraduation({ workspaceId: wid, stateDir: dir });
  assert.equal(aborted.aborted, true, 'abortGraduation must succeed after definite deploy_circle refusal');

  await assert.rejects(
    () =>
      graduateLocalWorkspace({
        localClient: client,
        password: pw,
        network: 'devnet',
        rpcUrl: 'https://devnet.octrascan.io/rpc',
        rpc: rpcStub,
        stateDir: dir,
        wasmBytes: Buffer.from('0061736d01000000', 'hex'),
        deployFn: async ({ onBeforeBroadcast }) => {
          onBeforeBroadcast({
            step: 'deploy',
            tx_hash: 'unknown_tx_2',
            nonce: 1,
            op_type: 'deploy_circle',
            to: client.signer.address,
            circle_id: generateWallet().address
          });
          throw Object.assign(new RpcError('socket reset'), { state: 'unknown', tx_hash: 'unknown_tx_2' });
        }
      }),
    /socket reset/
  );

  await assert.rejects(
    () => abortGraduation({ workspaceId: wid, stateDir: dir }),
    /cannot abort graduation after transactions have been broadcast/,
    'uncertain unknown deploy failure must stay strictly fail-closed'
  );
});

test('Part A #5: oracle skips 55s cooldown on -32005/timeout, chat-format handles 100k-space heading linearly and preserves code indent, playbook/README sync', async () => {
  clearOctPriceCache();
  let priceCalls = 0;
  const flakyRpc = {
    async call() {
      priceCalls++;
      if (priceCalls === 1) return { error: { code: -32005, message: 'Program view busy' } };
      if (priceCalls === 2) throw Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
      return { result: { result: '1523400' } };
    }
  };
  assert.equal(await fetchOctPrice({ network: 'mainnet', rpc: flakyRpc }), null);
  assert.equal(await fetchOctPrice({ network: 'mainnet', rpc: flakyRpc }), null);
  const okQuote = await fetchOctPrice({ network: 'mainnet', rpc: flakyRpc });
  assert.ok(okQuote && Math.abs(okQuote.priceUsd - 0.015234) < 1e-9, 'oracle must retry immediately after -32005 and AbortError');
  assert.equal(priceCalls, 3);

  const tm = theme({ NO_COLOR: '1' }, true, true);
  const hugeHeading = '### ' + ' '.repeat(100000) + '#end';
  const t0 = Date.now();
  const renderedHeading = formatAgentMessage(hugeHeading, tm, 80);
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 50, `100k-space heading must parse in linear time (<50ms), took ${elapsed}ms`);
  assert.ok(renderedHeading.length >= 1);

  const codeBlock = '```js\n  const  a   =  1;\n    return   a;\n```';
  const renderedCode = formatAgentMessage(codeBlock, tm, 60).map(plain);
  assert.ok(
    renderedCode.includes('    const  a   =  1;'),
    `fenced code must preserve exact spaces: ${JSON.stringify(renderedCode)}`
  );
  assert.ok(renderedCode.includes('      return   a;'), `fenced code must preserve indentation: ${JSON.stringify(renderedCode)}`);

  const localWid = 'local:' + 'b'.repeat(32);
  const targetCircle = generateWallet().address;
  const localPlaybook = buildAgentsPlaybook({
    cloudName: 'My Local',
    networkId: 'mainnet',
    handle: 'owner',
    owner: generateWallet().address,
    workspaceMode: 'local',
    workspaceId: localWid
  });
  assert.match(localPlaybook, /circle privacy: local \(encrypted on this device\)/);
  assert.match(localPlaybook, /local workspaces allow connected CLI agents directly on this device/i);
  const rewritten = rewritePlaybookBody('agents.md', localPlaybook, localWid, targetCircle, 'public');
  assert.match(rewritten, /circle privacy: public \(encrypted contents\)/);
  assert.equal(rewritten.includes('circle privacy: local'), false);
  const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');
  assert.match(readme, /local workspaces/i);
});

test('Part B #6 (Codex #01 & #27): single labeled OCT header, ctrl+y primary-only copy, secondary Receive copy, persistent wallet network labels, dust formatting', async () => {
  const octWallet = generateWallet();
  const circleId = generateWallet().address;
  const ethAddr = '0x111122223333444455556666777788889999aaaa';
  const solAddr = 'So11111111111111111111111111111111111111112';
  const app = createWorkspace({
    workspaceMode: 'circle',
    workspaceId: circleId,
    circleId,
    network: 'mainnet',
    workspace: 'mainws',
    primary: { name: 'octra', chain: 'octra', address: octWallet.address, is_primary: true, has_signer: true }
  });
  app.loading = false;
  app.status = {
    address: octWallet.address,
    circle_id: circleId,
    balance: '12.5',
    encrypted_status: 'zero',
    privacy_class: 'public',
    meta: { key_epoch: 1 }
  };
  const extraWallets = [
    { name: 'eth1', chain: 'evm', address: ethAddr, has_signer: true },
    { name: 'sep1', chain: 'sepolia', address: ethAddr, has_signer: true },
    { name: 'base1', chain: 'base', address: ethAddr, has_signer: true },
    { name: 'arb1', chain: 'arbitrum', address: ethAddr, has_signer: true },
    { name: 'sol1', chain: 'solana', address: solAddr, has_signer: true },
    { name: 'sold1', chain: 'solana-devnet', address: solAddr, has_signer: true },
    { name: 'btc1', chain: 'btc', address: 'bc1qxy2kgdygjrsqtzq2n0yrf2493p83kkfjhx0wlh', has_signer: false }
  ];
  app.wallets.push(...extraWallets);
  setWalletCache(app, app.balances, extraWallets[0], { balance: '0.000000000000000001', unit: 'ETH' });
  setWalletCache(app, app.balances, extraWallets[4], { balance: '0', balance_raw: '1', unit: 'SOL' });

  assert.equal(formatCompactBalance('0.000000000000000001', 'ETH'), '<0.000001 ETH');
  assert.equal(formatCompactBalance('0', 'SOL', '1'), '<0.000001 SOL');
  assert.equal(formatCompactBalance('0', 'OCT', '0'), '0 OCT');
  assert.equal(balance(app, extraWallets[0]), '<0.000001 ETH');
  assert.equal(balance(app, extraWallets[4]), '<0.000001 SOL');

  assert.equal(chainName('evm'), 'ethereum mainnet');
  assert.equal(chainName('sepolia'), 'ethereum sepolia');
  assert.equal(chainName('octra'), 'octra mainnet');
  assert.equal(chainName('octra-devnet'), 'octra devnet');
  assert.equal(chainName('base'), 'base');
  assert.equal(chainName('arbitrum'), 'arbitrum one');
  assert.equal(chainName('solana'), 'solana mainnet');
  assert.equal(chainName('solana-devnet'), 'solana devnet');
  assert.equal(chainName('btc'), 'bitcoin');

  const tm = theme({ NO_COLOR: '1' }, true, true);
  const wideHome = frame(app, tm, 180, 36).map(plain);
  const headerLine = wideHome[1] || '';
  assert.ok(headerLine.includes('OCT wallet  ' + octWallet.address), `header must show labeled OCT wallet: ${headerLine}`);
  assert.equal(headerLine.includes(circleId.slice(0, 9)), false, 'header must never show two oct... IDs side-by-side');
  assert.ok(wideHome.join('\n').includes('ctrl+y copy OCT addr'));
  assert.ok(wideHome.join('\n').includes('ethereum mainnet'), 'Home wallets panel must keep network name after balance loads');
  assert.ok(wideHome.join('\n').includes('<0.000001 ETH'), 'Home wallets panel must show dust as <0.000001 ETH');

  app.tab = 'wallets';
  const walletsTab = frame(app, tm, 160, 36).map(plain).join('\n');
  for (const label of [
    'octra mainnet',
    'ethereum mainnet',
    'ethereum sepolia',
    'base',
    'arbitrum one',
    'solana mainnet',
    'solana devnet',
    'bitcoin'
  ]) {
    assert.ok(walletsTab.includes(label), `Tab 2 Wallets must keep "${label}" visible after balance loads`);
  }

  let copied = '';
  const toasts = [];
  const actions = createActions(app, {
    client: { workspaceMode: 'circle', circleId },
    open() {},
    draw() {},
    busy() {},
    notify: (txt, err) => toasts.push({ txt, err: Boolean(err) }),
    info: async () => null,
    pick: async () => 'copy',
    copyField: val => ((copied = val), { ok: true })
  });
  await actions.submit('/receive eth1');
  assert.equal(copied, ethAddr, 'secondary Receive screen must copy the secondary wallet address');
  assert.match(toasts.at(-1)?.txt || '', /copied ethereum mainnet address \.\.\.99aaaa/i);

  const demoApp = demoWorkspace();
  demoApp.tab = 'wallets';
  const demoDetail = detailLines(demoApp, tm, demoApp.wallets[0], 80).map(plain).join('\n');
  assert.match(demoDetail, /38\.24 OCT \(sample\)/);
  assert.match(demoDetail, /\(sample\)/);
  demoApp.tab = 'home';
  const demoHome = frame(demoApp, tm, 160, 34).map(plain).join('\n');
  assert.match(demoHome, /sample preview/);
});

test('Part B #7 (Codex #03 & #04): monotonic balance ordering discards delayed 0 and identity-keyed cache invalidates on chain/address/rpc change', async () => {
  const octWallet = generateWallet();
  const ethWallet = { name: 'eth', chain: 'evm', address: '0x1111111111111111111111111111111111111111', has_signer: true };
  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: 'local:' + 'c'.repeat(32),
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octWallet.address, is_primary: true, has_signer: true }
  });
  app.wallets.push(ethWallet);

  let releaseSlowBg;
  let callNum = 0;
  const client = {
    workspaceMode: 'local',
    workspaceId: app.workspaceId,
    network: 'mainnet',
    rpcUrl: 'https://octra.network/rpc',
    signer: { address: octWallet.address },
    primaryOctraWalletMeta: () => app.wallets[0],
    getStatus: async () => ({
      workspace_mode: 'local',
      workspace_id: app.workspaceId,
      network: 'mainnet',
      address: octWallet.address,
      balance: null,
      encrypted_status: 'local_offline'
    }),
    listContexts: async () => ({ contexts: [] }),
    listHandoffs: async () => ({ handoffs: [] }),
    listSecrets: async () => ({ secrets: [{ ...ethWallet, kind: 'wallet' }] }),
    getWalletBalance: async name => {
      if (name !== 'octra') return { balance: '1.25', unit: 'ETH' };
      callNum++;
      if (callNum === 1) {
        await new Promise(r => (releaseSlowBg = r));
        return { balance: '0', unit: 'OCT' };
      }
      return { balance: '9.466264', unit: 'OCT' };
    }
  };
  const actions = createActions(app, { client, open() {}, draw() {}, notify() {}, busy() {}, info: async () => null });

  await actions.refresh(false, false);
  const bgPromise = actions.waitBackground();
  await actions.submit('/balances');
  assert.equal(getWalletCache(app, app.balances, app.wallets[0])?.balance, '9.466264');
  assert.equal(app.status.balance, '9.466264');

  releaseSlowBg();
  await bgPromise;
  assert.equal(
    getWalletCache(app, app.balances, app.wallets[0])?.balance,
    '9.466264',
    'delayed 0 must never overwrite fresher 9.466264'
  );
  assert.equal(app.status.balance, '9.466264');

  setWalletCache(app, app.tokens, ethWallet, { tokens: [{ symbol: 'USDC', amount: '10' }] });
  setWalletCache(app, app.txHistory, ethWallet, { transactions: [{ hash: '0xabc' }] });
  const keyBefore = walletCacheKey(app, ethWallet);
  const changedChain = { ...ethWallet, chain: 'base' };
  const changedAddr = { ...ethWallet, address: '0x2222222222222222222222222222222222222222' };
  const changedRpc = { ...ethWallet, rpc_url: 'https://rpc.example.com' };
  assert.notEqual(walletCacheKey(app, changedChain), keyBefore);
  assert.notEqual(walletCacheKey(app, changedAddr), keyBefore);
  assert.notEqual(walletCacheKey(app, changedRpc), keyBefore);
  assert.equal(getWalletCache(app, app.balances, changedChain), undefined);
  assert.equal(getWalletCache(app, app.tokens, changedAddr), undefined);
  assert.equal(getWalletCache(app, app.txHistory, changedRpc), undefined);
});

test('Part B #8 (Codex #07, #08, #12, #13, #15): Esc step 3 skips file write, restore overwrite defaults safe, local rotate skips revoke, partial slash blocks destructive commands, failed sim disables sign', async t => {
  const dir = withTempHome(t, 'octra-b8-');
  const pw = 'safe-defaults-passphrase-123';
  const recOut = path.join(dir, 'should-not-be-written.octra.json');

  const askCalls = [];
  const localClient = await createLocalWorkspace({
    interactive: true,
    headless: false,
    presetNetwork: 'devnet',
    recoveryOut: recOut,
    ask: async title => {
      askCalls.push(title);
      if (title.includes('step 1 of 3) name')) return 'Esc Test';
      if (title.includes('step 1 of 3) your handle')) return 'owner';
      if (title.includes('step 3 of 3')) return null;
      return '';
    },
    secret: async () => pw,
    menu: async () => 'custom',
    run: async (_msg, fn) => fn()
  });
  assert.equal(localClient._localRecoveryPath, '', 'Esc on step 3 must not record a recovery path');
  assert.equal(fs.existsSync(recOut), false, 'Esc on step 3 must not write .octra.json');

  const olderRec = await localClient.exportLocalRecovery();
  await localClient.putContext({ slot: 'notes/new', title: 'newer', body: 'newer local data' });
  const olderRecPath = path.join(dir, 'older.octra.json');
  fs.writeFileSync(olderRecPath, JSON.stringify(olderRec, null, 2) + '\n', { mode: 0o600 });

  let overwriteMenu = null;
  let joinStep = 0;
  await assert.rejects(
    () =>
      joinWorkspace({
        menu: async (title, choices, fields, warn) => {
          if (title === 'restore or join a circle') {
            joinStep++;
            return joinStep === 1 ? 'file' : 'back';
          }
          if (title === 'overwrite existing local workspace?') {
            overwriteMenu = { title, choices, fields, warn };
            return choices[0].value;
          }
          return 'back';
        },
        ask: async (_title, spec) => {
          if (joinStep === 1 && !overwriteMenu) {
            const err = spec?.validate?.(olderRecPath);
            if (err) throw new Error(err);
            return olderRecPath;
          }
          return null;
        },
        secret: async () => {
          if (overwriteMenu) return null;
          return pw;
        },
        run: async (_msg, fn) => fn(),
        retry: async (_msg, fn) => fn()
      }),
    err => /return to welcome/i.test(err?.message || '')
  );
  assert.ok(overwriteMenu, 'older backup overwrite prompt must be shown');
  assert.equal(overwriteMenu.choices[0].value, 'back', 'overwrite prompt must default highlight to go back');
  assert.equal(overwriteMenu.choices[0].label, 'go back');
  assert.match(overwriteMenu.warn, /older than the local workspace/i);
  assert.equal(JSON.stringify(overwriteMenu.fields).includes('write seq'), false, 'must avoid raw write seq jargon');

  const localApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: localClient.workspaceId,
    network: 'devnet',
    primary: localClient.primaryOctraWalletMeta()
  });
  let rotateAsked = 0;
  let rotateConfirmRows = null;
  const localActions = createActions(localApp, {
    client: localClient,
    open() {},
    draw() {},
    notify() {},
    busy() {},
    ask: async () => (rotateAsked++, ''),
    confirm: async (_title, rows) => ((rotateConfirmRows = rows), false),
    info: async () => null
  });
  await localActions.submit('/settings');
  localApp.tab = 'settings';
  const rotateIdx = localApp.cursor.settings;
  const { sectionItems } = await import('../lib/workspace.js');
  localApp.cursor.settings = sectionItems(localApp, 'settings').findIndex(x => x.id === 'rotate');
  await localActions.activate();
  assert.equal(rotateAsked, 0, 'local rotate key must not prompt for optional address to revoke');
  assert.deepEqual(rotateConfirmRows, [['scope', 'local workspace encryption key']]);
  localApp.cursor.settings = rotateIdx;

  assert.ok(
    commands.some(c => c.cmd === 'local'),
    'commands must register /local'
  );
  assert.ok(
    commands.some(c => c.cmd === 'do'),
    'commands must register /do'
  );
  const slashApp = demoWorkspace();
  const submitted = [];
  const slashToasts = [];
  const kb = keyboard(
    slashApp,
    {
      submit: line => submitted.push(line),
      refresh() {},
      loadDetail() {},
      activate() {},
      newItem() {},
      setDefault() {},
      cycleAgent() {}
    },
    {
      open() {},
      draw() {},
      notify: (txt, err) => slashToasts.push({ txt, err: Boolean(err) }),
      task: fn => fn(),
      dialog: async () => null,
      previewChat: async () => null,
      quit() {},
      height: () => 30
    }
  );
  for (const partial of ['/qui', '/cle', '/reset-d']) {
    slashApp.input = field(partial);
    slashApp.match = 0;
    kb.homeKey({ name: 'enter' });
  }
  slashApp.input = field('/loc');
  slashApp.match = 1;
  kb.homeKey({ name: 'enter' });
  assert.equal(submitted.length, 0, 'partial slash prefixes must never auto-execute destructive commands on Enter');
  assert.ok(slashToasts.length >= 4 && slashToasts.every(x => x.err && /to confirm/i.test(x.txt)));

  slashApp.input = field('/lock');
  slashApp.match = 0;
  kb.homeKey({ name: 'enter' });
  assert.deepEqual(submitted, ['/lock'], 'exact destructive slash command must still execute on Enter');

  const simApp = createWorkspace({
    workspaceMode: 'circle',
    circleId: generateWallet().address,
    network: 'mainnet',
    primary: localClient.primaryOctraWalletMeta()
  });
  let recheckCalls = 0;
  const simPicks = [];
  let confirmCalled = false;
  let executed = false;
  const simActions = createActions(simApp, {
    client: {
      workspaceMode: 'circle',
      circleId: simApp.workspaceId,
      prepareWalletTx: async () => {
        recheckCalls++;
        return {
          wallet: 'octra',
          chain: 'octra',
          address: simApp.wallets[0].address,
          prepared: {
            family: 'octra',
            to: generateWallet().address,
            amount: '5',
            unit: 'OCT',
            simulation_ok: true,
            simulation_output: 'balance covers amount'
          }
        };
      },
      executePreparedWalletTx: async () => ((executed = true), { tx_hash: 'ok' })
    },
    open() {},
    draw() {},
    notify() {},
    busy() {},
    info: async () => null,
    pick: async (title, opts, desc) => {
      simPicks.push({ title, opts, desc });
      return recheckCalls === 0 ? 'recheck' : 'back';
    },
    confirm: async (_t, _r, verb) => {
      confirmCalled = verb;
      return false;
    }
  });
  const badProp = {
    id: 1,
    kind: 'tx',
    status: 'pending',
    wallet: 'octra',
    chain: 'octra',
    address: simApp.wallets[0].address,
    prepared: {
      family: 'octra',
      to: generateWallet().address,
      amount: '5',
      unit: 'OCT',
      simulation_ok: false,
      simulation_output: 'insufficient balance'
    }
  };
  simApp.approvals = [badProp];
  await simActions.submit('/approve 1');
  assert.match(simPicks[0].title, /^transaction check failed/i);
  assert.match(simPicks[0].desc, /insufficient balance/i);
  assert.equal(simPicks[0].opts[0].value, 'back');
  assert.ok(simPicks[0].opts.some(o => o.value === 'recheck'));
  assert.equal(
    simPicks[0].opts.some(o => /sign and send/i.test(o.label)),
    false
  );
  assert.equal(recheckCalls, 1, 'check again must re-run prepareWalletTx');
  assert.equal(confirmCalled, 'sign and send', 'after recheck passes, confirm review unlocks');
  assert.equal(executed, false);
});

test('Part B #9 (Codex #05/#06/#10/#11/#14/#20/#21/#28/#29/#35/#42/#46): honest backup, 80-col remote @local, display-only reset, local copy', async t => {
  const dir = withTempHome(t, 'octra-b9-');
  const pw = 'honest-copy-passphrase-123';
  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'Copy Test',
    handle: 'owner',
    password: pw,
    network: 'devnet',
    stateDir: dir
  });

  assert.equal(CIRCLE_BACKUP_BRIEFING[0][0], 'encrypted on this device first');
  assert.equal(CIRCLE_BACKUP_BRIEFING[1][0], 'public onchain metadata');
  assert.equal(CIRCLE_BACKUP_BRIEFING[2][0], 'cost and workspace switch');
  for (const [h, b] of CIRCLE_BACKUP_BRIEFING) {
    assert.equal(/[·|]/.test(h + b), false, `backup briefing must have zero dot or pipe separators: ${h}`);
  }

  const bigBody = 'x'.repeat(240000);
  for (let i = 0; i < 22; i++) {
    await client.putContext({ slot: `bulk/doc-${i}`, title: `doc ${i}`, body: bigBody });
  }
  mockPinnedHttp(t, async (_url, { body }) => {
    const req = JSON.parse(body || '{}');
    if (req.method === 'octra_runtimeVersion')
      return { json: async () => ({ result: { chain_id: 'octra-devnet', tx_signing: { mode: 'opening' } } }) };
    if (req.method === 'octra_balance') return { json: async () => ({ result: { balance_raw: '2000000' } }) };
    if (req.method === 'octra_recommendedFee') {
      const op = req.params?.[0];
      const fee = op === 'deploy_circle' ? '1000000' : '50000';
      return { json: async () => ({ result: { minimum: fee, recommended: fee, work_per_raw: 1000 } }) };
    }
    return { json: async () => ({ result: {} }) };
  });
  let fundingLayout = null;
  const replies = ['continue', 'stay'];
  await openCircleBackupBriefing({
    client,
    pick: async (title, _choices, _desc, _idx, layout) => {
      if (title.startsWith('fund wallet')) fundingLayout = layout;
      return replies.shift() ?? 'stay';
    },
    confirm: async () => true,
    info: async () => null
  });
  assert.ok(fundingLayout, 'funding dialog must render with structured layout');
  const needField = fundingLayout.fields.find(([k]) => k === 'needed now')?.[1] || '';
  assert.match(needField, /^need \d+(?:\.\d+)? more OCT$/, `must show dynamic shortfall: ${needField}`);
  assert.match(fundingLayout.sections[0][0], /why at least .* OCT is needed/i, 'heading must adapt when minimum > 10 OCT');

  const tm = theme({ NO_COLOR: '1' }, true, true);
  const remoteApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    network: 'devnet',
    primary: client.primaryOctraWalletMeta(),
    localModel: { url: 'https://remote-llm.example.com/v1', model: 'qwen3:32b' },
    activeAgent: 'local'
  });
  remoteApp.loading = false;
  remoteApp.showOverview = false;
  const screen80 = frame(remoteApp, tm, 80, 24).map(plain).join('\n');
  assert.ok(
    screen80.includes('@local') && screen80.includes('remote endpoint'),
    '80-col chat must keep @local remote endpoint visible'
  );

  remoteApp.showOverview = true;
  remoteApp.backupJob = { status: 'paused', stage: 'paused', error: 'offline' };
  const pausedHome = frame(remoteApp, tm, 140, 34).map(plain).join('\n');
  assert.ok(pausedHome.includes('backup paused, run /backup'), 'Home wallets panel CTA must sync paused backup state');
  remoteApp.backupJob = { status: 'running', stage: 'deploying' };
  const runningHome = frame(remoteApp, tm, 140, 34).map(plain).join('\n');
  assert.ok(runningHome.includes('backup running, open /backup'), 'Home wallets panel CTA must sync running backup state');

  setSetting('local_model', { url: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' }, { stateDir: dir });
  setAgentModelSetting('claude', 'opus', { stateDir: dir });
  setSetting('mouse', true, { stateDir: dir });
  setSetting('show_overview', false, { stateDir: dir });
  setSetting('session_ttl_sec', 900, { stateDir: dir });
  const afterDisplayReset = resetDisplaySettings({ stateDir: dir });
  assert.equal(afterDisplayReset.mouse, false);
  assert.equal(afterDisplayReset.show_overview, true);
  assert.equal(afterDisplayReset.session_ttl_sec, 1800);
  assert.equal(afterDisplayReset.local_model?.model, 'qwen3:8b', 'resetDisplaySettings must keep local_model');
  assert.equal(afterDisplayReset.agent_models?.claude, 'opus', 'resetDisplaySettings must keep agent_models');

  const resetApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    network: 'devnet',
    primary: client.primaryOctraWalletMeta(),
    localModel: { url: 'http://127.0.0.1:11434/v1', model: 'qwen3:8b' },
    activeAgent: 'local'
  });
  resetApp.mouse = true;
  resetApp.showOverview = false;
  resetApp.agentModels = { claude: 'opus' };
  const resetActions = createActions(resetApp, { client, open() {}, draw() {}, notify() {}, busy() {}, info: async () => null });
  const { sectionItems } = await import('../lib/workspace.js');
  resetApp.tab = 'settings';
  resetApp.cursor.settings = sectionItems(resetApp, 'settings').findIndex(x => x.id === 'reset');
  await resetActions.activate();
  assert.equal(resetApp.mouse, false);
  assert.equal(resetApp.showOverview, true);
  assert.equal(resetApp.localModel?.model, 'qwen3:8b', 'TUI reset preferences must not clear app.localModel');
  assert.equal(resetApp.activeAgent, 'local', 'TUI reset preferences must not switch activeAgent away from local');
  assert.equal(loadSettings({ stateDir: dir }).local_model?.model, 'qwen3:8b');

  const copyApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    network: 'devnet',
    primary: client.primaryOctraWalletMeta()
  });
  copyApp.wallets.push(
    { name: 'eth-signer', kind: 'wallet', chain: 'evm', address: '0x1111111111111111111111111111111111111111', has_signer: true },
    { name: 'eth-watch', kind: 'wallet', chain: 'evm', address: '0x2222222222222222222222222222222222222222', has_signer: false }
  );
  const picks = [];
  const asks = [];
  const infos = [];
  const busies = [];
  const copyActions = createActions(copyApp, {
    client,
    open() {},
    draw() {},
    notify() {},
    busy: msg => busies.push(msg),
    info: async (title, desc) => infos.push({ title, desc }),
    pick: async (title, opts) => {
      picks.push({ title, opts });
      if (title === 'add wallet · network') return 'evm';
      return null;
    },
    ask: async (title, hint, opts) => {
      asks.push({ title, hint, opts });
      if (title === 'add wallet / name') return 'imp1';
      if (title === 'import signing key') return '0x' + '11'.repeat(32);
      if (title === 'new note · slot') return 'notes/vis';
      if (title === 'note · title') return 'vis';
      if (title === 'note · content') return 'body';
      return '';
    },
    confirm: async () => false
  });

  await copyActions.submit('/wallets import');
  const importAsk = asks.find(a => a.title === 'import signing key');
  assert.match(importAsk?.opts?.description || '', /encrypted on this device \(0 OCT\)/i);

  copyApp.tab = 'wallets';
  copyApp.cursor.wallets = 1;
  await copyActions.activate();
  assert.ok(
    picks.at(-1).opts.some(o => o.label === 'remove signing key'),
    'signer wallet menu must say remove signing key'
  );
  copyApp.cursor.wallets = 2;
  await copyActions.activate();
  assert.ok(
    picks.at(-1).opts.some(o => o.label === 'stop watching address'),
    'watch wallet menu must say stop watching address'
  );

  await copyActions.submit('/clear');
  const clearOpts = picks.at(-1).opts;
  assert.equal(
    clearOpts.some(o => o.value === 'devices'),
    false,
    'local /clear must hide paid cross-device circle reset'
  );

  await copyActions.submit('/capacity');
  assert.equal(infos.at(-1).title, 'workspace storage', 'local /capacity must say workspace storage');

  await copyActions.submit('/activity');
  assert.ok(busies.includes('reading workspace records'), 'local records browse must say reading workspace records');

  await copyActions.submit('/memory new');
  const visPick = picks.find(p => p.title === 'note visibility');
  const localVisOpt = visPick?.opts?.find(o => o.value === 'local-only');
  assert.match(localVisOpt?.hint || '', /hidden from cloud agents/i);
});
