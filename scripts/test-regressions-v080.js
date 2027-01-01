import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { receiptNumber } from '../lib/client-contexts.js';
import { AgentCloudClient } from '../lib/client.js';
import { octraTxHash, Signer } from '../lib/rpc-signer.js';
import { signAndBroadcastChainTx } from '../lib/wallets-tx.js';
import { normalizeWallet, sha256Hex } from '../lib/crypto-kdf.js';
import { computeSlotTag, encryptJsonE2E3, recordAad } from '../lib/crypto-e2e.js';
import { writeExclusive } from '../lib/fs-safe.js';
import { isSupportedCircleVersion } from '../lib/agent-names.js';
import { pinnedFetch } from '../lib/ssrf.js';
import { decodeFrameLine, FrameLineReader } from '../lib/wire-protocol.js';
import { startSessionServer } from '../lib/daemon-server.js';
import { runProcess } from '../lib/process-env.js';
import { reconcileSetupState } from '../lib/setup-state.js';
import { parseHandoffMarkdown } from '../lib/handoff-markdown.js';
import { extractDoneWhen } from '../lib/resume.js';
import { defaultRecoveryPath } from '../lib/recovery.js';
import { loadChatHistory, saveChatHistory } from '../lib/session-state.js';
import { clearChatHistory, loadHandoffReviews } from '../lib/session-state.js';
import { rpcEnvelope } from '../lib/wallets-rpc.js';
import { isPrivateOrReservedIp } from '../lib/ssrf.js';
import { customAgentsDir, loadCustomAgents } from '../lib/custom-agents.js';
import { executeTool } from '../lib/mcp.js';
import { fetchJson } from '../lib/wallets-rpc.js';
import { createActions } from '../lib/actions.js';
import { openChatStore } from '../lib/chat-sync-io.js';
import { generateEpochBundle, generateWallet } from '../lib/crypto.js';
import { Rpc } from '../lib/rpc.js';
import { normalizeLocalBaseUrl } from '../lib/ssrf.js';
import { formatOctRaw } from '../lib/networks.js';
import { splitUtf8ByByteBudget } from '../lib/client-base.js';
import { encryptE2E3 } from '../lib/crypto.js';
import { parseIntent } from '../lib/intents-parse.js';
import { validateOpParams } from '../lib/wire-protocol.js';
import { dispatchRpc } from '../lib/daemon-ops.js';
import { validateCommand } from '../cli/parse.js';
import { desktop } from '../lib/desktop.js';
import { createPainter, CURSOR, theme } from '../lib/terminal.js';
import { backToWelcome } from '../lib/portal.js';
import { mockPinnedHttp } from './mock-http.js';
import { readBoundedBuffer } from '../lib/ssrf.js';
import { demoWorkspace } from '../lib/workspace.js';
import { walletOps } from '../lib/actions-wallet-ops.js';
import { scanAllStealthOutputs } from '../lib/octra-privacy.js';
import { AuthError, OctraError, ProtocolError, RpcError, ValidationError } from '../lib/errors.js';

test('v0.8.0 regression: RPC preserves HTTP 5xx/429 RpcError on non-JSON body and skips retrying 4xx', async t => {
  let calls = 0;
  let status = 502;
  let body = '<html>502 Bad Gateway</html>';
  mockPinnedHttp(t, async () => {
    calls++;
    return new Response(body, { status, headers: { 'content-type': 'text/html' } });
  });
  const rpc = new Rpc('https://devnet.octrascan.io/rpc');
  rpc._retryDelayMs = 1;
  await assert.rejects(
    () => rpc.call('node_status', [], 2),
    err => err instanceof RpcError && /HTTP 502/.test(err.message)
  );
  assert.equal(calls, 2);

  calls = 0;
  status = 400;
  body = 'Bad Request';
  await assert.rejects(
    () => rpc.call('node_status', [], 3),
    err => err instanceof RpcError && /HTTP 400/.test(err.message)
  );
  assert.equal(calls, 1);
});

test('v0.8.0 regression: cachedMeta write invalidation drops stale in-flight meta reads', async () => {
  const rpc = new Rpc('https://devnet.octrascan.io/rpc');
  let releaseFirst;
  let reads = 0;
  rpc.viewJson = async () => {
    reads++;
    if (reads === 1) {
      await new Promise(resolve => (releaseFirst = resolve));
      return { kv_entries: 1, kv_bytes: 100 };
    }
    return { kv_entries: 2, kv_bytes: 200 };
  };
  const first = rpc.cachedMeta('oct' + '1'.repeat(44));
  rpc.invalidateMeta('oct' + '1'.repeat(44));
  releaseFirst();
  await first;
  const second = await rpc.cachedMeta('oct' + '1'.repeat(44));
  assert.equal(second.kv_entries, 2);
  assert.equal(reads, 2);
});

test('v0.8.0 regression: normalizeLocalBaseUrl permits localhost/loopback and blocks metadata & 0.0.0.0', () => {
  assert.equal(normalizeLocalBaseUrl('http://localhost:11434/v1/chat/completions'), 'http://localhost:11434/v1');
  assert.equal(normalizeLocalBaseUrl('http://127.0.0.1:11434/v1/'), 'http://127.0.0.1:11434/v1');
  for (const bad of [
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1',
    'http://0.0.0.0:11434/v1',
    'http://[::ffff:169.254.169.254]/v1',
    'http://100.100.100.200/latest/meta-data'
  ]) {
    assert.throws(() => normalizeLocalBaseUrl(bad), ValidationError);
  }
});

test('v0.8.0 regression: splitUtf8ByByteBudget keeps every encrypted E2E3 chunk >= 48 bytes near 32768B boundary', () => {
  const key = Buffer.alloc(32, 7);
  for (const len of [32769, 32770, 32780, 32815, 65537]) {
    const chunks = splitUtf8ByByteBudget('a'.repeat(len), 32768);
    assert.equal(chunks.join('').length, len);
    assert.ok(chunks.every(c => Buffer.byteLength(c, 'utf8') >= 3 && encryptE2E3(key, 1, c).length >= 48));
  }
});

test('v0.8.0 regression: formatOctRaw formats negative values cleanly and parseIntent preserves literals', () => {
  assert.equal(formatOctRaw('-1500000'), '-1.5');
  assert.equal(formatOctRaw('-500'), '-0.0005');
  assert.equal(formatOctRaw('0'), '0');
  const note = parseIntent('remember docs/plan: keep {"a":1} and on/via intact');
  assert.equal(note.action, 'ctx_put');
  assert.equal(note.slot, 'docs/plan');
  assert.equal(note.body, 'keep {"a":1} and on/via intact');
});

