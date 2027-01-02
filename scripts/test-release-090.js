import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { connectWorkspace, intent, sendPrepared } from '../cli/connection.js';
import { runOwnerPrivacyExec } from '../cli/cmd-privacy.js';
import { createActions } from '../lib/actions.js';
import { codexMcpOverrideArgs } from '../lib/agents-probe.js';
import { agentReplies, chatAuthor, formatRecentChatBlock } from '../lib/chat.js';
import { formatAgentMessage } from '../lib/chat-format.js';
import { feedEntryFromSyncMessage, makeSyncMessage } from '../lib/chat-sync-merge.js';
import { assertOk } from '../lib/client-base.js';
import { generateWallet } from '../lib/crypto.js';
import { sealGcm } from '../lib/crypto-kdf.js';
import { filterProposals, redactProposal } from '../lib/daemon-local.js';
import { dispatchProposal } from '../lib/daemon-ops.js';
import { conversationRows } from '../lib/desktop.js';
import { RpcError, ValidationError } from '../lib/errors.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { rewritePlaybookBody } from '../lib/local-graduate-copy.js';
import { abortGraduation, graduateLocalWorkspace, loadGraduationJournal } from '../lib/local-graduate.js';
import { rollbackFailedDeploy } from '../lib/local-graduate-journal.js';
import {
  computeStealthTag,
  ed25519PubToX25519,
  encryptStealthAmount,
  generateEphemeralX25519,
  stealthSharedSecret
} from '../lib/octra-privacy.js';
import { assertTxOk } from '../lib/octra-privacy-policy.js';
import { executeClaim, executeStealth } from '../lib/octra-privacy-stealth.js';
import { executeDecrypt, executeKeySwitch } from '../lib/octra-privacy-tx.js';
import { previewHandoff } from '../lib/records.js';
import { Signer } from '../lib/rpc-signer.js';
import {
  loadChatHistory,
  lockSession,
  ownerSessionToken,
  saveChatHistory,
  sessionCall,
  spawnSessionDaemon
} from '../lib/session.js';
import { field, plain, theme } from '../lib/terminal.js';
import { cancelled, keyboard } from '../lib/tui-loop.js';
import { detailLines, frame } from '../lib/views.js';
import { prepareChainTxProposal } from '../lib/wallets-tx.js';
import { CIRCLE_BACKUP_BRIEFING, openCircleBackupBriefing } from '../lib/wizard-local.js';
import { planEntry } from '../lib/work-journal.js';
import { balance, createWorkspace, demoWorkspace, getWalletCache, sectionItems, setWalletCache } from '../lib/workspace.js';
import { mockPinnedHttp } from './mock-http.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'cli', 'cloud.js');

function tmpDir(t, prefix = 'octra-r090-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function withTempHome(t, prefix = 'octra-r090-home-') {
  const dir = tmpDir(t, prefix);
  const prev = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = dir;
  t.after(() => {
    if (prev === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prev;
  });
  return dir;
}

test('0.9.0 #1 (Mythos M-A + Low #1): owner octra do uses privacy_exec directly, owner_originated privacy proposals hidden from agents, owner TUI/CLI see unredacted proposals', async t => {
  const dir = withTempHome(t, 'octra-ma-');
  const pw = 'mythos-ma-passphrase-1234';
  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'MA Test',
    handle: 'owner',
    password: pw,
    network: 'devnet',
    stateDir: dir
  });

  const calledOps = [];
  const fakeRes = await intent({
    opts: { yes: true },
    pos: ['do', 'encrypt', '1', 'oct'],
    activeSock: { session_id: 's1' },
    isAgentSubprocess: false,
    callOp: async op => {
      calledOps.push(op);
      return {};
    },
    session: async (op, params) => {
      calledOps.push([op, params]);
      return { ok: true, op: params.op, tx_hash: 'priv_direct_tx' };
    },
    reviewQueued: async () => assert.fail('owner octra do privacy must not enter proposal queue'),
    unlockDirect: async () => assert.fail('unexpected direct unlock')
  });
  assert.equal(fakeRes.ok, true);
  assert.equal(fakeRes.result.tx_hash, 'priv_direct_tx');
  assert.equal(calledOps.length, 1);
  assert.equal(calledOps[0][0], 'privacy_exec', 'owner octra do privacy must call privacy_exec directly, not intent_run');

  const state = { nextProposalId: 1, proposals: new Map() };
  const mockClient = {
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    signer: client.signer,
    preparePrivacyAction: async opts => ({
      wallet: 'octra',
      chain: 'octra-devnet',
      address: client.signer.address,
      prepared: {
        op: opts.op,
        amount: opts.amount || '',
        to: opts.to || '',
        unit: 'OCT',
        encrypted_balance: '55.5 OCT',
        pvac_key_status: 'registered'
      }
    })
  };
  await dispatchProposal(
    mockClient,
    state,
    'wallet_propose_privacy',
    { op: 'stealth', amount: '3.5', to: generateWallet().address, reason: 'secret recipient note' },
    false
  );
  await dispatchProposal(
    mockClient,
    state,
    'wallet_propose_privacy',
    { op: 'encrypt', amount: '1', callerScope: 'cloud', agent: 'claude', reason: 'agent encrypt' },
    false
  );
  const pOwner = state.proposals.get(1);
  const pAgent = state.proposals.get(2);
  assert.equal(pOwner.owner_originated, true, 'privacy proposal without callerScope must be marked owner_originated');
  assert.equal(Boolean(pAgent.owner_originated), false, 'scoped cloud agent proposal must not be marked owner_originated');
  pOwner.result = { ok: true, op: 'stealth', tx_hash: 'secret_tx_99', key_switch_tx: 'ks_99', to: pOwner.prepared.to };
  pAgent.error = 'insufficient encrypted balance: have 55.5 OCT';

  const agentView = filterProposals(state.proposals, 'all', false);
  assert.equal(agentView.total, 1, 'scoped agents must not see owner_originated privacy proposals in total');
  assert.equal(agentView.proposals.length, 1);
  assert.equal(agentView.proposals[0].id, 2);
  assert.equal(JSON.stringify(agentView).includes('secret recipient note'), false);
  assert.equal(JSON.stringify(agentView).includes('55.5'), false);

  const directRedacted = redactProposal(pOwner, false);
  assert.equal(directRedacted.reason, '');
  assert.equal(directRedacted.prepared.to, undefined);
  assert.equal(directRedacted.prepared.amount, undefined);
  assert.equal(directRedacted.result.tx_hash, undefined);
  assert.equal(directRedacted.result.key_switch_tx, undefined);

  const ownerView = filterProposals(state.proposals, 'all', true);
  assert.equal(ownerView.total, 2, 'owner sees all proposals');
  assert.equal(ownerView.proposals.find(p => p.id === 1).result.tx_hash, 'secret_tx_99');
  assert.match(ownerView.proposals.find(p => p.id === 2).error, /55\.5 OCT/);

  const sock = path.join(dir, 'ma.sock');
  const prevSock = process.env.OCTRA_SOCK;
  process.env.OCTRA_SOCK = sock;
  t.after(() => {
    if (prevSock === undefined) delete process.env.OCTRA_SOCK;
    else process.env.OCTRA_SOCK = prevSock;
  });
  const ownerToken = 'owner-tok-' + 'a'.repeat(32);
  const daemon = await spawnSessionDaemon(client, { cliPath: CLI_PATH, ttlSec: 120, sock, ownerToken });
  t.after(() => lockSession(sock, () => ownerToken).catch(err => process.emitWarning('test daemon cleanup: ' + err.message)));

  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    network: 'devnet',
    primary: client.primaryOctraWalletMeta()
  });
  const actions = createActions(app, { client, ownerToken, open() {}, draw() {}, notify() {}, busy() {} });
  await actions.poll();
  assert.equal(app.session?.session_id, daemon.session_id);
  assert.ok(ownerSessionToken(client, app.session), 'ownerSessionToken works for live TUI syncQueue');

  const prevTok = process.env.OCTRA_OWNER_TOKEN;
  process.env.OCTRA_OWNER_TOKEN = ownerToken;
  t.after(() => {
    if (prevTok === undefined) delete process.env.OCTRA_OWNER_TOKEN;
    else process.env.OCTRA_OWNER_TOKEN = prevTok;
  });
  const conn = await connectWorkspace({ cmd: 'wallet', opts: {}, pos: ['wallet', 'proposals'], isAgentSubprocess: false });
  assert.equal(conn.hasOwner(), true, 'owner CLI wallet proposals must carry owner_token when available');
  const propsRes = await conn.session('wallet_proposals', { status: 'all' });
  assert.equal(Array.isArray(propsRes.proposals), true);
});

