import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { installFastOfflineScrypt } from './mock-scrypt.js';
installFastOfflineScrypt();
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TEST_V060_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v060-suite-'));
process.env.OCTRA_HOME = TEST_V060_HOME;
process.env.OCTRA_CLOUD_HOME = TEST_V060_HOME;
process.on('exit', () => {
  try {
    fs.rmSync(TEST_V060_HOME, { recursive: true, force: true });
  } catch (err) {
    if (err?.code !== 'ENOENT') process.emitWarning(err);
  }
});
import {
  adapterAccessPolicy,
  checkDispatchAccess,
  createIsolatedEmptyCwd,
  describeAccessScope,
  isSensitiveRootDir,
  normalizeFolderGrant
} from '../lib/access.js';
import { createActions } from '../lib/actions.js';
import { launchAgent } from '../lib/agents.js';
import { chatPreview } from '../lib/chat.js';
import { AgentCloudClient } from '../lib/client.js';
import { createVaultV2, generateWallet, sha256Hex } from '../lib/crypto.js';
import {
  buildRecoveryRecord,
  copySingleFieldToClipboard,
  defaultRecoveryPath,
  parseRecoveryFile,
  readRecoveryFile,
  RECOVERY_FILE_SCHEMA,
  verifyRecoveryRestore,
  writeRecoveryFile
} from '../lib/recovery.js';
import {
  extractDoneWhen,
  jobLifecycleLabel,
  parseLatestDecision,
  parseWorkspaceCharter,
  resumeSummaryFields,
  summarizeResumeWork
} from '../lib/resume.js';
import { checkLocalRunnerStatus } from '../lib/routines.js';
import { resolvePrivacyForNetwork, Signer } from '../lib/rpc.js';
import {
  isEphemeralChat,
  loadChatHistory,
  loadHandoffReviews,
  loadLocalConfig,
  saveChatHistory,
  saveHandoffReview,
  setEphemeralChat
} from '../lib/session.js';
import {
  clearSetupState,
  defaultSetupSteps,
  estimateSetupFees,
  loadSetupState,
  reconcileSetupState,
  saveSetupState
} from '../lib/setup-state.js';
import { demoWorkspace } from '../lib/workspace.js';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dir, '..');
const CLI = path.join(ROOT, 'cli', 'cloud.js');
const WASM = path.join(ROOT, 'dist', 'agent-cloud.wasm');