test('v0.8.0 regression: wire-protocol validates stealth_scan before_id alias and rejects conflicts', () => {
  const ok = validateOpParams('stealth_scan', { from_epoch: 1, beforeId: 42, limit: 50 });
  assert.equal(ok.params.before_id, 42);
  assert.throws(
    () => validateOpParams('stealth_scan', { before_id: 10, beforeId: 20 }),
    err => err instanceof ValidationError && /conflicting values/.test(err.message)
  );
});

test('v0.8.0 regression: daemon-ops hides decrypted slot/secret names on numeric CID/SID and blocks agent local-only handoffs', async () => {
  const state = { proposals: new Map(), nextProposalId: 1, savingRecord: false };
  const fakeClient = {
    async getContext(slot) {
      if (slot === '7') return { cid: 7, slot: 'private/payroll-2026', tags: ['local-only'], body: 'secret' };
      if (slot === 'private/note') return { cid: 8, slot: 'private/note', tags: ['local-only'], body: 'secret' };
      return null;
    },
    async getSecret() {
      throw new AuthError('secret "super-secret-prod-key" requires owner approval');
    }
  };
  await assert.rejects(
    () => dispatchRpc(fakeClient, state, { op: 'ctx_get', params: { slot: '7' } }, false),
    err => err instanceof AuthError && !err.message.includes('payroll-2026')
  );
  await assert.rejects(
    () => dispatchRpc(fakeClient, state, { op: 'secret_get', params: { name: '4', callerRole: 'agent' } }, false),
    err => err instanceof AuthError && !err.message.includes('super-secret-prod-key')
  );
  await assert.rejects(
    () => dispatchRpc(fakeClient, state, { op: 'handoff_create', params: { title: 't', isPrivate: true } }, false),
    AuthError
  );
  await assert.rejects(
    () => dispatchRpc(fakeClient, state, { op: 'handoff_create', params: { title: 't', toAgent: 'local' } }, false),
    AuthError
  );
  await assert.rejects(
    () => dispatchRpc(fakeClient, state, { op: 'handoff_create', params: { title: 't', ctxCid: 3 } }, false),
    AuthError
  );
  await assert.rejects(
    () => dispatchRpc(fakeClient, state, { op: 'handoff_create', params: { title: 't', ctxSlot: 'private/note' } }, false),
    AuthError
  );
});

test('v0.8.0 regression: cli/parse blocks docs circle "" <id> under agent mode', () => {
  assert.throws(
    () => validateCommand({ pos: ['docs', 'circle', '', 'oct' + '1'.repeat(44)], opts: { 'as-agent': true } }),
    AuthError
  );
});

test('v0.8.0 regression: compact desktop latest header maps to valid tab and createPainter strips non-SGR VT escapes', () => {
  const app = demoWorkspace();
  const hits = [];
  const t = theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true);
  desktop(app, t, 80, 24, (x, y, w, target) => hits.push({ x, y, w, target }));
  assert.ok(!hits.some(h => h.target?.tab === 'latest'), 'latest header must never emit invalid tab "latest"');

  let written = '';
  const paint = createPainter({ write: s => (written += s) }, t);
  const evil = '\x1b[32mok\x1b[0m \x1b]52;c;YWJj\x07 \x1b[2J \u202espoof' + CURSOR;
  paint([evil], 40, 2, true);
  assert.ok(!written.includes('\x1b]52;'), 'OSC 52 must be stripped by createPainter');
  assert.ok(!written.includes('\u202e'), 'bidi override must be stripped by createPainter');
  assert.ok(written.includes('ok'), 'printable text must be preserved');
  assert.ok(written.includes('\x1b[?25h'), 'cursor positioning must still work');

  const welcomeErr = backToWelcome();
  assert.ok(welcomeErr instanceof OctraError);
  assert.equal(welcomeErr.code, 'OCTRA_WELCOME');
  assert.equal(welcomeErr.message, 'return to welcome');
});

test('v0.8.0 regression: legacyRecordMenu fails closed when circle status metadata is absent', async () => {
  const app = {
    demo: false,
    status: null,
    wallets: [],
    secrets: [],
    balances: new Map(),
    tokens: new Map(),
    txHistory: new Map()
  };
  const client = {
    signer: { address: 'oct' + '1'.repeat(44) },
    async getStatus() {
      return { meta: null };
    }
  };
  const ui = {
    client,
    pick: async () => 'migrate',
    ask: async () => '',
    confirm: async () => true,
    busy: () => {},
    refresh: async () => {},
    saved: async () => {},
    notify: () => {},
    info: async () => {},
    previewOnly: () => {}
  };
  const ops = walletOps(app, ui);
  await assert.rejects(() => ops.legacyRecordMenu({ sid: 1, rev: 1, name: 'old' }, async () => {}), ProtocolError);
});

test('v0.8.0 regression: scanAllStealthOutputs paginates and flags truncation on cap', async () => {
  let calls = 0;
  const full = await scanAllStealthOutputs(async ({ beforeId }) => {
    calls++;
    if (beforeId === 0) return { scanned: 2, claimable: [{ id: 10, amount: '1' }], has_more: true, next_before_id: 9 };
    return { scanned: 1, claimable: [{ id: 5, amount: '2' }], has_more: false, next_before_id: null };
  });
  assert.equal(calls, 2);
  assert.equal(full.scanned, 3);
  assert.equal(full.claimable.length, 2);
  assert.equal(full.has_more, false);

  const capped = await scanAllStealthOutputs(
    async ({ beforeId }) => ({ scanned: 1, claimable: [], has_more: true, next_before_id: (beforeId || 100) - 1 }),
    { maxRounds: 2 }
  );
  assert.equal(capped.scanned, 2);
  assert.equal(capped.has_more, true);
});

test('v0.8.0 Round-3 regression: receiptNumber rejects 0/missing IDs and deployNew preflights handle', async () => {
  assert.throws(() => receiptNumber({ receipt_return: '', receipt_events: [] }, 'BlobPut'), ProtocolError);
  assert.throws(() => receiptNumber({ receipt_return: '0', receipt_events: [] }, 'BlobPut'), ProtocolError);
  assert.equal(receiptNumber({ receipt_return: '7', receipt_events: [] }, 'BlobPut'), 7);
  await assert.rejects(
    () =>
      AgentCloudClient.deployNew({
        rpcUrl: 'https://devnet.octrascan.io/rpc',
        network: 'devnet',
        wallet: generateWallet(),
        password: 'strong-password-1234',
        handle: 'a',
        localVault: false
      }),
    ValidationError
  );
});

