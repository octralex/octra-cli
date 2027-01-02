import assert from 'node:assert/strict';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDispatchAccess, describeAccessScope } from '../lib/access.js';
import { createActions } from '../lib/actions.js';
import { extractExportableWalletKey } from '../lib/actions-wallet-ops.js';
import {
  codexMcpOverrideArgs,
  ensureCurrentAgentIntegration,
  isStaleAgentCliPath,
  launchAgent,
  registeredAgentCliPath
} from '../lib/agents.js';
import { chatPreview } from '../lib/chat.js';
import { generateWallet, normalizeWallet } from '../lib/crypto.js';
import { AuthError } from '../lib/errors.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { portalFrame, setupChoices } from '../lib/portal.js';
import { DEFAULT_SETTINGS, getEffectiveSettings } from '../lib/settings.js';
import { enterScreen, plain, readKeys, theme, width } from '../lib/terminal.js';
import { keyboard } from '../lib/tui-loop.js';
import { frame } from '../lib/views.js';
import { generateExternalWallet, importExternalWallet } from '../lib/wallets.js';
import { seedStarterContexts } from '../lib/wizard-finish.js';
import { openCircleBackupBriefing } from '../lib/wizard-local.js';
import { agentAccess, createWorkspace, demoWorkspace, sections } from '../lib/workspace.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CURRENT_CLI = path.join(ROOT, 'cli', 'cloud.js');

function tmpDir(t, prefix = 'octra-g4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Gate 4 #1: non-crypto local onboarding copy renders cleanly across 21x7, 40x12, 80x24, 140x36, and ASCII', () => {
  const [opt1Title, opt1Hint, opt1Note] = setupChoices[0];
  const [, opt2Hint, opt2Note] = setupChoices[1];
  assert.equal(opt1Title, 'create local workspace');
  assert.equal(opt1Hint, 'free, instant, encrypted on this device');
  assert.ok(opt1Hint.length <= 44);
  assert.equal(/[·|]/.test(opt1Hint), false);
  assert.equal(/0 OCT/i.test(opt1Hint + ' ' + opt1Note), false);
  assert.match(opt1Note, /no account, coins, or setup fees needed/i);
  assert.equal(opt2Hint, 'encrypted cloud backup, multi-device, teams');
  assert.match(opt2Note, /end-to-end encrypted on this device/i);

  for (const [w, h] of [
    [21, 7],
    [40, 12],
    [80, 24],
    [140, 36]
  ]) {
    for (const env of [{ NO_COLOR: '1' }, { OCTRA_ASCII: '1', NO_COLOR: '1' }]) {
      const t = theme(env, true, true);
      const rows = portalFrame({ mode: 'setup', version: '0.8.2', choice: 0 }, t, w, h).map(plain);
      assert.equal(rows.length, h);
      for (const row of rows) assert.ok(width(row) <= w, `row overflow at ${w}x${h}`);
      const joined = rows.join('\n');
      if (env.OCTRA_ASCII) assert.equal(/[^\x00-\x7f]/.test(joined), false, `non-ASCII leak at ${w}x${h}`);
      if (w >= 80) {
        assert.ok(joined.includes('free, instant, encrypted on this device'));
        assert.equal(/0 OCT/i.test(joined), false);
      }
    }
  }
});