test('0.9.0 #2 (Mythos Low #2): duplicate-tx deploy_circle errors (106, 102, -32000, duplicate text) stay fail-closed and never roll back journal', async t => {
  const w = generateWallet();
  const signer = new Signer({ network: 'devnet' }, w);
  const dupReply = signer._submitFailure({ error: { code: 106, message: 'duplicate transaction' } }, { tx_hash: 'tx_dup_106' });
  assert.equal(dupReply.state, 'unknown', 'code 106 must be treated as unknown state');
  assert.equal(dupReply.tx_hash, 'tx_dup_106');

  const dir = withTempHome(t, 'octra-low2-');
  const pw = 'mythos-low2-passphrase-123';
  const { client, workspace_id: wid } = await LocalWorkspaceClient.create({
    workspaceName: 'Low2 Test',
    handle: 'owner',
    password: pw,
    network: 'devnet',
    stateDir: dir
  });
  const rpcStub = {
    network: 'devnet',
    async call(method) {
      if (method === 'octra_balance') return { result: { balance_raw: '50000000' } };
      if (method === 'octra_recommendedFee') return { result: { minimum: '1000', recommended: '1000' } };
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
            tx_hash: 'dup_tx_hash',
            nonce: 1,
            op_type: 'deploy_circle',
            to: client.signer.address,
            circle_id: generateWallet().address
          });
          throw Object.assign(new RpcError('duplicate transaction'), { state: 'failed', rpc_code: 106, tx_hash: 'dup_tx_hash' });
        }
      }),
    /duplicate transaction/
  );
  const journal = loadGraduationJournal(wid, dir);
  assert.equal(journal.broadcast_count, 1, 'code 106 must NEVER roll back broadcast_count');
  await assert.rejects(
    () => abortGraduation({ workspaceId: wid, stateDir: dir }),
    /cannot abort graduation after transactions have been broadcast/
  );
});

test('0.9.0 #3, #5, #6 (Mythos Low #4, #6, #7): linear bullet parsing, line-anchored agents.md rewrite, and JSON error formatting without [object Object]', () => {
  const tm = theme({ NO_COLOR: '1' }, true, true);
  const pathological = '- ' + ' '.repeat(100000) + '\u2028';
  const t0 = Date.now();
  const bulletRes = formatAgentMessage(pathological, tm, 80);
  const elapsedBullet = Date.now() - t0;
  assert.ok(elapsedBullet < 50, `bullet parser must be linear (<50ms), took ${elapsedBullet}ms`);
  assert.ok(Array.isArray(bulletRes));

  const srcWid = 'local:' + 'd'.repeat(32);
  const dstCid = generateWallet().address;
  const userDoc = [
    '- network: mainnet (chain_id: octra-mainnet, RPC: https://octra.network/rpc) | circle privacy: local (encrypted on this device)',
    '- circle privacy: local',
    'User note: we prefer circle privacy: local-first architecture.',
    '- circle privacy: local-first',
    '- circle privacy: local (' + 'a'.repeat(1250000)
  ].join('\n');
  const t1 = Date.now();
  const rewritten = rewritePlaybookBody('agents.md', userDoc, srcWid, dstCid, 'public');
  const elapsedRewrite = Date.now() - t1;
  assert.ok(elapsedRewrite < 100, `1.25 MB agents.md rewrite must be linear (<100ms), took ${elapsedRewrite}ms`);
  const lines = rewritten.split('\n');
  assert.match(lines[0], /circle privacy: public \(encrypted contents\)$/);
  assert.equal(lines[1], '- circle privacy: public (encrypted contents)');
  assert.equal(lines[2], 'User note: we prefer circle privacy: local-first architecture.', 'user prose must not be mutated');
  assert.equal(lines[3], '- circle privacy: local-first', 'local-first must not be mutated');
  assert.equal(lines[4], '- circle privacy: local (' + 'a'.repeat(1250000), 'unclosed paren line must not be mutated');

  assert.throws(
    () => assertOk({ ok: false, tx_error: { code: 42, detail: 'bad nonce' } }, 'deploy'),
    err => !err.message.includes('[object Object]') && err.message.includes('bad nonce')
  );
  assert.throws(
    () => assertTxOk({ ok: false, tx_error: { reason: 'rejected' }, error: { data: { field: 'proof' } } }, 'encrypt'),
    err => !err.message.includes('[object Object]') && err.message.includes('rejected') && err.message.includes('proof')
  );
});