test('v0.8.0 Round-3 regression: Signer awaits async beforeSubmit rejection and fails closed on get_meta transport errors', async () => {
  const rpc = new Rpc('https://devnet.octrascan.io/rpc');
  rpc.runtimeVersion = async () => ({ chain_id: 'octra-devnet-9871-cluster' });
  let submitted = 0;
  rpc.call = async method => {
    if (method === 'octra_balance') return { result: { nonce: 1, pending_nonce: 1 } };
    if (method === 'octra_submit') {
      submitted++;
      return { result: { tx_hash: 'h1' } };
    }
    return { result: {} };
  };
  const signer = new Signer(rpc, generateWallet());
  await assert.rejects(
    () =>
      signer.submit('oct' + '1'.repeat(44), '1', 1000, 'standard', null, null, null, true, null, null, {
        beforeSubmit: async () => {
          throw new ValidationError('cancelled asynchronously');
        }
      }),
    ValidationError
  );
  assert.equal(submitted, 0);

  rpc.viewJson = async () => {
    throw new RpcError('HTTP 503 Service Unavailable');
  };
  await assert.rejects(() => signer.circleCall('oct' + '1'.repeat(44), 'put_context', []), RpcError);
  assert.equal(submitted, 0);

  rpc.viewJson = async () => {
    throw new RpcError('unknown method: get_meta');
  };
  const missingMeta = await rpc.cachedMeta('oct' + '1'.repeat(44), signer, { allowMissing: true });
  assert.equal(missingMeta, null);
});

test('v0.8.0 Round-3 regression: reconcileSetupState treats RPC error 100 as zero balance', async () => {
  const rpc = {
    async call(method) {
      if (method === 'octra_balance') return { error: { code: 100, message: 'sender not found' } };
      return { result: null };
    }
  };
  const res = await reconcileSetupState({
    rpc,
    signer: { address: 'oct' + '1'.repeat(44) },
    state: { network: 'devnet', steps: {} }
  });
  assert.equal(res.balance_raw, '0');
});

test('v0.8.0 Round-3 regression: parseIntent handles 43-nine Solana address and preserves literal transfer reason', () => {
  const solAddr = '9'.repeat(43);
  const swapped = parseIntent(`send ${solAddr} 0.5 sol`);
  assert.equal(swapped.action, 'send');
  assert.equal(swapped.to, solAddr);
  assert.equal(swapped.amount, '0.5');
  const literal = parseIntent(`send 1 oct to oct${'1'.repeat(44)} two  spaces\nline2 👩\u200d💻`);
  assert.equal(literal.reason, 'two  spaces\nline2 👩\u200d💻');
});

test('v0.8.0 Round-3 regression: parseHandoffMarkdown preserves non-JSON quoted front matter and extractDoneWhen is linear', () => {
  const parsed = parseHandoffMarkdown('---\ntopic: "Alpha" vs "Beta"\n---\n\nDetails here.\nDone when: ship it\n');
  assert.equal(parsed.topic, '"Alpha" vs "Beta"');
  const t0 = Date.now();
  assert.equal(extractDoneWhen({ summary: ' '.repeat(128 * 1024) + '\n- done when: fast' }), 'fast');
  assert.ok(Date.now() - t0 < 500, 'extractDoneWhen must run in linear time');
});

test('v0.8.0 Round-3 regression: full Circle ID filenames avoid prefix collisions and null sockPath fails closed', async () => {
  const base = 'oct' + '1'.repeat(20);
  const [c1, c2] = [base + 'A'.repeat(24), base + 'B'.repeat(24)];
  assert.notEqual(defaultRecoveryPath('devnet', c1), defaultRecoveryPath('devnet', c2));
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-r3-home-'));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = tmpHome;
  try {
    saveChatHistory(c1, [{ kind: 'user', text: 'first' }]);
    saveChatHistory(c2, [{ kind: 'user', text: 'second' }]);
    assert.equal(loadChatHistory(c1)[0].text, 'first');
    assert.equal(loadChatHistory(c2)[0].text, 'second');

    assert.equal(typeof customAgentsDir, 'function');
    fs.mkdirSync(customAgentsDir(), { recursive: true });
    fs.writeFileSync(path.join(customAgentsDir(), 'broken.json'), '{bad json');
    const warnings = [];
    assert.deepEqual(loadCustomAgents({ onWarning: msg => warnings.push(msg) }), []);
    assert.equal(warnings.length, 1);
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
  await assert.rejects(() => executeTool('cloud_status', {}, { sockPath: null }), AuthError);
});

test('v0.8.0 Round-3 regression: stealth skipped accumulation, fetchJson body-cancel cause, fd20:ce metadata, and @local secret guard', async t => {
  const scan = await scanAllStealthOutputs(async ({ beforeId }) => {
    if (beforeId === 0) return { scanned: 2, claimable: [], skipped: [{ id: 1 }], has_more: true, next_before_id: 2 };
    return { scanned: 2, claimable: [], skipped: [], has_more: false, next_before_id: null };
  });
  assert.deepEqual(scan.skipped, [{ id: 1 }]);

  const cancelErr = new Error('cancel boom');
  await assert.rejects(
    () =>
      readBoundedBuffer(
        { headers: new Headers({ 'content-length': '999999' }), body: { cancel: async () => Promise.reject(cancelErr) } },
        16,
        'test'
      ),
    err => err instanceof RpcError && err.cause?.cause === cancelErr
  );
  mockPinnedHttp(t, async () => ({ status: 503, text: async () => 'unavailable' }));
  await assert.rejects(
    () => fetchJson('https://example.invalid/rpc'),
    err => err instanceof RpcError && /HTTP 503/.test(err.message)
  );

  assert.throws(() => normalizeLocalBaseUrl('http://[fd20:ce::1]:11434/v1'), ValidationError);

  let ranLocal = 0;
  const app = { ...demoWorkspace(), demo: false, localModel: { url: 'http://127.0.0.1:11434/v1', model: 'llama' } };
  const actions = createActions(app, {
    notify: () => {},
    info: () => {},
    open: () => {},
    runLocalPrompt: () => {
      ranLocal++;
    },
    runComputePrompt: () => {
      ranLocal++;
    }
  });
  await assert.rejects(() => actions.submit('@local my api key is 12345'), ValidationError);
  assert.equal(ranLocal, 0);
});

test('v0.8.0 Round-3 regression: openChatStore persist refuses silent overwrite after lock handoff', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-r3-lock-'));
  const client = {
    network: 'devnet',
    circleId: generateWallet().address,
    signer: { address: generateWallet().address },
    slotKey: generateEpochBundle().slotKey
  };
  try {
    const a = openChatStore({ client, network: 'devnet', stateDir });
    a.policy.mode = 'sync';
    assert.equal(a.acquire(), true);
    a.store.committed = [{ id: 'm1', ts: 1, text: 'from-a' }];
    assert.equal(a.persist(), true);
    a.release();
    const b = openChatStore({ client, network: 'devnet', stateDir });
    b.policy.mode = 'sync';
    assert.equal(b.acquire(), true);
    b.store.committed.push({ id: 'm2', ts: 2, text: 'from-b' });
    assert.equal(b.persist(), true);
    b.release();
    assert.equal(a.persist(), true);
    a.release();
    const c = openChatStore({ client, network: 'devnet', stateDir });
    c.policy.mode = 'sync';
    assert.equal(c.acquire(), true);
    assert.deepEqual(
      c.store.committed.map(m => m.id),
      ['m1', 'm2']
    );
    a.close();
    b.close();
    c.close();
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true });
  }
});