test('Gate 4 #2 & #3: wide menu spacing, dynamic tab hitboxes, wide side panels, full header address, left wallet details, and Ctrl+Y', () => {
  const fullAddr = generateWallet().address;
  const circleId = generateWallet().address;
  const ethWallet = generateExternalWallet('evm');
  const makeApp = (mode = 'local') => {
    const app = createWorkspace({
      workspaceMode: mode,
      workspaceId: mode === 'local' ? 'local-demo-12345678' : circleId,
      circleId: mode === 'circle' ? circleId : '',
      workspace: 'alex',
      network: 'mainnet',
      primary: { name: 'octra', chain: 'octra', address: fullAddr, is_primary: true, has_signer: true }
    });
    app.status = {
      workspace_mode: mode,
      address: fullAddr,
      circle_id: mode === 'circle' ? circleId : '',
      balance: '12.5',
      encrypted_status: 'zero',
      meta: mode === 'circle' ? { key_epoch: 1 } : null
    };
    app.wallets.push({ name: 'eth-main', chain: 'evm', address: ethWallet.address, has_signer: true });
    app.balances.set('eth-main', { balance: '0.42', unit: 'ETH' });
    return app;
  };

  const t = theme({ NO_COLOR: '1' }, true, true);
  const localApp = makeApp('local');
  const wideRows = frame(localApp, t, 180, 36).map(plain);
  const narrowRows = frame(localApp, t, 105, 30).map(plain);

  const wideNav = wideRows.find(r => r.includes('1 home') && r.includes('8 settings')) || '';
  const narrowNav = narrowRows.find(r => r.includes('1 home') && r.includes('8 settings')) || '';
  const wideGap = wideNav.indexOf('2 wallets') - (wideNav.indexOf('1 home') + '1 home'.length);
  const narrowGap = narrowNav.indexOf('2 wallets') - (narrowNav.indexOf('1 home') + '1 home'.length);
  assert.ok(wideGap >= 4, `expected wider tab gap on 180-col screen, got ${wideGap}`);
  assert.ok(wideGap > narrowGap, `expected wide gap (${wideGap}) > narrow gap (${narrowGap})`);

  for (const w of [100, 120, 140, 180]) {
    const rendered = frame(localApp, t, w, 34).map(plain);
    for (const tab of sections) {
      const box = localApp.targets.find(b => b.tab === tab);
      assert.ok(box, `missing tab hitbox for ${tab} at w=${w}`);
      const slice = rendered[box.y].slice(box.x, box.x + box.length);
      assert.ok(slice.includes(tab), `tab hitbox mismatch for ${tab} at w=${w}: got "${slice}"`);
    }
  }

  const walletTopBorder = wideRows.find(r => r.includes('┌─ wallets')) || '';
  const boxWidth180 = walletTopBorder.indexOf('┐') - walletTopBorder.indexOf('┌') + 1;
  assert.ok(boxWidth180 >= 44 && boxWidth180 <= 56, `expected wide left panel on 180-col screen, got ${boxWidth180}`);
  const ultraWideRows = frame(localApp, t, 210, 40).map(plain);
  const ultraBorder = ultraWideRows.find(r => r.includes('┌─ wallets')) || '';
  const boxWidth210 = ultraBorder.indexOf('┐') - ultraBorder.indexOf('┌') + 1;
  assert.ok(boxWidth210 >= 50 && boxWidth210 <= 56, `expected expanded left panel on 210-col screen, got ${boxWidth210}`);

  const wideJoined = wideRows.join('\n');
  assert.ok(wideJoined.includes(fullAddr), 'full 47-char primary Octra address must appear in wide header');
  assert.ok(wideJoined.includes('12.5 OCT'), 'primary wallet balance must appear in left wallets panel');
  assert.ok(wideJoined.includes(fullAddr.slice(0, 9)), 'primary wallet short address must appear in left wallets panel');
  assert.ok(
    wideJoined.includes(ethWallet.address.slice(0, 9)),
    'secondary wallet short address must appear in left wallets panel'
  );
  assert.ok(wideJoined.includes('ctrl+y copy OCT addr'), 'bottom shortcut bar must surface ctrl+y copy OCT addr');

  const circleApp = makeApp('circle');
  const circleWide = frame(circleApp, t, 180, 36).map(plain);
  assert.ok(circleWide.join('\n').includes(fullAddr), 'Circle mode wide header must also show full primary Octra address');

  const narrowHead = frame(localApp, t, 88, 24).map(plain)[0] || '';
  assert.equal(narrowHead.includes(fullAddr), false, 'narrow header should fall back from full 47-char address');

  const renderedWide = frame(localApp, t, 180, 36).map(plain);
  const addrHit = localApp.targets.find(b => b.copyAddr);
  assert.ok(addrHit, 'header address click hitbox must be registered');
  assert.equal(renderedWide[addrHit.y].slice(addrHit.x, addrHit.x + addrHit.length), fullAddr);

  let copiedViaClick = false;
  const kb = keyboard(
    localApp,
    { submit() {}, refresh() {}, loadDetail() {}, activate() {}, newItem() {}, setDefault() {}, cycleAgent() {} },
    {
      open() {},
      draw() {},
      notify() {},
      task: fn => fn(),
      dialog: async () => null,
      previewChat: async () => null,
      quit() {},
      height: () => 36,
      copyAddress: () => (copiedViaClick = true)
    }
  );
  kb.click({ x: addrHit.x + 2, y: addrHit.y });
  assert.equal(copiedViaClick, true, 'clicking header address hitbox must invoke copyAddress');

  const keys = [];
  const reader = readKeys(k => keys.push(k));
  reader.feed(Buffer.from([25]));
  reader.stop();
  assert.deepEqual(keys, [{ name: 'copyaddr' }], 'Ctrl+Y (ASCII 25) must map to copyaddr');

  localApp.tab = 'wallets';
  const browseWide = frame(localApp, t, 180, 36).map(plain);
  const splitRow = browseWide.find(r => r.includes('│')) || '';
  const barCol = splitRow.indexOf('│');
  assert.ok(barCol > 46, `expected browse left pane to widen past 43 on 180-col screen, got bar at col ${barCol}`);

  const asciiTheme = theme({ OCTRA_ASCII: '1', NO_COLOR: '1' }, true, true);
  localApp.tab = 'home';
  const asciiOut = frame(localApp, asciiTheme, 180, 36).map(plain).join('\n');
  assert.equal(/[^\x00-\x7f]/.test(asciiOut), false, 'ASCII mode frame must contain strictly 7-bit ASCII');
});