test('0.9.0 #4, #7, #9 (Mythos Low #5, #8 + Kimi): claim-all skips malformed output, key_switch aborts on reverse policy flip, over-balance decrypt/stealth broadcast 0 txs', async () => {
  const wallet = generateWallet();
  const recipientXPub = ed25519PubToX25519(Buffer.from(wallet.public_key, 'base64'));
  const mkOut = (id, rawAmt, blindHex, commitment) => {
    const eph = generateEphemeralX25519();
    const shared = stealthSharedSecret(eph.xSk32, recipientXPub);
    return {
      id,
      epoch: 100,
      sender: 'octSender',
      eph_pub: eph.xPub32.toString('base64'),
      stealth_tag: computeStealthTag(shared),
      enc_amount: encryptStealthAmount(shared, rawAmt, Buffer.from(blindHex, 'hex')),
      amount_commitment: commitment,
      claimed: 0
    };
  };
  const badOut = mkOut(501, '1000000', '11'.repeat(32), '');
  const goodOut = mkOut(502, '2000000', '22'.repeat(32), 'good_commit_b64');
  const claimRpc = {
    async call(method) {
      if (method === 'octra_pvacStatus') return { result: { payment_rules: { first_output: '463' } } };
      if (method === 'octra_stealthOutputsPage') return { result: { outputs: [badOut, goodOut], has_more: false } };
      return { result: {} };
    }
  };
  const claimCtx = {
    checkAborted() {},
    requireEngine: e => e,
    readProofPolicy: async () => 3,
    loadEncryptedState: async () => ({ cipher_present: false, base_layers: 0 }),
    ensureKeyReady: async () => ({
      remotePubkey: '',
      keySwitchTx: null,
      refreshedEnc: { cipher_present: false, base_layers: 0 }
    }),
    assertProofPolicyUnchanged: async () => {},
    assertTxOk: r => r,
    attachKeySwitch: err => err,
    proveReq: () => ({}),
    PVAC_PROOF_KIND: { AMOUNT: 1 }
  };
  const claimEngine = {
    pedersenCommit: async () => ({ commitment_b64: 'good_commit_b64' }),
    encryptCipher: async () => ({ cipher_str: 'c1', commit_ct_b64: 'cm1' }),
    proveAmount: async () => ({ proof_str: 'p1' })
  };
  const claimSigner = {
    address: wallet.address,
    privB64: wallet.private_key,
    submit: async () => ({ ok: true, tx_hash: 'claim_tx_502', epoch: 101 })
  };
  const claimAllRes = await executeClaim(claimCtx, { rpc: claimRpc, signer: claimSigner, pvacEngine: claimEngine, outputId: 0 });
  assert.equal(claimAllRes.claimed.length, 1);
  assert.equal(claimAllRes.claimed[0].id, 502);
  assert.deepEqual(claimAllRes.skipped, [{ id: 501, reason: 'missing amount_commitment' }]);

  await assert.rejects(
    () => executeClaim(claimCtx, { rpc: claimRpc, signer: claimSigner, pvacEngine: claimEngine, outputId: 501 }),
    /missing amount_commitment/,
    'explicit single outputId must still throw on malformed output'
  );

  let migCall = 0;
  let submitCount = 0;
  const flipRpc = {
    network: 'devnet',
    async call(method) {
      if (method === 'octra_pvacMigrationStatus') {
        migCall++;
        return {
          result: {
            address: wallet.address,
            proof_math: 'wide',
            proof_key: true,
            wallet_entry: migCall >= 2,
            key_switch_admitted: true
          }
        };
      }
      if (method === 'octra_pvacPubkey') return { result: { pvac_pubkey: '' } };
      if (method === 'octra_pvacStatus') return { result: { has_pubkey: false, pubkey: '' } };
      if (method === 'octra_encryptedBalance') return { result: { cipher_present: false, cipher: '0' } };
      return { result: {} };
    },
    async runtimeVersion() {
      return { chain_id: 'octra-devnet' };
    }
  };
  const fakeEngine = {
    name: 'mock-pvac',
    derivePubkey: async () => ({ pubkey_b64: 'pk_b64', key_hash_hex: 'ab'.repeat(32) }),
    kat: async () => ({ kat: 'kat_val' }),
    encryptCipher: async () => ({ cipher_str: 'ct0' }),
    proveMany: async () => [{ proof_str: 'op0' }],
    decryptBalance: async () => ({ ok: true, raw: '5000000', base_layers: 10, has_key_proof: true })
  };
  await assert.rejects(
    () =>
      executeKeySwitch({
        rpc: flipRpc,
        signer: {
          address: wallet.address,
          privB64: wallet.private_key,
          submit: async () => (submitCount++, { ok: true, tx_hash: 'bad' })
        },
        pvacEngine: fakeEngine,
        refresh: false
      }),
    /key_switch admission changed before broadcast/
  );
  assert.equal(submitCount, 0, 'reverse policy flip must abort before signing/broadcast');

  let overSubmitCount = 0;
  const overRpc = {
    network: 'mainnet',
    async call(method) {
      if (method === 'octra_pvacMigrationStatus')
        return { result: { address: wallet.address, proof_math: 'wide', proof_key: true, key_switch_admitted: false } };
      if (method === 'octra_encryptedBalance') return { result: { cipher: 'ct_high_layers', has_pvac_pubkey: true } };
      if (method === 'octra_pvacPubkey') return { result: { pvac_pubkey: 'pk_b64' } };
      if (method === 'octra_pvacStatus') return { result: { has_pubkey: true, pubkey: 'pk_b64' } };
      if (method === 'octra_publicKey') return { result: { public_key: wallet.public_key } };
      return { result: {} };
    },
    async runtimeVersion() {
      return { chain_id: 'octra-mainnet' };
    }
  };
  const overSigner = {
    address: wallet.address,
    pubB64: wallet.public_key,
    privB64: wallet.private_key,
    submit: async () => (overSubmitCount++, { ok: true, tx_hash: 'should_never_send' })
  };
  await assert.rejects(
    () => executeDecrypt({ rpc: overRpc, signer: overSigner, pvacEngine: fakeEngine, amount: '10' }),
    /insufficient encrypted balance/
  );
  assert.equal(overSubmitCount, 0, 'over-balance decrypt must broadcast 0 wallet_renewal transactions');

  let stealthEnsureCalled = false;
  await assert.rejects(
    () =>
      executeStealth(
        {
          checkAborted() {},
          requireEngine: e => e,
          parsePositiveOctRaw: () => 10000000n,
          readProofPolicy: async () => 3,
          loadEncryptedState: async () => ({
            cipher_present: true,
            status: 'decrypted',
            encrypted_balance_raw: '5000000',
            base_layers: 10
          }),
          ensureKeyReady: async () => ((stealthEnsureCalled = true), {})
        },
        { rpc: overRpc, signer: overSigner, pvacEngine: fakeEngine, to: wallet.address, amount: '10' }
      ),
    /insufficient encrypted balance/
  );
  assert.equal(stealthEnsureCalled, false, 'over-balance stealth must reject BEFORE ensureKeyReady / wallet_renewal');
});

test('0.9.0 #8 (Mythos Low #11): CLI sendPrepared and wallet approve --yes refuse simulation_ok === false', async () => {
  await assert.rejects(
    () =>
      sendPrepared(
        { executePreparedWalletTx: async () => assert.fail('must not execute failed simulation') },
        { wallet: 'octra', prepared: { simulation_ok: false, simulation_output: 'insufficient funds' } },
        true
      ),
    /transaction check failed.*insufficient funds/i
  );
});