test('v0.8.0 Round-4.5 regression: deployNew rejects numeric handle, allowMissing handles wasm export 98 but rejects malformed metadata', async () => {
  await assert.rejects(
    () =>
      AgentCloudClient.deployNew({
        rpcUrl: 'https://devnet.octrascan.io/rpc',
        network: 'devnet',
        wallet: generateWallet(),
        password: 'strong-password-1234',
        handle: 12,
        localVault: false
      }),
    ValidationError
  );
  const rpc = new Rpc('https://devnet.octrascan.io/rpc');
  rpc.viewJson = async () => {
    throw new RpcError('circle_view get_meta failed: wasm export returned 98');
  };
  assert.equal(await rpc.cachedMeta('oct' + '1'.repeat(44), null, { allowMissing: true }), null);
  rpc.viewJson = async () => 'not-an-object';
  await assert.rejects(() => rpc.cachedMeta('oct' + '1'.repeat(44), null, { allowMissing: true }), RpcError);
});

test('v0.8.0 Round-4.5 regression: legacy v0.7.1 chat/review files remain readable and clearChatHistory deletes both', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-r45-leg-'));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = tmpHome;
  const cid = 'oct' + '7'.repeat(44);
  try {
    fs.writeFileSync(path.join(tmpHome, `chat-${cid.slice(0, 18)}.json`), JSON.stringify([{ kind: 'user', text: 'v071' }]));
    fs.writeFileSync(path.join(tmpHome, `reviews-${cid.slice(0, 18)}.json`), JSON.stringify({ 1: { status: 'reviewed' } }));
    assert.equal(loadChatHistory(cid)[0].text, 'v071');
    assert.equal(loadHandoffReviews(cid)['1'].status, 'reviewed');
    fs.writeFileSync(path.join(tmpHome, `chat-${cid}.json`), JSON.stringify([{ kind: 'user', text: 'v080' }]));
    assert.equal(clearChatHistory(cid), true);
    assert.equal(fs.existsSync(path.join(tmpHome, `chat-${cid}.json`)), false);
    assert.equal(fs.existsSync(path.join(tmpHome, `chat-${cid.slice(0, 18)}.json`)), false);
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.8.0 Round-4.5 regression: http://[::1] allowed for local models while ::1 stays blocked for outbound SSRF, CRLF done-when, /local secret guard, and tx proposal cap', async () => {
  assert.equal(normalizeLocalBaseUrl('http://[::1]:11434/v1'), 'http://[::1]:11434/v1');
  assert.equal(isPrivateOrReservedIp('::1'), true);
  assert.equal(extractDoneWhen({ summary: 'intro\r\n- Done when: crlf works\r\n' }), 'crlf works');

  let ran = 0;
  const app = { ...demoWorkspace(), demo: false, localModel: { url: 'http://127.0.0.1:11434/v1', model: 'llama' } };
  const actions = createActions(app, {
    notify: () => {},
    info: () => {},
    open: () => {},
    runLocalPrompt: () => {
      ran++;
    }
  });
  await assert.rejects(() => actions.submit('/local db_password=secret123'), ValidationError);
  assert.equal(ran, 0);

  const state = { proposals: new Map(), nextProposalId: 1, savingRecord: false };
  await assert.rejects(
    () => dispatchRpc({}, state, { op: 'wallet_propose_tx', params: { name: 'octra', params: ['x'.repeat(40000)] } }, false),
    ValidationError
  );
  assert.equal(typeof rpcEnvelope, 'function');
});