test('Gate 4 #4: mouse defaults off with fixed alternate screen and toggles cleanly', t => {
  assert.equal(DEFAULT_SETTINGS.mouse, false);
  const stateDir = tmpDir(t, 'octra-g4-mouse-');
  assert.equal(getEffectiveSettings({ stateDir, env: {} }).mouse, false);
  assert.equal(getEffectiveSettings({ stateDir, env: { OCTRA_MOUSE: '1' } }).mouse, true);

  const stdin = Object.assign(new EventEmitter(), {
    isTTY: true,
    isRaw: false,
    setRawMode(v) {
      this.isRaw = v;
    },
    resume() {},
    pause() {}
  });
  let out = '';
  const stdout = Object.assign(new EventEmitter(), {
    isTTY: true,
    columns: 120,
    rows: 30,
    write(chunk) {
      out += String(chunk);
    }
  });
  const leave = enterScreen(() => {}, { stdin, stdout, clicks: true, mouse: false });
  assert.equal(out.includes('\x1b[?1049h'), true, 'alternate screen must be entered');
  assert.equal(out.includes('\x1b[?1000h'), false, 'mouse capture must stay off by default');
  assert.equal(out.includes('\x1b[?1006h'), false, 'SGR mouse mode must stay off by default');

  out = '';
  leave.setMouse(true);
  assert.equal(out.includes('\x1b[?1000h\x1b[?1006h'), true, 'toggling mouse on enables mouse capture');
  out = '';
  leave.setMouse(false);
  assert.equal(out.includes('\x1b[?1000l'), true, 'toggling mouse off restores native text selection');
  leave();
});