test('privacy auto-resolution defaults mainnet to public, devnet to scoped, and rejects incompatible explicit mainnet scoped before funding', () => {
  assert.equal(resolvePrivacyForNetwork('', 'mainnet'), 'public');
  assert.equal(resolvePrivacyForNetwork('', 'devnet'), 'scoped');
  assert.equal(resolvePrivacyForNetwork('public', 'devnet', { explicit: true }), 'public');
  assert.equal(resolvePrivacyForNetwork('public', 'mainnet', { explicit: true }), 'public');
  assert.throws(() => resolvePrivacyForNetwork('scoped', 'mainnet', { explicit: true }), /public|downgrade/i);
  assert.throws(() => resolvePrivacyForNetwork('sealed', 'mainnet', { explicit: true }), /public|downgrade/i);

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v060-priv-'));
  try {
    const wPath = path.join(tmp, 'w.json');
    fs.writeFileSync(wPath, JSON.stringify(generateWallet()), { mode: 0o600 });
    const res = spawnSync(
      process.execPath,
      [CLI, 'deploy', '--mainnet', '--privacy', 'scoped', '--wallet', wPath, '--password', 'strong-test-pass-123'],
      { env: { ...process.env, HOME: tmp, OCTRA_HOME: tmp }, encoding: 'utf8', timeout: 5000 }
    );
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /public|downgrade/i);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('setup state reconciliation prevents double deploy on unknown receipt and resumes cleanly across steps', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v060-setup-'));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = tmp;
  try {
    const wallet = generateWallet();
    const circleId = 'oct' + '7'.repeat(44);
    const state = saveSetupState('mainnet', {
      network: 'mainnet',
      rpc_url: 'https://offline.invalid',
      privacy_class: 'public',
      cloud_name: 'prod',
      handle: 'owner',
      wallet,
      circle_id: circleId,
      steps: { ...defaultSetupSteps(), deploy: { status: 'submitted', tx_hash: 'aa'.repeat(32), circle_id: circleId } }
    });
    assert.equal(loadSetupState('mainnet').wallet.address, wallet.address);

    let deployConfirmed = false;
    let initConfirmed = false;
    let keysConfirmed = false;
    let vaultConfirmed = false;

    const fakeRpc = {
      async call(method) {
        if (method === 'octra_balance') return { result: { balance_raw: '5000000' } };
        if (method === 'octra_transaction') {
          return { result: { status: deployConfirmed ? 'confirmed' : 'pending' } };
        }
        return { result: null };
      },
      async circleInfo() {
        return deployConfirmed ? { circle_id: circleId, privacy_class: 'public' } : null;
      },
      async viewJson(_cid, method) {
        if (method === 'get_meta') return { initialized: initConfirmed };
        if (method === 'get_epoch_keys') return { member_wraps: keysConfirmed ? [{ wrap: 'W1:ok' }] : [] };
        if (method === 'get_vault') return { exists: vaultConfirmed };
        return null;
      },
      async resolveFee(op, fallback) {
        return fallback;
      }
    };
    const signer = new Signer(fakeRpc, wallet);

    const r1 = await reconcileSetupState({ rpc: fakeRpc, signer, state });
    assert.equal(r1.action, 'wait_receipt');
    assert.equal(r1.pending_step, 'deploy');

    deployConfirmed = true;
    const r2 = await reconcileSetupState({ rpc: fakeRpc, signer, state: r1.state });
    assert.equal(r2.action, 'continue');
    assert.equal(r2.confirmed_count, 1);

    initConfirmed = true;
    keysConfirmed = true;
    vaultConfirmed = true;
    const r3 = await reconcileSetupState({ rpc: fakeRpc, signer, state: r2.state });
    assert.equal(r3.action, 'ready');
    assert.equal(r3.confirmed_count, 4);

    const fees = await estimateSetupFees(fakeRpc, WASM);
    assert.ok(BigInt(fees.required_total_raw) > 0n);
    assert.ok(BigInt(fees.starter_total_raw) > 0n);

    clearSetupState('mainnet');
    assert.equal(loadSetupState('mainnet'), null);
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('recovery file never stores plaintext password or private key and verifies read-only restore on public and scoped Circles', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v060-rec-'));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = tmp;
  try {
    const wallet = generateWallet();
    const password = 'correct-horse-battery-staple-99';
    const vaultV2 = createVaultV2(wallet, password);
    const circleId = 'oct' + '4'.repeat(44);

    for (const privacyClass of ['public', 'scoped']) {
      const rec = buildRecoveryRecord({
        network: privacyClass === 'public' ? 'mainnet' : 'devnet',
        circleId,
        handle: 'owner',
        owner: wallet.address,
        privacyClass,
        vaultV2
      });
      assert.equal(rec.schema, RECOVERY_FILE_SCHEMA);
      const out = writeRecoveryFile(defaultRecoveryPath(rec.network, circleId), rec);
      const rawText = fs.readFileSync(out, 'utf8');
      assert.doesNotMatch(rawText, new RegExp(password));
      assert.ok(wallet.private_key && wallet.private_key.length >= 32);
      assert.equal(rawText.includes(wallet.private_key), false);
      assert.equal(rawText.includes(wallet.private_key.slice(0, 16)), false);
      const parsed = readRecoveryFile(out);
      assert.equal(parsed.circle_id, circleId);
      assert.equal(parsed.vault_v2, vaultV2);
      assert.throws(() => parseRecoveryFile('{"schema":"bad"}'), /recovery/i);

      t.mock.method(AgentCloudClient, 'unlock', async ({ circleId: cid, password: pw, vaultV2: vv, network: net }) => {
        if (pw !== password) throw new Error('wrong password');
        assert.equal(cid, circleId);
        assert.equal(vv, vaultV2);
        return {
          circleId: cid,
          network: net,
          handle: 'owner',
          privacyClass,
          keyEpoch: 1,
          signer: { address: wallet.address },
          async getStatus() {
            return { info: { name: 'Recovered' }, meta: { owner: wallet.address, key_epoch: 1 } };
          }
        };
      });

      const verified = await verifyRecoveryRestore({ recovery: parsed, password });
      assert.equal(verified.ok, true);
      assert.equal(verified.owner, wallet.address);
      assert.equal(verified.privacy_class, privacyClass);
      assert.equal(loadLocalConfig().circle_id, undefined);
      await assert.rejects(
        () => verifyRecoveryRestore({ recovery: parsed, password: 'wrong-password-1234' }),
        /wrong.*password/i
      );
    }

    assert.equal(copySingleFieldToClipboard('line1\nline2').ok, false);
    assert.equal(copySingleFieldToClipboard('').ok, false);
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Circle-only sandbox blocks unsupported adapters before dispatch and /dir enforces 1-turn read-only default with auto-detach', async () => {
  assert.equal(adapterAccessPolicy('claude').circleOnlySupported, true);
  assert.equal(adapterAccessPolicy('local').circleOnlySupported, true);
  assert.equal(adapterAccessPolicy('codex').circleOnlySupported, false);
  assert.equal(adapterAccessPolicy('agy').circleOnlySupported, false);
  assert.equal(adapterAccessPolicy('kimi').circleOnlySupported, false);
  assert.equal(adapterAccessPolicy('mycli', [{ id: 'mycli', type: 'cli' }]).circleOnlySupported, false);
  assert.equal(adapterAccessPolicy('myapi', [{ id: 'myapi', type: 'openai' }]).circleOnlySupported, true);

  assert.equal(checkDispatchAccess({ agentId: 'claude' }).mode, 'circle-only');
  assert.equal(checkDispatchAccess({ agentId: 'codex' }).ok, false);
  assert.equal(checkDispatchAccess({ agentId: 'codex' }).code, 'CIRCLE_ONLY_UNSUPPORTED');
  assert.equal(checkDispatchAccess({ agentId: 'codex', allowUnrestricted: true }).mode, 'unrestricted');
  assert.equal(describeAccessScope({ agentId: 'claude' }), 'circle only');
  assert.equal(describeAccessScope({ agentId: 'codex' }), 'circle-only unverified');
  assert.equal(isSensitiveRootDir(os.homedir()), true);
  assert.equal(isSensitiveRootDir('/'), true);
  assert.equal(normalizeFolderGrant(''), null);
  assert.throws(() => normalizeFolderGrant({ path: '' }), /folder path required/);
  assert.throws(() => normalizeFolderGrant({ path: '   ' }), /folder path required/);

  let circleReadCalled = false;
  await assert.rejects(
    launchAgent('codex', {
      client: {
        circleId: 'oct' + '1'.repeat(44),
        listContexts() {
          circleReadCalled = true;
          return { contexts: [] };
        }
      },
      prompt: 'hi',
      printMode: true
    }),
    err => err.code === 'CIRCLE_ONLY_UNSUPPORTED'
  );
  assert.equal(circleReadCalled, false);

  const iso = createIsolatedEmptyCwd();
  assert.equal(fs.readdirSync(iso.dir).length, 0);
  iso.cleanup();
  assert.equal(fs.existsSync(iso.dir), false);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v060-dir-'));
  try {
    const grant = normalizeFolderGrant({ path: tmpDir, mode: 'read', turns: 1, agent: 'claude' });
    assert.equal(checkDispatchAccess({ agentId: 'claude', folderGrant: grant }).mode, 'folder-read');
    assert.equal(checkDispatchAccess({ agentId: 'codex', folderGrant: grant }).ok, false);

    const app = demoWorkspace();
    app.demo = false;
    app.activeAgent = 'claude';
    const feedItems = [];
    const notices = [];
    const seenArgs = [];
    const actions = createActions(app, {
      client: { circleId: 'oct' + '2'.repeat(44) },
      feed(kind, text, meta) {
        const e = { kind, text, ...(meta || {}) };
        feedItems.push(e);
        app.feed.push(e);
      },
      open() {},
      draw() {},
      notify(msg) {
        notices.push(msg);
      },
      busy() {},
      pick: async () => ({ mode: 'read', turns: 1 }),
      ask: async () => tmpDir,
      confirm: async () => true,
      launch: async (id, opts) => {
        seenArgs.push({ id, opts });
        return { code: 0, stdout: 'Read README from folder.' };
      }
    });

    await actions.submit('/dir ' + tmpDir);
    assert.equal(app.folderGrant.path, path.resolve(tmpDir));
    assert.equal(app.folderGrant.mode, 'read');
    assert.equal(app.folderGrant.remainingTurns, 1);

    await actions.submit('summarize files');
    await new Promise(r => setTimeout(r, 20));
    assert.equal(seenArgs[0].opts.folderGrant.path, path.resolve(tmpDir));
    assert.equal(feedItems.at(-1).fileDerived, true);
    assert.equal(app.folderGrant, null);

    await actions.submit('/dir ' + tmpDir);
    assert.ok(app.folderGrant);
    await actions.submit('@codex');
    assert.equal(app.folderGrant, null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Make handoff uses single selected excerpt, defaults review to Back, avoids duplicate on launch error, and supports Resume work & personal review', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v060-handoff-'));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = tmp;
  try {
    const app = demoWorkspace();
    app.demo = false;
    app.activeAgent = 'claude';
    const circleId = 'oct' + '5'.repeat(44);
    app.feed = [
      { kind: 'you / claude code', text: 'unrelated turn 1' },
      { kind: 'claude code', text: 'unrelated reply 1' },
      { kind: 'you / claude code', text: 'Design a tip jar Circle' },
      { kind: 'claude code', text: 'Anyone can tip; only owner can withdraw.' }
    ];

    const createdHandoffs = [];
    const pickCalls = [];
    let launchCount = 0;

    const makeAnswers = [null, 'claude', true, '', 'high', 'run', 'open'];
    let pickStep = 0;
    const actions = createActions(app, {
      client: {
        circleId,
        signer: { address: app.wallets[0].address },
        async createHandoff(params) {
          const hid = 50 + createdHandoffs.length;
          const rec = {
            hid,
            ...params,
            from_agent: params.fromAgent,
            to_agent: params.toAgent,
            status: 'open',
            ctx_slots: params.ctxSlot ? [params.ctxSlot] : []
          };
          createdHandoffs.push(rec);
          app.handoffs.unshift(rec);
          return { hid };
        },
        async getStatus() {
          return app.status;
        },
        rpc: {
          _authCircles: new Set(),
          async viewJson() {
            return { initialized: true, owner: app.wallets[0].address, shard_index: 1, kv_bytes: 0, read_only: false };
          },
          async circleInfo() {
            return {
              privacy_class: 'public',
              browser_mode: 'gateway_allowed',
              resource_mode: 'public_resources',
              limits: { max_stable_bytes: '33554432' }
            };
          }
        },
        async listContexts() {
          return { contexts: app.memory };
        },
        async getContext(slot) {
          return app.memory.find(n => n.slot === slot) || null;
        },
        async listHandoffs() {
          return { handoffs: app.handoffs };
        },
        async listSecrets() {
          return { secrets: [] };
        },
        async getHandoff(hid) {
          return app.handoffs.find(h => h.hid === hid);
        },
        async putContext(spec) {
          const old = app.memory.find(n => n.slot === spec.slot);
          const sha256 = sha256Hex(spec.body);
          if (old) Object.assign(old, spec, { rev: (old.rev || 1) + 1, sha256 });
          else app.memory.push({ cid: 99, ...spec, rev: 1, sha256 });
          return { ok: true, cid: 99, rev: (old?.rev || 0) + 1, blob_ids: [] };
        },
        primaryOctraWalletMeta() {
          return app.wallets[0];
        }
      },
      feed() {},
      open(tab) {
        app.tab = tab;
      },
      draw() {},
      notify() {},
      busy() {},
      ask: async (title, _hint, opts) => {
        if (title.includes('done when')) return 'Withdrawal test passes for owner and fails for stranger.';
        if (title.includes('review note')) return 'Verified tests locally';
        return opts?.value || 'Test tip jar withdrawal';
      },
      confirm: async () => true,
      pick: async (title, options, desc, initial) => {
        pickCalls.push({ title, options, desc, initial });
        if (title === 'review handoff before saving') {
          assert.equal(initial, 0);
          assert.equal(options[0].value, 'back');
        }
        const ans = makeAnswers[pickStep++];
        return ans === null ? options[0].value : ans;
      },
      launch: async () => {
        launchCount++;
        throw new Error('simulated launcher failure');
      }
    });

    await actions.submit('/make');
    await new Promise(r => setTimeout(r, 10));
    assert.equal(createdHandoffs.length, 1);
    assert.match(createdHandoffs[0].body, /Anyone can tip; only owner can withdraw/);
    assert.doesNotMatch(createdHandoffs[0].body, /unrelated turn 1/);
    assert.match(createdHandoffs[0].summary, /done when:/);
    assert.equal(extractDoneWhen(createdHandoffs[0]), 'Withdrawal test passes for owner and fails for stranger.');

    await actions.submit('/decision Ship Resume work in 0.6.0');
    const latest = parseLatestDecision(app.memory);
    assert.match(latest.text, /Ship Resume work in 0\.6\.0/);
    assert.equal(parseWorkspaceCharter(app.memory).slot, 'memory/charter');

    const doneJob = app.handoffs.find(h => h.status === 'done');
    assert.equal(jobLifecycleLabel(doneJob, null), 'agent reported done');
    saveHandoffReview(circleId, doneJob.hid, { status: 'reviewed', note: 'Checked tests' });
    const reviews = loadHandoffReviews(circleId);
    assert.equal(jobLifecycleLabel(doneJob, reviews[String(doneJob.hid)]), 'reviewed by you');

    const resume = summarizeResumeWork({
      memory: app.memory,
      handoffs: app.handoffs,
      details: new Map(),
      approvals: app.approvals,
      handoffReviews: reviews
    });
    assert.equal(resume.hasWork, true);
    assert.equal(resume.primaryJob.hid, 12);
    assert.equal(resume.primaryJob.claimerLabel, 'codex');
    assert.match(resume.primaryJob.evidence, /withdrawal authorization/i);
    const fields = resumeSummaryFields(resume);
    assert.ok(fields.some(([k, v]) => k === 'last decision' && v.includes('Ship Resume work in 0.6.0')));
    assert.ok(fields.some(([k, v]) => k === 'claimed by' && v === 'codex'));
    assert.equal(launchCount, 1);
    assert.ok(pickCalls.some(p => p.title.includes('#50') && p.options.some(o => o.value === 'open')));
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Ctrl+G separates goes now vs can fetch later, ephemeral chat stays off disk, and runner status reports honestly', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-v060-misc-'));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = tmp;
  try {
    const app = demoWorkspace();
    app.demo = false;
    app.secrets.push({ name: 'public_rpc_hint', policy: 'agent-readable', rev: 1 });
    app.feed = [{ kind: 'claude code', text: 'Read file X', fileDerived: true, folder: 'myapp' }];
    const preview = chatPreview(app);
    const map = Object.fromEntries(preview.fields);
    assert.match(map['goes now'], /1 message/);
    assert.match(map['goes now'], /memory\/charter/);
    assert.match(map['can fetch later'], /public_rpc_hint/);
    assert.match(map['file warning'], /myapp/);
    assert.match(map['on this device'], /no project folder or shell access/);

    assert.equal(isEphemeralChat(), false);
    setEphemeralChat(true);
    assert.equal(isEphemeralChat(), true);
    const cid = 'oct' + '9'.repeat(44);
    saveChatHistory(cid, [{ kind: 'you', text: 'temp' }]);
    assert.equal(loadChatHistory(cid).length, 1);

    const runner = checkLocalRunnerStatus([{ id: 'uninstalled-job-xyz', enabled: true }]);
    assert.ok(['none', 'unknown', 'local', 'partial'].includes(runner.state));
    assert.ok(typeof runner.label === 'string' && runner.label.length > 0);
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('claude adapter enforces --tools "" in empty isolated cwd for Circle-only and --restricted Read,Glob,Grep for /dir read-only', async () => {
  const tmp = fs.mkdtempSync(path.join('/tmp', 'o6c-'));
  const binDir = path.join(tmp, 'bin');
  const projDir = path.join(tmp, 'proj');
  const logFile = path.join(tmp, 'claude-calls.jsonl');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'secret-note.txt'), 'project file content');

  const fakeClaude = path.join(binDir, 'claude');
  fs.writeFileSync(
    fakeClaude,
    [
      '#!/usr/bin/env node',
      'const fs = require("node:fs");',
      'const args = process.argv.slice(2);',
      'if (args[0] === "auth" && args[1] === "status") { console.log(JSON.stringify({ loggedIn: true, authMethod: "test" })); process.exit(0); }',
      'if (args[0] === "mcp" && args[1] === "get") { console.log("octra"); process.exit(0); }',
      `fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ cwd: process.cwd(), entries: fs.readdirSync(process.cwd()), args }) + "\\n");`,
      'console.log(JSON.stringify({ result: "circle ok", modelUsage: {} }));'
    ].join('\n'),
    { mode: 0o755 }
  );

  const prevPath = process.env.PATH;
  const prevHome = process.env.OCTRA_HOME;
  process.env.PATH = `${binDir}:${prevPath || ''}`;
  process.env.OCTRA_HOME = tmp;
  try {
    const circleId = 'oct' + '6'.repeat(44);
    const fakeClient = {
      circleId,
      network: 'devnet',
      rpcUrl: 'https://offline.invalid',
      handle: 'owner',
      privacyClass: 'scoped',
      signer: { address: 'oct' + '8'.repeat(44) },
      exportSessionState: () => ({
        circleId,
        rpcUrl: 'https://offline.invalid',
        handle: 'owner',
        address: 'oct' + '8'.repeat(44)
      }),
      async getContext() {
        return null;
      },
      async listContexts() {
        return { contexts: [] };
      },
      async listHandoffs() {
        return { handoffs: [] };
      },
      async getHandoff(hid) {
        return {
          hid,
          title: 'Verify tip jar',
          summary: 'Done when: tests pass',
          status: 'open',
          priority: 'high',
          to_agent: 'claude',
          ctx_slots: []
        };
      }
    };

    const r1 = await launchAgent('claude', {
      client: fakeClient,
      prompt: 'check circle',
      printMode: true,
      recentChat: [{ kind: 'claude code', text: 'earlier turn' }]
    });
    assert.equal(r1.code, 0);
    assert.equal(r1.accessMode, 'circle-only');
    assert.equal(fs.existsSync(r1.cwd), false);

    const r2 = await launchAgent('claude', {
      client: fakeClient,
      prompt: 'read project',
      printMode: true,
      folderGrant: normalizeFolderGrant({ path: projDir, mode: 'read', turns: 1, agent: 'claude' })
    });
    assert.equal(r2.code, 0);
    assert.equal(r2.accessMode, 'folder-read');

    const r3 = await launchAgent('claude', {
      client: fakeClient,
      handoffId: 7,
      prompt: 'run handoff #7',
      printMode: true,
      recentChat: [{ kind: 'claude code', text: 'MUST_NOT_APPEND_UNRELATED_CHAT' }]
    });
    assert.equal(r3.code, 0);

    const calls = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map(l => JSON.parse(l));
    assert.equal(calls.length, 3);

    assert.deepEqual(calls[0].entries, []);
    assert.ok(calls[0].args.includes('--tools'));
    assert.equal(calls[0].args[calls[0].args.indexOf('--tools') + 1], '');
    assert.ok(calls[0].args.includes('--strict-mcp-config'));
    assert.ok(calls[0].args.includes('--disable-slash-commands'));

    assert.equal(fs.realpathSync(calls[1].cwd), fs.realpathSync(projDir));
    assert.ok(calls[1].args.includes('--restricted'));
    assert.equal(calls[1].args[calls[1].args.indexOf('--tools') + 1], 'Read,Glob,Grep');

    assert.equal(calls[2].args.join(' ').includes('MUST_NOT_APPEND_UNRELATED_CHAT'), false);
  } finally {
    process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