test('v0.8.0 onboarding UX: back options navigate step-by-step and positive standard actions are #1 pre-selected', async t => {
  const { createWorkspace, joinWorkspace } = await import('../lib/wizard-setup.js');
  const { runStarterNotesFlow, saveBridgeWallet } = await import('../lib/wizard-finish.js');
  const { setupPrivacyNotes, privacyDisplayLabel } = await import('../lib/wizard.js');
  const { createVaultV2 } = await import('../lib/crypto.js');
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-onboard-ux-'));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = tmpHome;
  try {
    // 1. Create flow: step-by-step back + positive #1 pre-selected at every step
    const menuLog = [];
    const wallet = generateWallet();
    const childId = generateWallet().address;
    t.mock.method(Rpc.prototype, 'call', async () => ({ result: { balance_raw: '3000000' } }));
    t.mock.method(Rpc.prototype, 'runtimeVersion', async () => ({ chain_id: 'octra-devnet-9871-cluster' }));
    t.mock.method(AgentCloudClient, 'deployNew', async ({ password }) => ({
      circle_id: childId,
      privacy_class: 'scoped',
      vault_v2: createVaultV2(wallet, password),
      client: {
        circleId: childId,
        network: 'devnet',
        rpcUrl: 'https://devnet.octrascan.io/rpc',
        privacyClass: 'scoped',
        signer: { address: wallet.address },
        async getContext() {
          return null;
        },
        async putContext() {},
        async importWallet() {}
      }
    }));

    const script = [{ kind: 'menu', match: /choose network/, pick: 'back' }];
    const mkCtx = actions => {
      let i = 0;
      const next = (kind, title, extra) => {
        const step = actions[i++];
        assert.ok(step, `unexpected ${kind}: ${title}`);
        assert.equal(step.kind, kind, `expected ${step.kind}, got ${kind} (${title})`);
        if (step.match) assert.match(title, step.match);
        step.assert?.(extra);
        return step.pick;
      };
      return {
        interactive: true,
        version: '0.8.0',
        presetNetwork: '',
        presetRpc: '',
        sessionEvm: { priv32: null, address: '', record: null },
        privacyDisplayLabel,
        setupPrivacyNotes,
        ok() {},
        say() {},
        step: (n, text) => `setup · step ${n} of 6 · ${text}`,
        run: async (_label, fn) => fn({ update() {} }),
        retry: async (_title, fn) => fn(),
        help: async () => {},
        menu: async (title, choices, fields = {}, subtitle = '', body = [], initial = 0) => {
          const opts = choices.filter(Boolean);
          menuLog.push({ title, values: opts.map(o => o.value), initial });
          return next('menu', title, { opts, fields, subtitle, body, initial });
        },
        ask: async (title, extra = {}) => next('ask', title, extra),
        secret: async (title, extra = {}) => next('secret', title, extra)
      };
    };

    // Choosing back on Step 1 returns to welcome
    await assert.rejects(
      () => createWorkspace(mkCtx(script)),
      err => err.code === 'OCTRA_WELCOME'
    );

    // Step through create flow exercising back at every pre-deploy step, then click #1 through deploy & starter notes
    const createScript = [
      {
        kind: 'menu',
        match: /choose network/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'devnet');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'devnet'
      },
      { kind: 'ask', match: /name your workspace/, pick: null }, // Esc -> back to choose network
      { kind: 'menu', match: /choose network/, pick: 'devnet' },
      { kind: 'ask', match: /name your workspace/, pick: 'alpha' },
      { kind: 'ask', match: /public handle/, pick: null }, // Esc -> back to name
      { kind: 'ask', match: /name your workspace/, assert: e => assert.equal(e.defaultValue, 'alpha'), pick: 'beta' },
      { kind: 'ask', match: /public handle/, pick: 'owner' },
      {
        kind: 'menu',
        match: /workspace password/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'generate');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'back' // back -> handle
      },
      { kind: 'ask', match: /public handle/, assert: e => assert.equal(e.defaultValue, 'owner'), pick: 'owner' },
      { kind: 'menu', match: /workspace password/, pick: 'generate' },
      {
        kind: 'menu',
        match: /save your password/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'show');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'back' // back -> password mode
      },
      { kind: 'menu', match: /workspace password/, pick: 'generate' },
      { kind: 'menu', match: /save your password/, pick: 'show' },
      {
        kind: 'menu',
        match: /save your password/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'continue', 'after revealing password, i saved my password must be #1 pre-selected');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'continue'
      },
      {
        kind: 'menu',
        match: /primary octra wallet/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'new');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'back' // back -> password mode
      },
      { kind: 'menu', match: /workspace password/, pick: 'generate' },
      { kind: 'menu', match: /save your password/, pick: 'show' },
      { kind: 'menu', match: /save your password/, pick: 'continue' },
      { kind: 'menu', match: /primary octra wallet/, pick: 'new' },
      // Already funded (3 OCT), lands straight on Step 6 confirm deployment:
      {
        kind: 'menu',
        match: /confirm deployment/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'deploy', 'confirm and deploy must be #1 pre-selected');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'back' // back -> Step 5 funding menu (forced open even though funded!)
      },
      {
        kind: 'menu',
        match: /fund your octra wallet/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'wait');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'back' // back -> existing setup resume menu
      },
      {
        kind: 'menu',
        match: /existing setup on devnet/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'resume');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'resume'
      },
      { kind: 'menu', match: /workspace password/, pick: 'generate' },
      { kind: 'menu', match: /save your password/, pick: 'show' },
      { kind: 'menu', match: /save your password/, pick: 'continue' },
      { kind: 'menu', match: /confirm deployment/, pick: 'deploy' },
      { kind: 'menu', match: /recovery file saved/, pick: 'continue' },
      {
        kind: 'menu',
        match: /optional starter notes/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0, 'starter notes must pre-select #1 save missing starter notes');
          assert.equal(opts[0].value, 'seed');
        },
        pick: 'seed'
      }
    ];
    const created = await createWorkspace(mkCtx(createScript));
    assert.equal(created.circleId, childId);

    // 2. saveBridgeWallet: save in encrypted owner vault is #1 pre-selected
    let bridgeSaved = false;
    await saveBridgeWallet(
      {
        network: 'mainnet',
        async importWallet() {
          bridgeSaved = true;
        }
      },
      { priv32: Buffer.alloc(32, 7), address: '0x' + '1'.repeat(40) },
      mkCtx([
        {
          kind: 'menu',
          match: /save ethereum wallet/,
          assert: ({ opts, initial }) => {
            assert.equal(initial, 0);
            assert.equal(opts[0].value, 'save');
          },
          pick: 'save'
        }
      ])
    );
    assert.equal(bridgeSaved, true);

    // 3. runStarterNotesFlow directly: #1 pre-selected is seed
    let seeded = 0;
    await runStarterNotesFlow(
      {
        circleId: childId,
        signer: { address: wallet.address },
        async getContext() {
          return null;
        },
        async putContext() {
          seeded++;
        }
      },
      {
        ...mkCtx([
          {
            kind: 'menu',
            match: /optional starter notes/,
            assert: ({ opts, initial }) => {
              assert.equal(initial, 0);
              assert.equal(opts[0].value, 'seed');
            },
            pick: 'seed'
          }
        ]),
        net: { id: 'devnet', rpc_url: 'https://devnet.octrascan.io/rpc' },
        feeInfo: { starter_notes_oct: '0.003' }
      }
    );
    assert.equal(seeded, 3);

    // 4. joinWorkspace step-by-step back navigation
    const joinScript = [
      {
        kind: 'menu',
        match: /restore or join a circle/,
        assert: ({ opts, initial }) => {
          assert.equal(initial, 0);
          assert.equal(opts[0].value, 'file');
          assert.ok(opts.some(o => o.value === 'back'));
        },
        pick: 'manual'
      },
      { kind: 'menu', match: /choose network/, pick: 'devnet' },
      { kind: 'ask', match: /join a circle/, pick: childId },
      { kind: 'ask', match: /circle handle/, pick: null }, // back -> circle ID
      { kind: 'ask', match: /join a circle/, assert: e => assert.equal(e.defaultValue, childId), pick: null }, // back -> network
      { kind: 'menu', match: /choose network/, pick: 'back' }, // back -> restore or join
      { kind: 'menu', match: /restore or join a circle/, pick: 'back' } // back -> welcome
    ];
    await assert.rejects(
      () => joinWorkspace(mkCtx(joinScript)),
      err => err.code === 'OCTRA_WELCOME'
    );
  } finally {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
});