test('Gate 4 #5: local workspace allows codex/agy/kimi/custom CLI directly while Circle mode and agent subprocesses stay fail-closed', async () => {
  const custom = [{ id: 'mycli', type: 'cli', manifest: { type: 'cli' } }];
  for (const agentId of ['codex', 'agy', 'kimi', 'mycli']) {
    const localRes = checkDispatchAccess({ agentId, customAgents: custom, workspaceMode: 'local' });
    assert.equal(localRes.ok, true, `${agentId} must be allowed directly in local workspace`);
    assert.equal(localRes.mode, 'local-workspace');
    assert.equal(describeAccessScope({ agentId, customAgents: custom, workspaceMode: 'local' }), 'local workspace');

    const circleRes = checkDispatchAccess({ agentId, customAgents: custom, workspaceMode: 'circle' });
    assert.equal(circleRes.ok, false, `${agentId} must remain blocked in Circle mode`);
    assert.equal(circleRes.code, 'CIRCLE_ONLY_UNSUPPORTED');
    assert.equal(describeAccessScope({ agentId, customAgents: custom, workspaceMode: 'circle' }), 'circle-only unverified');
  }

  const prevAgent = process.env.OCTRA_AGENT;
  try {
    process.env.OCTRA_AGENT = 'codex';
    const subRes = checkDispatchAccess({ agentId: 'codex', workspaceMode: 'local' });
    assert.equal(subRes.ok, false, 'agent subprocess must never escalate access even in local workspace');
    assert.equal(subRes.code, 'CIRCLE_ONLY_UNSUPPORTED');
  } finally {
    if (prevAgent === undefined) delete process.env.OCTRA_AGENT;
    else process.env.OCTRA_AGENT = prevAgent;
  }

  const localApp = createWorkspace({ workspaceMode: 'local', workspaceId: 'local-12345678', activeAgent: 'codex' });
  assert.equal(describeAccessScope(agentAccess(localApp, 'codex')), 'local workspace');
  const preview = chatPreview(localApp, null);
  assert.equal(preview.fields.find(([k]) => k === 'scope')?.[1], 'local workspace');

  await assert.rejects(
    launchAgent('codex', {
      client: { circleId: generateWallet().address, workspaceMode: 'circle' },
      prompt: 'hi',
      printMode: true
    }),
    err => err.code === 'CIRCLE_ONLY_UNSUPPORTED'
  );
});