test('0.9.0 #10-#16 (Codex re-audit fixes): 0 unlabeled headers, no stay after backup, Finder/Home destructive guard, demo balances, stale OCT error, compact wallet names, A->B->A cache purge, retry no-verdict, dialog toast, 80x24 fold', async t => {
  const octW = generateWallet();
  const cid = generateWallet().address;
  const tm = theme({ NO_COLOR: '1' }, true, true);

  for (const mode of ['local', 'circle']) {
    const app = createWorkspace({
      workspaceMode: mode,
      workspaceId: mode === 'local' ? 'local:' + 'e'.repeat(32) : cid,
      circleId: mode === 'circle' ? cid : '',
      network: 'mainnet',
      workspace: 'myworkspace',
      primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
    });
    app.loading = false;
    app.status = { address: octW.address, circle_id: mode === 'circle' ? cid : '', balance: '10', encrypted_status: 'zero' };
    for (let w = 21; w <= 220; w += 3) {
      const rows = frame(app, tm, w, 28).map(plain);
      const head = rows[1] || rows[0] || '';
      if (head.includes(octW.address.slice(0, 6))) {
        assert.ok(head.includes('OCT wallet'), `unlabeled address at width ${w} (${mode}): ${head}`);
      }
    }
  }

  let quitArg = null;
  const completePicks = [];
  await openCircleBackupBriefing({
    getBackupJob: () => ({ status: 'complete', circleId: cid, recoveryFile: '/tmp/rec.octra.json' }),
    pick: async (title, choices, desc) => {
      completePicks.push({ title, choices, desc });
      return choices[0].value;
    },
    quit: arg => (quitArg = arg)
  });
  assert.deepEqual(
    completePicks[0].choices.map(c => c.value),
    ['switch', 'exit'],
    'completed backup must NOT offer stay in archived local workspace'
  );
  assert.deepEqual(quitArg, { switchTo: cid });

  const completedApp = createWorkspace({ workspaceMode: 'local', workspaceId: 'local:' + 'f'.repeat(32), network: 'mainnet' });
  completedApp.backupJob = { status: 'complete', circleId: cid };
  const bannerLine = frame(completedApp, tm, 120, 28).map(plain).join('\n');
  assert.ok(bannerLine.includes('backup verified   run /backup to open Circle'));
  const backupSetting = sectionItems(completedApp, 'settings').find(x => x.id === 'backup_circle');
  assert.match(backupSetting.description, /backup verified/i);

  const guardApp = demoWorkspace();
  const submitted = [];
  const toasts = [];
  const kb = keyboard(
    guardApp,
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
      notify: (txt, err) => toasts.push({ txt, err: Boolean(err) }),
      task: fn => fn(),
      dialog: async spec => {
        spec.field.text = '/qui';
        return { cmd: 'quit', label: '/quit' };
      },
      previewChat: async () => null,
      quit() {},
      height: () => 28
    }
  );
  for (const dangerous of ['/q', '/q ', '/qui ']) {
    guardApp.input = field(dangerous);
    guardApp.match = 0;
    kb.homeKey({ name: 'enter' });
  }
  await kb.find();
  assert.equal(submitted.length, 0, 'Home /q, /q , /qui  and Finder /qui must never execute /quit');
  assert.ok(toasts.length >= 4 && toasts.every(x => x.err && /type \/quit to confirm/i.test(x.txt)));

  const demo = demoWorkspace();
  assert.equal(balance(demo, demo.wallets[1]), '0.425 ETH', 'demo Studio wallet must resolve cached ETH balance');
  assert.equal(balance(demo, demo.wallets[2]), '86.02 SOL', 'demo Treasury wallet must resolve cached SOL balance');
  assert.equal(getWalletCache(demo, demo.txHistory, demo.wallets[1])?.transactions?.length, 1);

  const staleApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: 'local:' + '1'.repeat(32),
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  staleApp.status = { address: octW.address, balance: '9.5', encrypted_status: 'zero' };
  let failBal = true;
  const staleActions = createActions(staleApp, {
    client: {
      workspaceMode: 'local',
      workspaceId: staleApp.workspaceId,
      network: 'mainnet',
      getWalletBalance: async () => {
        if (failBal) throw new RpcError('RPC down');
        return { balance: '11.2', unit: 'OCT' };
      }
    },
    open() {},
    draw() {},
    notify() {},
    busy() {},
    info: async () => null
  });
  await staleActions.submit('/balances');
  assert.equal(staleApp.status.balance, null, 'failed manual primary balance check must clear stale balance');
  assert.match(staleApp.status.balance_error, /RPC down/);
  assert.ok(frame(staleApp, tm, 140, 30).map(plain).join('\n').includes('OCT unavailable'));
  failBal = false;
  await staleActions.submit('/balances');
  assert.equal(staleApp.status.balance, '11.2');
  assert.equal(staleApp.status.balance_error, undefined);

  const narrowApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: 'local:' + '2'.repeat(32),
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  const wA = { name: 'team-one', chain: 'base', address: '0x1111111111111111111111111111111111111111', has_signer: true };
  const wB = { name: 'team-two', chain: 'base', address: '0x2222222222222222222222222222222222222222', has_signer: true };
  narrowApp.wallets.push(wA, wB);
  setWalletCache(narrowApp, narrowApp.balances, wA, { balance: '0.000000000000000001', unit: 'ETH' });
  setWalletCache(narrowApp, narrowApp.balances, wB, { balance: '0.000000000000000001', unit: 'ETH' });
  narrowApp.tab = 'wallets';
  const split80 = frame(narrowApp, tm, 80, 24).map(plain).join('\n');
  assert.ok(split80.includes('team-one') && split80.includes('team-two'), `compact rows must keep names distinct:\n${split80}`);

  const abaApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: 'local:' + '3'.repeat(32),
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  const ethA = {
    name: 'eth',
    kind: 'wallet',
    chain: 'evm',
    address: '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    has_signer: true
  };
  const ethB = {
    name: 'eth',
    kind: 'wallet',
    chain: 'base',
    address: '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    has_signer: true
  };
  let activeSecret = ethA;
  const abaActions = createActions(abaApp, {
    client: {
      workspaceMode: 'local',
      workspaceId: abaApp.workspaceId,
      network: 'mainnet',
      signer: { address: octW.address },
      primaryOctraWalletMeta: () => abaApp.wallets[0],
      getStatus: async () => ({
        workspace_mode: 'local',
        workspace_id: abaApp.workspaceId,
        network: 'mainnet',
        address: octW.address
      }),
      listContexts: async () => ({ contexts: [] }),
      listHandoffs: async () => ({ handoffs: [] }),
      listSecrets: async () => ({ secrets: [activeSecret] })
    },
    open() {},
    draw() {},
    notify() {},
    busy() {},
    info: async () => null
  });
  await abaActions.refresh(false, false);
  setWalletCache(abaApp, abaApp.balances, ethA, { balance: '5.5', unit: 'ETH' });
  setWalletCache(abaApp, abaApp.tokens, ethA, { tokens: [{ symbol: 'USDC', amount: '99' }] });
  activeSecret = ethB;
  await abaActions.refresh(false, false);
  activeSecret = ethA;
  await abaActions.refresh(true, false);
  assert.equal(
    getWalletCache(abaApp, abaApp.balances, ethA),
    undefined,
    'A->B->A forced refresh must not resurrect stale balance'
  );
  assert.equal(getWalletCache(abaApp, abaApp.tokens, ethA), undefined, 'A->B->A forced refresh must not resurrect stale tokens');

  let simAttempt = 0;
  const retryPicks = [];
  let confirmRows = null;
  const simApp = createWorkspace({
    workspaceMode: 'circle',
    circleId: cid,
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  const simActions = createActions(simApp, {
    client: {
      workspaceMode: 'circle',
      circleId: cid,
      prepareWalletTx: async () => {
        simAttempt++;
        if (simAttempt === 1)
          return { wallet: 'octra', prepared: { simulation_ok: undefined, simulation_output: 'rpc timeout' } };
        return {
          wallet: 'octra',
          prepared: { simulation_ok: true, simulation_output: 'ok', estimated_fee: '~0.004 OCT', ou: '4000' }
        };
      }
    },
    open() {},
    draw() {},
    notify() {},
    busy() {},
    info: async () => null,
    pick: async (title, opts) => {
      retryPicks.push({ title, opts });
      return 'recheck';
    },
    confirm: async (_title, rows) => ((confirmRows = rows), false)
  });
  simApp.approvals = [
    {
      id: 7,
      kind: 'tx',
      status: 'pending',
      wallet: 'octra',
      chain: 'octra',
      address: octW.address,
      prepared: {
        family: 'octra',
        to: generateWallet().address,
        amount: '2',
        unit: 'OCT',
        estimated_fee: '~0.001 OCT',
        simulation_ok: false,
        simulation_output: 'low balance'
      }
    }
  ];
  await simActions.submit('/approve 7');
  assert.match(retryPicks[0].title, /^transaction check failed/i);
  assert.match(retryPicks[1].title, /^transaction check unavailable/i, 'undefined retry verdict must stay blocked');
  assert.ok(
    confirmRows.some(([k, v]) => k === 'fee estimate' && v === '~0.001 OCT'),
    'queued request recheck must preserve immutable stored fee estimate'
  );

  const toastApp = demoWorkspace();
  toastApp.dialog = {
    type: 'info',
    title: 'receive and fund / octra',
    description: 'choose octra devnet.',
    fields: [['address', toastApp.wallets[0].address]],
    copyValue: toastApp.wallets[0].address,
    index: 0,
    scroll: 0
  };
  toastApp.toast = { text: 'copied octra devnet address ...ewonly', err: false };
  const dlgScreen = frame(toastApp, tm, 90, 24).map(plain).join('\n');
  assert.ok(dlgScreen.includes('copied octra devnet address ...ewonly'), 'dialogView must display toast while dialog stays open');

  const foldApp = createWorkspace({ workspaceMode: 'local', workspaceId: 'local:' + '4'.repeat(32), network: 'mainnet' });
  foldApp.dialog = {
    type: 'pick',
    index: 0,
    scroll: 0,
    title: 'back up to an encrypted octra circle',
    description: 'reuses your local octra wallet.',
    sections: CIRCLE_BACKUP_BRIEFING,
    options: [
      { value: 'continue', label: 'continue to encrypted circle backup' },
      { value: 'stay', label: 'stay local' }
    ]
  };
  const fold80 = frame(foldApp, tm, 80, 24).map(plain).join('\n');
  assert.ok(fold80.includes('encrypted on this device first'), 'fact 1 must sit above the fold at 80x24');
  assert.ok(fold80.includes('public onchain metadata'), 'fact 2 must sit above the fold at 80x24');
  assert.ok(fold80.includes('archives the local store'), 'fact 3 (archive local store) must sit above the fold at 80x24');

  demo.tab = 'wallets';
  const circleDetail = detailLines(demo, tm, demo.wallets[0], 80).map(plain).join('\n');
  assert.ok(circleDetail.includes('recent transactions (sample)'));

  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const verFile = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
  assert.equal(pkg.version, '0.9.0');
  assert.equal(verFile, '0.9.0');
  const cliVer = spawnSync(process.execPath, [CLI_PATH, '--version'], {
    encoding: 'utf8',
    env: { ...process.env, OCTRA_HOME: tmpDir(t) }
  });
  assert.equal(cliVer.status, 0);
  assert.equal(cliVer.stdout.trim(), 'octra 0.9.0');

  const mcpInit = spawnSync(process.execPath, [CLI_PATH, 'mcp-server'], {
    input: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} }) + '\n',
    encoding: 'utf8',
    env: { ...process.env, OCTRA_HOME: tmpDir(t) }
  });
  assert.equal(mcpInit.status, 0);
  const mcpReply = JSON.parse(mcpInit.stdout.trim().split('\n')[0]);
  assert.equal(mcpReply.result?.serverInfo?.version, '0.9.0', 'MCP serverInfo.version must report 0.9.0');
});