test('v0.8.0 hardening: pending Octra tx returns hash + onSigned, custom RPC allowed, and finality poll obeys timeout', async () => {
  const wallet = generateWallet();
  const recipient = generateWallet().address;
  const signedEvents = [];
  const stubSigner = {
    address: wallet.address,
    rpc: { network: 'custom' },
    async transferOct(_to, _amt, onSubmitted) {
      await onSubmitted?.({ tx_hash: 'h_pending_1' });
      return { ok: false, state: 'pending', status: 'pending', tx_hash: 'h_pending_1', epoch: null };
    }
  };
  const prepared = {
    family: 'octra',
    chain: 'octra',
    op: 'transfer',
    from: wallet.address,
    to: recipient,
    amount: '1',
    amount_raw: '1000000',
    unit: 'OCT',
    rpc_url: 'https://custom.octra.invalid/rpc'
  };
  const pendingRes = await signAndBroadcastChainTx({
    walletSecretValue: '',
    prepared,
    octraSigner: stubSigner,
    onSigned: info => signedEvents.push(info)
  });
  assert.equal(pendingRes.ok, false);
  assert.equal(pendingRes.pending, true);
  assert.equal(pendingRes.state, 'pending');
  assert.equal(pendingRes.tx_hash, 'h_pending_1');
  assert.deepEqual(signedEvents, [{ tx_hash: 'h_pending_1', from: wallet.address }]);

  await assert.rejects(
    () =>
      signAndBroadcastChainTx({ walletSecretValue: '', prepared, octraSigner: { ...stubSigner, rpc: { network: 'devnet' } } }),
    /Octra signer network mismatch/
  );

  const slowRpc = new Rpc('https://devnet.octrascan.io/rpc', 'devnet');
  slowRpc._finalityTimeoutMs = 180;
  slowRpc.call = async (_method, _params, _retries, signal) =>
    new Promise((_res, rej) => {
      if (signal?.aborted) return rej(signal.reason || new RpcError('aborted'));
      signal?.addEventListener('abort', () => rej(signal.reason || new RpcError('aborted')), { once: true });
    });
  const signer = new Signer(slowRpc, wallet);
  const t0 = Date.now();
  const out = await signer._awaitFinality({ tx_hash: 'h_hang', nonce: 1, ou: '1000', op_type: 'standard' });
  assert.ok(Date.now() - t0 < 2000, 'finality polling must terminate near deadline');
  assert.equal(out.ok, false);
  assert.equal(out.state, 'pending');
  assert.equal(out.tx_hash, 'h_hang');
});

test('v0.8.0 hardening: rollover uncertain seal skips reopen, _circleState retries 6x, archived secrets with value migrate, WASM >= 1.3', async () => {
  const owner = generateWallet();
  const parentId = generateWallet().address;
  const childId = generateWallet().address;
  const bundle = generateEpochBundle();
  const client = new AgentCloudClient({
    rpcUrl: 'https://offline.invalid',
    network: 'devnet',
    circleId: parentId,
    signer: owner,
    ownerAddress: owner.address,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, bundle.encKey]]),
    slotKey: bundle.slotKey
  });
  let stateCalls = 0;
  client.rpc.viewJson = async () => {
    stateCalls++;
    return stateCalls < 6 ? { version: 'octracloud-wasm/1.3' } : { read_only: true, archived: false };
  };
  const state = await client._circleState(parentId, 6);
  assert.equal(stateCalls, 6);
  assert.equal(state.read_only, true);

  client._write = async () => {
    throw Object.assign(new RpcError('seal_next failed: pending'), { state: 'unknown', tx_hash: 'h_seal' });
  };
  client._circleState = async () => ({ read_only: true, archived: false });
  await assert.rejects(
    () => client._sealParent(childId, 5),
    err => err.constructor.name === 'SealStateError' && err.tx_hash === 'h_seal' && /has not settled/i.test(err.message)
  );
  client._circleState = async () => {
    throw new RpcError('rpc offline');
  };
  await assert.rejects(
    () => client._sealParent(childId, 5),
    err => err.constructor.name === 'SealStateError' && err.tx_hash === 'h_seal' && /Could not confirm/i.test(err.message)
  );
  client._circleState = async () => ({ read_only: true, archived: false });

  client._write = async () => {
    throw Object.assign(new RpcError('seal_next failed: rejected'), { state: 'failed' });
  };
  await assert.rejects(
    () => client._sealParent(childId, 5),
    err => err.constructor.name !== 'SealStateError' && /rejected/.test(err.message)
  );

  client._collectSecrets = async ({ includeArchived }) => {
    assert.equal(includeArchived, true);
    return { items: [{ sid: 1 }, { sid: 2 }, { sid: 3 }] };
  };
  const byId = {
    1: { sid: 1, name: 'active', archived: false, value: 'live', env: null },
    2: { sid: 2, name: 'arch_empty', archived: true, value: '', env: null },
    3: { sid: 3, name: 'arch_val', archived: true, value: 'still-here', env: null }
  };
  client.getSecret = async sid => byId[sid];
  const migrated = await client._ownerSecrets();
  assert.deepEqual(
    migrated.map(s => s.name),
    ['arch_val', 'active']
  );

  assert.equal(isSupportedCircleVersion('octracloud-wasm/1.3'), true);
  assert.equal(isSupportedCircleVersion('octracloud-wasm/1.3.1'), true);
  assert.equal(isSupportedCircleVersion('octracloud-wasm/1.4'), true);
  assert.equal(isSupportedCircleVersion('octracloud-wasm/1.2'), false);
});

test('v0.8.0 hardening: writeExclusive preserves user folder perms & /tmp, normalizeWallet accepts 0.7.1 unpadded base64', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-export-'));
  const tmpFile = path.join(os.tmpdir(), `octra-export-direct-${process.pid}-${Date.now()}.json`);
  try {
    fs.chmodSync(dir, 0o755);
    const out = writeExclusive(path.join(dir, 'wallet.json'), '{}\n');
    assert.equal(fs.statSync(dir).mode & 0o777, 0o755);
    assert.equal(fs.statSync(out).mode & 0o777, 0o600);
    assert.equal(writeExclusive(tmpFile, '{}\n'), path.resolve(tmpFile));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(tmpFile, { force: true });
  }

  const w = generateWallet();
  const unpaddedPriv = w.private_key.replace(/=+$/, '');
  const unpaddedPub = w.public_key.replace(/=+$/, '');
  const urlPriv = Buffer.from(w.private_key, 'base64').toString('base64url');
  const urlPub = Buffer.from(w.public_key, 'base64').toString('base64url');
  assert.equal(unpaddedPriv.length, 43);
  for (const [priv, pub] of [
    [unpaddedPriv, unpaddedPub],
    [urlPriv, urlPub],
    [`  ${w.private_key}\n`, `\t${urlPub}  `]
  ]) {
    const norm = normalizeWallet({ private_key: priv, public_key: pub, address: w.address });
    assert.equal(norm.private_key, w.private_key);
    assert.equal(norm.public_key, w.public_key);
  }
  assert.throws(() => normalizeWallet({ private_key: Buffer.alloc(31, 1).toString('base64') }), /must be 32 bytes/);
  assert.throws(() => normalizeWallet({ private_key: Buffer.alloc(33, 1).toString('base64') }), /must be 32 bytes/);
  assert.throws(() => normalizeWallet({ private_key: unpaddedPriv + '!' }), /must be 32 bytes/);
});