test('Gate 4 #6: export private key works for primary Octra and secondary Octra/EVM/Solana signers, excludes watch-only, and isolates MCP', async t => {
  const home = tmpDir(t, 'octra-g4-export-');
  const pw = 'gate4-wallet-export-pw-123';
  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'KeyExport',
    handle: 'alex',
    password: pw,
    stateDir: home
  });
  t.after(() => client.wipeKeys());

  const secOct = await client.createWallet({ name: 'oct-two', chain: 'octra' });
  const secEvm = await client.createWallet({ name: 'evm-ops', chain: 'evm' });
  const secSol = await client.createWallet({ name: 'sol-ops', chain: 'solana' });
  const watchAddr = generateExternalWallet('evm').address;
  await client.addWatchWallet({ name: 'evm-watch', chain: 'evm', address: watchAddr });

  const { primary_wallet: primary, wallets: secondary } = await client.listWallets();
  const wallets = [primary, ...secondary];
  const oct2 = wallets.find(w => w.name === secOct.name);
  const evmW = wallets.find(w => w.name === secEvm.name);
  const solW = wallets.find(w => w.name === secSol.name);
  const watchW = wallets.find(w => w.name === 'evm-watch');

  const expPrimary = await extractExportableWalletKey(client, primary);
  assert.equal(expPrimary.secret, client.signer.privB64);
  assert.equal(normalizeWallet({ private_key: expPrimary.secret }).address, primary.address);
  assert.equal(importExternalWallet({ chain: 'octra', secretInput: expPrimary.secret }).address, primary.address);

  const expOct2 = await extractExportableWalletKey(client, oct2);
  assert.equal(importExternalWallet({ chain: 'octra', secretInput: expOct2.secret }).address, oct2.address);

  const expEvm = await extractExportableWalletKey(client, evmW);
  assert.match(expEvm.secret, /^0x[0-9a-f]{64}$/);
  assert.equal(importExternalWallet({ chain: 'evm', secretInput: expEvm.secret }).address, evmW.address);

  const expSol = await extractExportableWalletKey(client, solW);
  assert.match(expSol.secret, /^[1-9A-HJ-NP-Za-km-z]{80,92}$/);
  assert.equal(importExternalWallet({ chain: 'solana', secretInput: expSol.secret }).address, solW.address);

  await assert.rejects(() => extractExportableWalletKey(client, watchW), /watch-only/);

  await assert.rejects(
    () => client.getSecret(evmW.name, { callerRole: 'agent' }),
    err => err instanceof AuthError && /access denied|owner-only|wallet/i.test(err.message),
    'agent role must still be denied wallet secrets'
  );

  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    workspace: 'KeyExport',
    network: 'mainnet',
    primary
  });
  app.wallets = wallets;
  app.tab = 'wallets';

  const pickCalls = [];
  const infoCalls = [];
  const copied = [];
  const feedLog = [];
  let confirmReply = true;
  const pickQueue = [];
  const actions = createActions(app, {
    client,
    draw() {},
    open() {},
    notify() {},
    feed(kind, text) {
      feedLog.push({ kind, text });
    },
    clearFeed() {},
    busy() {},
    task: fn => fn(),
    quit() {},
    height: () => 30,
    ask: async () => '',
    confirm: async () => confirmReply,
    info: async (title, desc, fields, timeout) => {
      infoCalls.push({ title, desc, fields, timeout });
      return null;
    },
    pick: async (title, options) => {
      pickCalls.push({ title, values: options.map(o => o.value) });
      return pickQueue.shift();
    },
    copyField: val => {
      copied.push(val);
      return { ok: true, method: 'mock' };
    },
    dialog: async () => null,
    previewChat: async () => null
  });

  app.cursor.wallets = wallets.indexOf(watchW);
  pickQueue.push(undefined);
  await actions.activate();
  assert.equal(pickCalls.at(-1).values.includes('export_key'), false, 'watch-only wallet must not offer export_key');

  app.cursor.wallets = wallets.indexOf(primary);
  confirmReply = false;
  pickQueue.push('export_key');
  await actions.activate();
  assert.equal(infoCalls.length, 0, 'cancelling confirm must abort key export');
  assert.equal(copied.length, 0, 'cancelling confirm must not copy key');

  confirmReply = true;
  pickQueue.push('export_key', 'reveal');
  await actions.activate();
  assert.equal(pickCalls.at(-2).values.includes('export_key'), true, 'primary wallet must offer export_key');
  assert.equal(infoCalls.at(-1).timeout, 20000, 'reveal option must auto-hide after 20s');
  assert.equal(infoCalls.at(-1).fields.find(([k]) => k === 'private key')?.[1], expPrimary.secret);
  assert.equal(feedLog.length, 0, 'raw private key must never be written to chat feed');

  app.cursor.wallets = wallets.indexOf(solW);
  pickQueue.push('export_key', 'copy');
  await actions.activate();
  assert.equal(copied.at(-1), expSol.secret, 'copy option must copy canonical base58 Solana keypair');
  assert.equal(feedLog.length, 0, 'copying private key must never write to chat feed');

  const demoApp = demoWorkspace();
  demoApp.tab = 'wallets';
  const demoInfos = [];
  const demoActions = createActions(demoApp, {
    client: null,
    draw() {},
    open() {},
    notify() {},
    feed() {},
    clearFeed() {},
    busy() {},
    task: fn => fn(),
    quit() {},
    height: () => 30,
    ask: async () => '',
    confirm: async () => {
      throw new Error('confirm should not run in demo mode');
    },
    info: async title => {
      demoInfos.push(title);
      return null;
    },
    pick: async () => 'export_key',
    dialog: async () => null,
    previewChat: async () => null
  });
  await demoActions.activate();
  assert.match(demoInfos.at(-1), /offline preview.*export private key/i);
});

test('Gate 4 #7: mainnet is the default across starter notes and backup briefing (with devnet respected when switched)', async () => {
  const written = [];
  await seedStarterContexts(
    {
      circleId: generateWallet().address,
      signer: { address: generateWallet().address },
      async getContext() {
        return null;
      },
      async putContext(item) {
        written.push(item);
      }
    },
    { cloudName: 'Mainnet Default' }
  );
  const decisions = written.find(x => x.slot === 'memory/decisions');
  assert.ok(decisions?.body.includes('on mainnet'), 'seedStarterContexts must default networkId to mainnet');

  const picks = [];
  const res = await openCircleBackupBriefing({
    client: { workspaceMode: 'local', network: 'devnet', signer: { address: generateWallet().address } },
    pick: async title => {
      picks.push(title);
      return 'stay';
    }
  });
  assert.equal(res, false);
  assert.deepEqual(picks, ['back up to an encrypted octra circle']);
});