test('0.9.0 polish #1-#3 (Mythos final blocker + low closures): queued recheck fee parity, exact wei EVM prep, claim-all oversized/range skip, cmd-privacy review details, rpc_data deploy guard, and non-owner ping pending_approvals', async t => {
  const octW = generateWallet();
  const cid = generateWallet().address;
  const evmAddr = '0x1111111111111111111111111111111111111111';
  const evmTo = '0x2222222222222222222222222222222222222222';

  const evmPrepCalls = [];
  let confirmRows = null;
  const reqApp = createWorkspace({
    workspaceMode: 'circle',
    circleId: cid,
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  const reqActions = createActions(reqApp, {
    client: {
      workspaceMode: 'circle',
      circleId: cid,
      prepareWalletTx: async opts => {
        evmPrepCalls.push(opts);
        return {
          wallet: 'eth',
          prepared: {
            ...opts,
            estimated_fee: '0.0999 ETH',
            gas_limit: '50000',
            max_fee_wei: '99999999999',
            max_priority_fee_wei: '9999999999',
            simulation_ok: true,
            simulation_output: '0x'
          }
        };
      }
    },
    open() {},
    draw() {},
    notify() {},
    busy() {},
    info: async () => null,
    pick: async () => 'recheck',
    confirm: async (_title, rows) => ((confirmRows = rows), false)
  });
  reqApp.approvals = [
    {
      id: 9,
      kind: 'tx',
      status: 'pending',
      wallet: 'eth',
      chain: 'evm',
      address: evmAddr,
      prepared: {
        family: 'evm',
        chain: 'evm',
        chain_id: 1,
        from: evmAddr,
        to: evmTo,
        amount: '0.1',
        unit: 'ETH',
        gas_limit: '21000',
        max_fee_wei: '12345678901',
        max_priority_fee_wei: '1234567891',
        estimated_fee: '0.000259259256921 ETH',
        simulation_ok: false,
        simulation_output: 'reverted'
      }
    }
  ];
  await reqActions.submit('/approve 9');
  assert.equal(evmPrepCalls.length, 1);
  assert.equal(evmPrepCalls[0].gasLimit, '21000');
  assert.equal(evmPrepCalls[0].maxFeeWei, '12345678901');
  assert.equal(evmPrepCalls[0].maxPriorityWei, '1234567891');
  assert.ok(
    confirmRows.some(([k, v]) => k === 'fee estimate' && v === '0.000259259256921 ETH'),
    'queued EVM request recheck must keep stored fee estimate identical to signed proposal'
  );

  let directSigned = null;
  let directAttempt = 0;
  const directApp = createWorkspace({
    workspaceMode: 'circle',
    circleId: cid,
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  const directActions = createActions(directApp, {
    client: {
      workspaceMode: 'circle',
      circleId: cid,
      prepareWalletTx: async () => {
        directAttempt++;
        return {
          wallet: 'octra',
          chain: 'octra',
          address: octW.address,
          prepared: {
            family: 'octra',
            chain: 'octra',
            from: octW.address,
            to: cid,
            amount: '1',
            unit: 'OCT',
            estimated_fee: directAttempt === 1 ? '~0.001 OCT' : '~0.004 OCT',
            simulation_ok: directAttempt >= 2,
            simulation_output: directAttempt >= 2 ? 'ok' : 'retry me'
          }
        };
      },
      executePreparedWalletTx: async (_w, prep) => ((directSigned = prep), { ok: true, tx_hash: 'tx_direct_1' }),
      getStatus: async () => ({ circle_id: cid, address: octW.address, balance: '10', encrypted_status: 'zero' }),
      listContexts: async () => ({ contexts: [] }),
      listHandoffs: async () => ({ handoffs: [] }),
      listSecrets: async () => ({ secrets: [] }),
      primaryOctraWalletMeta: () => directApp.wallets[0]
    },
    open() {},
    draw() {},
    notify() {},
    busy() {},
    info: async () => null,
    pick: async () => 'recheck',
    confirm: async () => true
  });
  await directActions.submit(`/send ${cid} 1`);
  assert.equal(directAttempt, 2, 'direct send must recheck failed simulation');
  assert.equal(directSigned?.estimated_fee, '~0.004 OCT', 'direct send must execute refreshed prepared tx');

  const octSrv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      const { method } = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const reply =
        method === 'octra_balance'
          ? { balance: '10', balance_raw: '10000000' }
          : method === 'octra_runtimeVersion'
            ? { tx_signing: { mode: 'opening' } }
            : method === 'octra_recommendedFee'
              ? { minimum: '5000', recommended: '5000' }
              : {};
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: reply }));
    });
  });
  await new Promise(resolve => octSrv.listen(0, '127.0.0.1', resolve));
  t.after(() => octSrv.close());
  const octUrl = `http://127.0.0.1:${octSrv.address().port}/rpc`;
  const octProp = await prepareChainTxProposal({
    walletMeta: { chain: 'octra', address: octW.address, rpc_url: octUrl },
    to: cid,
    amount: '1',
    ou: '5000000'
  });
  assert.equal(octProp.ou, '5000000');
  assert.equal(octProp.simulation_ok, true);

  const dashaAddr = generateWallet().address;
  let reviewed = null;
  let execSent = null;
  await runOwnerPrivacyExec({
    req: { op: 'stealth', amount: '1', to: 'dasha' },
    opts: {},
    callOp: async (op, params) => {
      if (op === 'status') return { address: octW.address, balance: '10', network: 'mainnet', rpc_url: octUrl, circle_id: cid };
      if (op === 'encrypted_balance') return { ok: true, encrypted_balance: '5', has_pvac_pubkey: true };
      if (op === 'wallet_list') return { wallets: [] };
      if (op === 'circle_view' && params.method === 'get_vault' && params.params[0] === 'dasha')
        return { exists: true, addr: dashaAddr, handle: 'dasha' };
      return {};
    },
    session: async (_op, params) => ((execSent = params), { ok: true, tx_hash: 'priv_stealth_1' }),
    review: async payload => {
      reviewed = payload;
    }
  });
  assert.equal(reviewed?.prepared?.to, dashaAddr, 'interactive review must show resolved stealth address');
  assert.match(reviewed?.prepared?.recipient_resolved || '', /dasha -> /);
  assert.equal(reviewed?.prepared?.estimated_fee, '~0.005 OCT (5000 OU)');
  assert.equal(execSent?.to, dashaAddr);

  mockPinnedHttp(t, async (_url, init) => {
    const { method } = JSON.parse(String(init?.body || '{}'));
    if (method === 'eth_chainId') return { ok: true, json: async () => ({ result: '0x1' }) };
    if (method === 'eth_getTransactionCount') return { ok: true, json: async () => ({ result: '0x4' }) };
    if (method === 'eth_gasPrice') return { ok: true, json: async () => ({ result: '0x3b9aca00' }) };
    if (method === 'eth_call') return { ok: true, json: async () => ({ result: '0x' }) };
    return { ok: true, json: async () => ({ result: '0x0' }) };
  });
  const evmProp = await prepareChainTxProposal({
    walletMeta: { chain: 'evm', address: evmAddr, rpc_url: 'https://eth.offline.invalid/rpc' },
    to: evmTo,
    amount: '0.1',
    gasLimit: '21000',
    maxFeeWei: '12345678901',
    maxPriorityWei: '1234567891'
  });
  assert.equal(evmProp.max_fee_wei, '12345678901', 'EVM prepareChainTxProposal must preserve exact maxFeeWei');
  assert.equal(evmProp.max_priority_fee_wei, '1234567891', 'EVM prepareChainTxProposal must preserve exact maxPriorityWei');
  assert.equal(evmProp.gas_limit, '21000');
  assert.equal(evmProp.estimated_fee, '0.000259259256921 ETH');

  const recipientXPub = ed25519PubToX25519(Buffer.from(octW.public_key, 'base64'));
  const mkOut = (id, rawAmt, blindHex, commitment, forgedRaw = false) => {
    const eph = generateEphemeralX25519();
    const shared = stealthSharedSecret(eph.xSk32, recipientXPub);
    let encAmount;
    if (forgedRaw) {
      const buf = Buffer.alloc(40);
      buf.writeBigUInt64LE(BigInt(rawAmt), 0);
      Buffer.from(blindHex, 'hex').copy(buf, 8);
      const nonce = crypto.randomBytes(12);
      encAmount = Buffer.concat([nonce, sealGcm(shared, nonce, buf)]).toString('base64');
    } else {
      encAmount = encryptStealthAmount(shared, rawAmt, Buffer.from(blindHex, 'hex'));
    }
    return {
      id,
      epoch: 100,
      sender: 'octSender',
      eph_pub: eph.xPub32.toString('base64'),
      stealth_tag: computeStealthTag(shared),
      enc_amount: encAmount,
      amount_commitment: commitment,
      claimed: 0
    };
  };
  const overMaxOut = mkOut(504, '1000000000000001', '33'.repeat(32), 'cm_over', true);
  const rangeErrOut = mkOut(505, '1000000', '44'.repeat(32), 'cm_range');
  const validOut = mkOut(506, '2000000', '55'.repeat(32), 'cm_ok');
  const claimRpc = {
    async call(method) {
      if (method === 'octra_pvacStatus') return { result: { payment_rules: { first_output: '463' } } };
      if (method === 'octra_stealthOutputsPage')
        return { result: { outputs: [overMaxOut, rangeErrOut, validOut], has_more: false } };
      return { result: {} };
    }
  };
  const claimCtx = {
    checkAborted() {},
    requireEngine: e => e,
    readProofPolicy: async () => 3,
    loadEncryptedState: async () => ({ cipher_present: false, base_layers: 0 }),
    ensureKeyReady: async () => ({
      remotePubkey: '',
      keySwitchTx: null,
      refreshedEnc: { cipher_present: false, base_layers: 0 }
    }),
    assertProofPolicyUnchanged: async () => {},
    assertTxOk: r => r,
    attachKeySwitch: err => err,
    proveReq: () => ({}),
    PVAC_PROOF_KIND: { AMOUNT: 1 }
  };
  const claimEngine = {
    pedersenCommit: async (_amt, blind) => {
      if (blind === '44'.repeat(32)) throw new ValidationError('malformed stealth envelope');
      return { commitment_b64: 'cm_ok' };
    },
    encryptCipher: async () => ({ cipher_str: 'c1', commit_ct_b64: 'cm1' }),
    proveAmount: async () => ({ proof_str: 'p1' })
  };
  const claimSigner = {
    address: octW.address,
    privB64: octW.private_key,
    submit: async () => ({ ok: true, tx_hash: 'claim_tx_506', epoch: 102 })
  };
  const batchRes = await executeClaim(claimCtx, { rpc: claimRpc, signer: claimSigner, pvacEngine: claimEngine, outputId: 0 });
  assert.deepEqual(
    batchRes.claimed.map(x => x.id),
    [506]
  );
  assert.equal(batchRes.skipped.length, 2);
  assert.equal(batchRes.skipped[0].id, 504);
  assert.match(batchRes.skipped[0].reason, /MAX|PVAC balance limit/i);
  assert.equal(batchRes.skipped[1].id, 505);
  assert.match(batchRes.skipped[1].reason, /malformed stealth envelope/i);
  await assert.rejects(
    () => executeClaim(claimCtx, { rpc: claimRpc, signer: claimSigner, pvacEngine: claimEngine, outputId: 504 }),
    /PVAC balance limit/
  );
  await assert.rejects(
    () => executeClaim(claimCtx, { rpc: claimRpc, signer: claimSigner, pvacEngine: claimEngine, outputId: 505 }),
    /malformed stealth envelope/
  );

  let okErr = null;
  try {
    assertOk(
      { ok: false, state: 'failed', error: { code: 105, message: 'rejected', data: 'duplicate nonce in pool' } },
      'deploy'
    );
  } catch (err) {
    okErr = err;
  }
  assert.equal(okErr?.rpc_data, 'duplicate nonce in pool');
  const dir = withTempHome(t, 'octra-polish-');
  const pw = 'polish-passphrase-123456';
  const { client, workspace_id: wid } = await LocalWorkspaceClient.create({
    workspaceName: 'Polish Test',
    handle: 'owner',
    password: pw,
    network: 'devnet',
    stateDir: dir
  });
  const gradBefore = { broadcast_count: 1, circle_id: cid, steps: { deploy: { status: 'starting' } } };
  const keptGrad = rollbackFailedDeploy(wid, dir, gradBefore, { hadConfirmed: false, prevBroadcastCount: 0, depErr: okErr });
  assert.equal(keptGrad.broadcast_count, 1, 'rpc_data containing duplicate/nonce must block deploy journal rollback');

  const sock = path.join(dir, 'ping.sock');
  const ownerTok = 'owner-ping-' + 'b'.repeat(32);
  const daemon = await spawnSessionDaemon(client, { cliPath: CLI_PATH, ttlSec: 120, sock, ownerToken: ownerTok });
  t.after(() => lockSession(sock, () => ownerTok).catch(err => process.emitWarning('ping test cleanup: ' + err.message)));
  const ownerProp = await sessionCall(
    'wallet_propose_privacy',
    { session_id: daemon.session_id, owner_token: ownerTok, op: 'encrypt', amount: '1' },
    sock
  );
  assert.equal(ownerProp.ok, true);
  const agentProp = await sessionCall(
    'wallet_propose_privacy',
    { session_id: daemon.session_id, callerScope: 'cloud', agent: 'claude', op: 'encrypt', amount: '1' },
    sock
  );
  assert.equal(agentProp.ok, true);
  const nonOwnerPing = await sessionCall('ping', { passive: true }, sock);
  const ownerPing = await sessionCall('ping', { passive: true, owner_token: ownerTok, session_id: daemon.session_id }, sock);
  assert.equal(nonOwnerPing.pending_approvals, 1, 'non-owner ping must hide owner_originated privacy proposals');
  assert.equal(ownerPing.pending_approvals, 2, 'owner ping must count all pending proposals');
});