test('v0.8.0 hardening: pinnedFetch avoids multi-IP POST failover after connect, fails over pre-connect, and reuses keep-alive', async t => {
  let srv1Hits = 0;
  let srv2Hits = 0;
  let srv2Conns = 0;
  const srv1 = http.createServer(req => {
    srv1Hits++;
    req.resume();
    req.on('end', () => req.socket.destroy());
  });
  const srv2 = http.createServer((req, res) => {
    srv2Hits++;
    req.resume();
    req.on('end', () => res.end('ok'));
  });
  srv2.on('connection', () => srv2Conns++);
  await new Promise(r => srv1.listen(0, '127.0.0.1', r));
  await new Promise(r => srv2.listen(0, '127.0.0.1', r));
  t.after(() => {
    srv1.close();
    srv2.close();
  });

  const p1 = srv1.address().port;
  await assert.rejects(
    () =>
      pinnedFetch(
        `http://dual.test:${p1}/rpc`,
        { method: 'POST', body: '{"id":1}' },
        {
          allowPrivate: true,
          pinned: {
            url: `http://dual.test:${p1}/rpc`,
            host: 'dual.test',
            ips: [
              { address: '127.0.0.1', family: 4 },
              { address: '127.0.0.1', family: 4 }
            ]
          }
        }
      ),
    RpcError
  );
  assert.equal(srv1Hits, 1, 'POST must not resend to a second IP after the first socket connected');

  const p2 = srv2.address().port;
  const dualRpc = new Rpc([`http://127.0.0.1:${p1}/rpc`, `http://127.0.0.1:${p2}/rpc`], 'devnet');
  dualRpc._retryDelayMs = 1;
  await assert.rejects(() => dualRpc.call('octra_submit', [{ fake: true }]), RpcError);
  assert.equal(srv1Hits, 2, 'Server A receives the octra_submit POST once');
  assert.equal(srv2Hits, 0, 'octra_submit must NOT replay to Server B after Server A accepted and reset');

  for (let i = 0; i < 3; i++) {
    const res = await pinnedFetch(`http://127.0.0.1:${p2}/rpc`, { method: 'POST', body: '{}' }, { allowPrivate: true });
    assert.equal(await res.text(), 'ok');
  }
  assert.equal(srv2Hits, 3);
  assert.equal(srv2Conns, 1, 'sequential requests to the same endpoint should reuse one keep-alive socket');
});

test('v0.8.0 hardening: real custom RPC primary-wallet signing validates runtime chain_id and rejects mismatched chain', async t => {
  const wallet = generateWallet();
  const recipient = generateWallet().address;
  let reportedChain = 'octra-mainnet';
  let submitted = 0;
  const srv = http.createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    const { method, params } = JSON.parse(body);
    res.writeHead(200, { 'content-type': 'application/json' });
    if (method === 'octra_runtimeVersion')
      return res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          result: { chain_id: reportedChain, tx_signing: { mode: 'opening', domain: reportedChain } }
        })
      );
    if (method === 'octra_recommendedFee')
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { minimum: '1000', recommended: '1000', limit: '50000' } }));
    if (method === 'octra_balance')
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { balance: '10', balance_raw: '10000000', nonce: 1 } }));
    if (method === 'octra_submit') {
      submitted++;
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tx_hash: octraTxHash(params[0]) } }));
    }
    if (method === 'octra_transaction')
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { status: 'confirmed', epoch: 42 } }));
    res.end(JSON.stringify({ jsonrpc: '2.0', id: 1, result: {} }));
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  t.after(() => srv.close());
  const url = `http://127.0.0.1:${srv.address().port}/rpc`;
  const rpc = new Rpc(url);
  assert.equal(rpc.network, 'custom');
  const signer = new Signer(rpc, wallet);
  const prepared = {
    family: 'octra',
    chain: 'octra',
    op: 'transfer',
    from: wallet.address,
    to: recipient,
    amount: '1',
    amount_raw: '1000000',
    unit: 'OCT',
    rpc_url: url
  };
  const signed = [];
  const res = await signAndBroadcastChainTx({
    walletSecretValue: '',
    prepared,
    octraSigner: signer,
    onSigned: info => signed.push(info)
  });
  assert.equal(res.ok, true);
  assert.match(res.tx_hash, /^[0-9a-f]{64}$/);
  assert.equal(submitted, 1);
  assert.deepEqual(signed, [{ tx_hash: res.tx_hash, from: wallet.address }]);

  reportedChain = 'octra-devnet-9871-cluster';
  rpc._runtime = null;
  await assert.rejects(
    () => signAndBroadcastChainTx({ walletSecretValue: '', prepared, octraSigner: signer }),
    /does not match the selected chain/
  );
  assert.equal(submitted, 1);
});