test('Gate 4 #8: stale Codex, Agy, and Kimi MCP/skill paths auto-heal on launch and Codex receives per-invocation -c overrides', async t => {
  const staleNpxPath = '/tmp/stale-npx-cache/node_modules/octra-cli/cli/cloud.mjs';
  assert.equal(
    registeredAgentCliPath('codex', JSON.stringify({ transport: { command: 'node', args: [staleNpxPath, 'mcp-server'] } })),
    staleNpxPath
  );
  assert.equal(registeredAgentCliPath('codex', `octra\n  enabled: true\n  args: ${staleNpxPath} mcp-server\n`), staleNpxPath);
  assert.equal(
    registeredAgentCliPath('agy', `NAME   TYPE   STATUS   COMMAND/URL\noctra  stdio  enabled  node ${staleNpxPath} mcp-server\n`),
    staleNpxPath
  );
  assert.equal(isStaleAgentCliPath(staleNpxPath, CURRENT_CLI), true);
  assert.equal(isStaleAgentCliPath(CURRENT_CLI, CURRENT_CLI), false);
  assert.equal(isStaleAgentCliPath(path.join(ROOT, 'cli', 'cloud.mjs'), CURRENT_CLI), true);

  const override = codexMcpOverrideArgs('/tmp/dir with space/cli/cloud.js', '/opt/bin/node');
  assert.deepEqual(override, [
    '-c',
    'mcp_servers.octra.command="/opt/bin/node"',
    '-c',
    'mcp_servers.octra.args=["/tmp/dir with space/cli/cloud.js","mcp-server"]'
  ]);

  const root = fs.mkdtempSync(path.join('/tmp', 'og4-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fakeBin = path.join(root, 'b');
  const stateDir = path.join(root, 's');
  fs.mkdirSync(fakeBin, { recursive: true });
  const logFile = path.join(root, 'agent-invocations.jsonl');
  const regFile = path.join(root, 'mcp-registered.json');
  fs.writeFileSync(regFile, JSON.stringify({ codex: staleNpxPath, agy: staleNpxPath }));

  const makeStub = agentName => {
    const script = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
const reg = JSON.parse(fs.readFileSync(${JSON.stringify(regFile)}, 'utf8'));
const log = entry => fs.appendFileSync(${JSON.stringify(logFile)}, JSON.stringify({ agent: ${JSON.stringify(agentName)}, ...entry }) + '\\n');
if (args[0] === 'login') {
  console.log(${JSON.stringify(agentName === 'codex' ? 'Logged in as test' : 'signed in')});
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'get') {
  console.log('octra\\n  enabled: true\\n  command: node\\n  args: ' + reg.codex + ' mcp-server');
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'list') {
  console.log('NAME   TYPE   STATUS   COMMAND/URL\\noctra  stdio  enabled  node ' + reg.agy + ' mcp-server');
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'remove') {
  log({ op: 'mcp-remove', args });
  process.exit(0);
}
if (args[0] === 'mcp' && args[1] === 'add') {
  const sep = args.indexOf('--');
  const cliArg = sep >= 0 ? args[sep + 2] : '';
  reg[${JSON.stringify(agentName)}] = cliArg;
  fs.writeFileSync(${JSON.stringify(regFile)}, JSON.stringify(reg));
  log({ op: 'mcp-add', args, cliArg });
  process.exit(0);
}
log({
  op: 'run',
  args,
  env: {
    OCTRA_SOCK: process.env.OCTRA_SOCK || '',
    OCTRA_WORKSPACE: process.env.OCTRA_WORKSPACE || '',
    OCTRA_CIRCLE: process.env.OCTRA_CIRCLE || '',
    OCTRA_CLOUD_CIRCLE: process.env.OCTRA_CLOUD_CIRCLE || ''
  }
});
if (${JSON.stringify(agentName === 'agy')}) console.log(JSON.stringify({ result: 'agy ok' }));
else console.log('codex ok');
`;
    const p = path.join(fakeBin, agentName);
    fs.writeFileSync(p, script, { mode: 0o755 });
  };
  makeStub('codex');
  makeStub('agy');

  const prevPath = process.env.PATH;
  const prevHome = process.env.OCTRA_HOME;
  const prevUserHome = process.env.HOME;
  process.env.PATH = fakeBin + path.delimiter + prevPath;
  process.env.OCTRA_HOME = stateDir;
  process.env.HOME = root;
  t.after(() => {
    process.env.PATH = prevPath;
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    if (prevUserHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevUserHome;
  });

  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'McpHeal',
    handle: 'alex',
    password: 'gate4-mcp-heal-password-123',
    stateDir
  });
  t.after(() => client.wipeKeys());

  const agyRes = await launchAgent('agy', { client, cloudCliPath: CURRENT_CLI, prompt: 'ping agy', printMode: true });
  assert.equal(agyRes.code, 0);
  assert.equal(agyRes.accessMode, 'local-workspace');

  const codexRes = await launchAgent('codex', { client, cloudCliPath: CURRENT_CLI, prompt: 'ping codex', printMode: true });
  assert.equal(codexRes.code, 0);
  assert.equal(codexRes.accessMode, 'local-workspace');

  const finalReg = JSON.parse(fs.readFileSync(regFile, 'utf8'));
  assert.equal(finalReg.agy, CURRENT_CLI, 'agy MCP registration must auto-heal to current cli/cloud.js');
  assert.equal(finalReg.codex, CURRENT_CLI, 'codex MCP registration must auto-heal to current cli/cloud.js');

  const events = fs
    .readFileSync(logFile, 'utf8')
    .trim()
    .split('\n')
    .map(l => JSON.parse(l));
  const agyAdd = events.findIndex(e => e.agent === 'agy' && e.op === 'mcp-add');
  const agyRun = events.findIndex(e => e.agent === 'agy' && e.op === 'run');
  assert.ok(agyAdd >= 0 && agyRun > agyAdd, 'agy stale MCP registration must refresh BEFORE spawning agy');

  const codexRun = events.find(e => e.agent === 'codex' && e.op === 'run');
  assert.ok(codexRun, 'codex must be spawned');
  assert.ok(
    codexRun.args.includes('mcp_servers.octra.command=' + JSON.stringify(process.execPath)),
    'codex must receive per-invocation -c command override'
  );
  assert.ok(
    codexRun.args.includes('mcp_servers.octra.args=' + JSON.stringify([CURRENT_CLI, 'mcp-server'])),
    'codex must receive per-invocation -c args override'
  );
  for (const runEv of [events[agyRun], codexRun]) {
    assert.ok(runEv.env.OCTRA_SOCK, 'MCP isolation must provide OCTRA_SOCK');
    assert.equal(runEv.env.OCTRA_WORKSPACE, client.workspaceId, 'MCP isolation must pin OCTRA_WORKSPACE');
    assert.equal(runEv.env.OCTRA_CIRCLE, '', 'local mode must strip OCTRA_CIRCLE');
    assert.equal(runEv.env.OCTRA_CLOUD_CIRCLE, '', 'local mode must strip OCTRA_CLOUD_CIRCLE');
  }

  const kimiSkill = path.join(root, '.kimi-code', 'skills', 'octra', 'SKILL.md');
  fs.mkdirSync(path.dirname(kimiSkill), { recursive: true });
  fs.writeFileSync(kimiSkill, `node ${staleNpxPath} status\n`);
  const kimiHeal = ensureCurrentAgentIntegration('kimi', CURRENT_CLI);
  assert.equal(kimiHeal.refreshed, true, 'stale kimi SKILL.md must auto-heal to current cli/cloud.js');
  assert.equal(registeredAgentCliPath('kimi'), CURRENT_CLI);
});