test('0.9.0 polish #4-#9 (Codex UX blockers + peer handles + Codex MCP env): backup Esc/cutover zero-ENOENT, local r refresh stale clear, long wallet names & dust units & demo sample, /todo local wording, peer chat sync, and Codex MCP env args', async t => {
  const tm = theme({ NO_COLOR: '1' }, true, true);
  const octW = generateWallet();
  const cid = generateWallet().address;

  let escQuit = null;
  await openCircleBackupBriefing({
    getBackupJob: () => ({ status: 'complete', circleId: cid, recoveryFile: '/tmp/rec.octra.json' }),
    pick: async () => {
      throw cancelled;
    },
    quit: arg => (escQuit = arg)
  });
  assert.deepEqual(escQuit, { mainScreen: true }, 'Esc on backup-complete modal must exit to workspaces');

  let cutoverPrompted = 0;
  let diskReadAttempted = false;
  const notices = [];
  const archivedApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: 'local:' + 'a'.repeat(32),
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  archivedApp.backupJob = { status: 'complete', circleId: cid, recoveryFile: '/tmp/rec.octra.json' };
  archivedApp.backupNeedsCutover = true;
  const archivedActions = createActions(archivedApp, {
    client: {
      workspaceMode: 'local',
      workspaceId: archivedApp.workspaceId,
      getStatus: async () => {
        diskReadAttempted = true;
        throw Object.assign(new RpcError('ENOENT'), { code: 'ENOENT' });
      },
      listContexts: async () => ((diskReadAttempted = true), { contexts: [] }),
      listHandoffs: async () => ((diskReadAttempted = true), { handoffs: [] }),
      listSecrets: async () => ((diskReadAttempted = true), { secrets: [] })
    },
    open() {},
    draw() {},
    busy() {},
    notify: (txt, err) => notices.push({ txt, err: Boolean(err) }),
    promptBackupCutover: async () => ((cutoverPrompted += 1), true)
  });
  await archivedActions.refresh(false, false);
  assert.equal(diskReadAttempted, false, 'archived local store must not be read on background refresh');
  assert.ok(notices.some(n => /backup verified\. open your encrypted circle or exit to workspaces/i.test(n.txt)));
  await archivedActions.refresh(true, false);
  await archivedActions.submit('/balances');
  await archivedActions.activate();
  await archivedActions.newItem('memory');
  assert.equal(diskReadAttempted, false, 'archived local store must never hit ENOENT');
  assert.equal(cutoverPrompted, 4, 'r, /balances, activate, and newItem must all open cutover modal');

  const localRefreshApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: 'local:' + 'b'.repeat(32),
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  localRefreshApp.status = {
    workspace_mode: 'local',
    workspace_id: localRefreshApp.workspaceId,
    network: 'mainnet',
    address: octW.address,
    balance: '12.345678',
    encrypted_status: 'local_offline'
  };
  setWalletCache(localRefreshApp, localRefreshApp.balances, localRefreshApp.wallets[0], { balance: '12.345678', unit: 'OCT' });
  let rpcOffline = true;
  const rNotices = [];
  const localRefreshActions = createActions(localRefreshApp, {
    client: {
      workspaceMode: 'local',
      workspaceId: localRefreshApp.workspaceId,
      network: 'mainnet',
      signer: { address: octW.address },
      primaryOctraWalletMeta: () => localRefreshApp.wallets[0],
      getStatus: async () => ({
        workspace_mode: 'local',
        workspace_id: localRefreshApp.workspaceId,
        network: 'mainnet',
        address: octW.address,
        balance: null,
        encrypted_status: 'local_offline'
      }),
      listContexts: async () => ({ contexts: [] }),
      listHandoffs: async () => ({ handoffs: [] }),
      listSecrets: async () => ({ secrets: [] }),
      getWalletBalance: async () => {
        if (rpcOffline) throw new RpcError('RPC offline');
        return { balance: '14.5', unit: 'OCT' };
      }
    },
    open() {},
    draw() {},
    busy() {},
    notify: (txt, err) => rNotices.push({ txt, err: Boolean(err) })
  });
  await localRefreshActions.refresh(true, false);
  assert.equal(localRefreshApp.status.balance, null, 'r refresh on failed RPC must clear stale primary OCT');
  assert.match(localRefreshApp.status.balance_error || '', /RPC offline/);
  assert.equal(rNotices.at(-1)?.err, true, 'r refresh must report balance failure instead of workspace refreshed');
  assert.match(rNotices.at(-1)?.txt || '', /balance check failed: RPC offline/);
  assert.ok(frame(localRefreshApp, tm, 140, 30).map(plain).join('\n').includes('OCT unavailable'));
  await localRefreshActions.refresh(false, false);
  assert.equal(localRefreshApp.status.balance, null, 'subsequent background refresh must not resurrect stale balance');
  rpcOffline = false;
  await localRefreshActions.refresh(true, false);
  assert.equal(localRefreshApp.status.balance, '14.5');
  assert.equal(localRefreshApp.status.balance_error, undefined);
  assert.equal(localRefreshApp.errors.status, undefined);
  assert.ok(!/balance check failed/i.test(rNotices.at(-1)?.txt || ''));

  const dustApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: 'local:' + 'c'.repeat(32),
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: octW.address, is_primary: true, has_signer: true }
  });
  dustApp.loading = false;
  dustApp.status = { address: octW.address, balance: '1.5', encrypted_status: 'local_offline' };
  const deskA = { name: 'custody-desk-a', chain: 'evm', address: '0x1111111111111111111111111111111111111111', has_signer: true };
  const deskB = {
    name: 'custody-desk-b',
    chain: 'base',
    address: '0x2222222222222222222222222222222222222222',
    has_signer: true
  };
  dustApp.wallets.push(deskA, deskB);
  setWalletCache(dustApp, dustApp.balances, deskA, { balance: '0.000000000000000001', unit: 'ETH' });
  setWalletCache(dustApp, dustApp.balances, deskB, { balance: '0.000000000000000001', unit: 'ETH' });
  for (const tab of ['home', 'wallets']) {
    dustApp.tab = tab;
    for (const [w, h] of [
      [80, 24],
      [120, 40],
      [160, 48]
    ]) {
      const rendered = frame(dustApp, tm, w, h).map(plain).join('\n');
      assert.ok(rendered.includes('<0.000001 ETH'), `${tab} at ${w}x${h} must keep ETH unit on dust balance:\n${rendered}`);
      assert.ok(!/<0\.000001(?! ETH)/.test(rendered), `${tab} at ${w}x${h} must never strip unit from <0.000001:\n${rendered}`);
      assert.ok(
        rendered.includes('-a') && rendered.includes('-b'),
        `${tab} at ${w}x${h} must preserve -a/-b via middle truncation:\n${rendered}`
      );
      assert.ok(/\beth\b|ethereum mainnet/i.test(rendered), `${tab} at ${w}x${h} must show EVM network label:\n${rendered}`);
      assert.ok(/\bbase\b/i.test(rendered), `${tab} at ${w}x${h} must show Base network label:\n${rendered}`);
    }
  }
  const demoCompact = frame(demoWorkspace(), tm, 80, 24).map(plain).join('\n');
  assert.ok(demoCompact.includes('38.24 OCT (sample)'), `compact demo Home must keep (sample):\n${demoCompact}`);
  assert.ok(demoCompact.includes('0.425 ETH (sample)'), `compact demo Home must keep Studio (sample):\n${demoCompact}`);
  assert.ok(demoCompact.includes('oct-dev'), `compact demo Home must show oct-dev network tag:\n${demoCompact}`);

  withTempHome(t, 'octra-peer-');
  const localCli = {
    workspaceMode: 'local',
    workspaceId: 'local:' + 'd'.repeat(32),
    handle: 'alex',
    getContext: async () => null
  };
  const todoPlan = await planEntry(localCli, { kind: 'todo', text: 'review local notes' });
  assert.equal(todoPlan.visibility, 'you and @local only (this device)');
  const findingPlan = await planEntry(localCli, { kind: 'finding', text: 'local finding' });
  assert.equal(findingPlan.visibility, 'connected agents on this device');
  const hfMd = '---\nfrom: alex\nto: local\ntopic: "Private check"\ndate: 2027-01-02\n---\nTask body';
  assert.equal(previewHandoff(hfMd, { workspaceMode: 'local', private: true }).audience, 'you and @local only (this device)');
  assert.equal(
    previewHandoff(hfMd.replace('to: local', 'to: codex'), { workspaceMode: 'local' }).audience,
    'connected agents on this device'
  );

  const peerWire = makeSyncMessage({ role: 'user', from: 'dasha', to: 'codex', text: 'check **quorum** now' });
  assert.equal(peerWire.from, 'dasha');
  const peerEntry = feedEntryFromSyncMessage(peerWire, { selfHandle: 'alex', remote: true });
  assert.equal(peerEntry.kind, 'peer:dasha / codex');
  const ownEntry = feedEntryFromSyncMessage(makeSyncMessage({ role: 'user', from: 'alex', to: 'codex', text: 'my prompt' }), {
    selfHandle: 'alex',
    remote: true
  });
  assert.equal(ownEntry.kind, 'you / codex');
  const legacyEntry = feedEntryFromSyncMessage(
    makeSyncMessage({ role: 'user', from: 'owner', to: 'codex', text: 'legacy prompt' }),
    { selfHandle: 'alex', remote: true }
  );
  assert.equal(legacyEntry.kind, 'you / codex');
  assert.deepEqual(chatAuthor('peer:dasha / codex'), { self: false, peer: 'dasha', label: '@codex', agent: 'codex' });
  assert.equal(agentReplies([peerEntry]).length, 0, 'peer user messages must not be treated as agent replies');
  const chatLines = conversationRows([peerEntry, { kind: 'codex', text: '**verified**' }], tm, 80)
    .map(plain)
    .join('\n');
  assert.ok(chatLines.includes('dasha → @codex'), `peer chat must render dasha → @codex:\n${chatLines}`);
  assert.ok(chatLines.includes('check **quorum** now'), 'peer user message must stay plain user text, not agent markdown');
  assert.ok(chatLines.includes('verified') && !chatLines.includes('**verified**'), 'agent reply must render markdown bold');
  saveChatHistory('local:' + 'e'.repeat(32), [peerEntry]);
  assert.equal(loadChatHistory('local:' + 'e'.repeat(32))[0]?.kind, 'peer:dasha / codex');
  assert.ok(formatRecentChatBlock([peerEntry]).startsWith('[peer:dasha / codex]\ncheck **quorum** now'));

  const baseArgs = codexMcpOverrideArgs('/tmp/cli/cloud.js', '/opt/node');
  assert.equal(baseArgs.length, 4);
  const envArgs = codexMcpOverrideArgs('/tmp/cli/cloud.js', '/opt/node', {
    OCTRA_HOME: '/tmp/custom home',
    OCTRA_SOCK: '/tmp/custom home/session.sock',
    OCTRA_CLOUD_SOCK: '/tmp/custom home/session.sock',
    OCTRA_WORKSPACE: 'local:' + 'f'.repeat(32),
    OCTRA_CIRCLE: cid
  });
  assert.ok(envArgs.includes('mcp_servers.octra.env.OCTRA_HOME="/tmp/custom home"'));
  assert.ok(envArgs.includes('mcp_servers.octra.env.OCTRA_SOCK="/tmp/custom home/session.sock"'));
  assert.ok(envArgs.includes('mcp_servers.octra.env.OCTRA_CLOUD_SOCK="/tmp/custom home/session.sock"'));
  assert.ok(envArgs.includes(`mcp_servers.octra.env.OCTRA_WORKSPACE=${JSON.stringify('local:' + 'f'.repeat(32))}`));
  assert.ok(envArgs.includes(`mcp_servers.octra.env.OCTRA_CIRCLE=${JSON.stringify(cid)}`));
});