test('v0.8.0 hardening: agent ctx_list skips loading blobs for hidden/local-only and off-page contexts', async () => {
  const owner = generateWallet();
  const cid = generateWallet().address;
  const b1 = generateEpochBundle();
  const client = new AgentCloudClient({
    rpcUrl: 'https://offline.invalid',
    network: 'devnet',
    circleId: cid,
    signer: owner,
    ownerAddress: owner.address,
    keyEpoch: 1,
    keysByEpoch: new Map([[1, b1.encKey]]),
    slotKey: b1.slotKey
  });
  const mkRaw = (id, slot, tags, body, updated) => {
    const slot_tag = computeSlotTag(b1.slotKey, slot);
    const payload = encryptJsonE2E3(
      b1.encKey,
      1,
      { slot, title: slot, tags, blob_ids: [id], bytes: Buffer.byteLength(body), sha256: sha256Hex(body) },
      recordAad(cid, 1, 'ctx', slot_tag)
    );
    return { cid: id, rev: 1, slot_tag, payload, updated, pinned: false, archived: false };
  };
  const blobs = {
    1: encryptE2E3(b1.encKey, 1, 'secret-local-body', recordAad(cid, 1, 'blob')),
    2: encryptE2E3(b1.encKey, 1, 'page-one-visible', recordAad(cid, 1, 'blob')),
    3: encryptE2E3(b1.encKey, 1, 'page-two-visible', recordAad(cid, 1, 'blob'))
  };
  const records = [
    mkRaw(1, 'private/note', ['local-only'], 'secret-local-body', 300),
    mkRaw(2, 'team/a', [], 'page-one-visible', 200),
    mkRaw(3, 'team/b', [], 'page-two-visible', 100)
  ];
  const fetchedBlobs = [];
  client._read = async (method, params) => {
    if (method === 'get_contexts') return { total: records.length, epoch: 1, next_cursor: 0, contexts: records };
    if (method === 'get_blob') {
      fetchedBlobs.push(params[0]);
      return { payload: blobs[params[0]] };
    }
    return null;
  };
  const res = await dispatchRpc(
    client,
    { proposals: new Map(), nextProposalId: 1 },
    { op: 'ctx_list', params: { page: 1, limit: 1 } },
    false
  );
  assert.equal(res.total, 2);
  assert.equal(res.contexts.length, 1);
  assert.equal(res.contexts[0].slot, 'team/a');
  assert.equal(res.contexts[0].body, 'page-one-visible');
  assert.deepEqual(fetchedBlobs, [2], 'only the returned page item should fetch its blob');
});

test('v0.8.0 hardening: wire decoder & real UDS daemon reject malformed UTF-8 and FrameLineReader scales linearly', async t => {
  const badFrame = Buffer.concat([
    Buffer.from('{"v":3,"req_id":"a'),
    Buffer.from([0xff]),
    Buffer.from('","op":"ping","params":{}}')
  ]);
  assert.throws(() => decodeFrameLine(badFrame), ProtocolError);

  const reader = new FrameLineReader();
  const block = Buffer.alloc(65536, 0x61);
  const t0 = Date.now();
  for (let i = 0; i < 300; i++) reader.push(block);
  const [line] = reader.push(Buffer.from('\n'));
  assert.equal(line.length, 300 * 65536);
  assert.ok(Date.now() - t0 < 500, 'FrameLineReader large-frame buffering must stay linear');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-uds-utf8-'));
  const sockPath = path.join(tmpDir, 's.sock');
  const srv = await startSessionServer(
    { circleId: 'oct1test', network: 'devnet', signer: { address: 'oct1owner' } },
    { sockPath, ttlSec: 30, writePid: false }
  );
  t.after(async () => {
    await srv.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });
  const reply = await new Promise((resolve, reject) => {
    const s = net.createConnection(sockPath);
    let data = '';
    const payload = Buffer.concat([badFrame, Buffer.from('\n')]);
    s.on('connect', () => {
      for (let i = 0; i < payload.length; i++) s.write(payload.subarray(i, i + 1));
    });
    s.on('data', chunk => {
      data += chunk.toString('utf8');
      if (data.includes('\n')) s.end();
    });
    s.on('end', () => resolve(JSON.parse(data.trim())));
    s.on('error', reject);
  });
  assert.equal(reply.ok, false);
  assert.equal(reply.error.code, 'ERR_PROTOCOL');
});

test('v0.8.0 hardening: MCP rejects non-2.0, malformed UTF-8, suppresses notifications, and negotiates protocolVersion', async t => {
  const cliPath = path.resolve(path.dirname(new URL(import.meta.url).pathname), '../cli/cloud.js');
  const child = spawn(process.execPath, [cliPath, 'mcp-server'], { stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => child.kill('SIGKILL'));
  const lines = [];
  let buf = '';
  let wake = null;
  child.stdout.on('data', chunk => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\n')) >= 0) {
      lines.push(JSON.parse(buf.slice(0, idx)));
      buf = buf.slice(idx + 1);
      wake?.();
    }
  });
  const nextReply = async () => {
    while (!lines.length) await new Promise(r => (wake = r));
    return lines.shift();
  };

  child.stdin.write('{"jsonrpc":"1.0","id":9,"method":"ping"}\n');
  const r1 = await nextReply();
  assert.equal(r1.id, 9);
  assert.equal(r1.error.code, -32600);

  child.stdin.write(
    Buffer.concat([Buffer.from('{"jsonrpc":"2.0","id":11,"method":"p'), Buffer.from([0xff]), Buffer.from('ng"}\n')])
  );
  const r2 = await nextReply();
  assert.equal(r2.error.code, -32700);

  child.stdin.write('{"jsonrpc":"2.0","method":"tools/list"}\n{"jsonrpc":"2.0","id":10,"method":"ping"}\n');
  const r3 = await nextReply();
  assert.equal(r3.id, 10, 'notification must not receive a response before ping');
  assert.deepEqual(r3.result, {});

  child.stdin.write('{"jsonrpc":"2.0","id":12,"method":"initialize","params":{"protocolVersion":"2099-01-01"}}\n');
  const r4 = await nextReply();
  assert.notEqual(r4.result.protocolVersion, '2099-01-01');
  assert.equal(r4.result.protocolVersion, '2025-06-18');

  child.stdin.write('{"jsonrpc":"2.0","id":13,"method":"initialize","params":{"protocolVersion":"2024-11-05"}}\n');
  const r5 = await nextReply();
  assert.equal(r5.result.protocolVersion, '2024-11-05');
  child.stdin.end();
});

test('v0.8.0 hardening: runProcess timeout kills SIGTERM-ignoring child and its setsid detached descendant', async t => {
  if (process.platform === 'win32') return;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-setsid-'));
  const pidFile = path.join(tmpDir, 'gc.pid');
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const childCode = [
    "import { spawn } from 'node:child_process';",
    "import fs from 'node:fs';",
    "process.on('SIGTERM', () => {});",
    "const gc = spawn(process.execPath, ['-e', \"process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);\"], { detached: true, stdio: 'ignore' });",
    `fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));`,
    'gc.unref();',
    'setInterval(() => {}, 1000);'
  ].join('\n');
  await assert.rejects(
    () => runProcess(process.execPath, ['--input-type=module', '-e', childCode], { timeoutMs: 400 }),
    /timed out/
  );
  const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(gcPid) && gcPid > 1);
  await new Promise(r => setTimeout(r, 200));
  let alive = true;
  try {
    process.kill(gcPid, 0);
  } catch (err) {
    if (err.code === 'ESRCH') alive = false;
    else throw err;
  }
  if (alive) {
    try {
      process.kill(-gcPid, 'SIGKILL');
    } catch (err) {
      if (err.code !== 'ESRCH') throw err;
    }
  }
  assert.equal(alive, false, 'detached descendant must not survive runProcess timeout');
});
