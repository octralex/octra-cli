import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createActions } from '../lib/actions.js';
import { buildCloudBriefing } from '../lib/agents.js';
import { formatAgentMessage, parseInlineSpans } from '../lib/chat-format.js';
import { generateWallet } from '../lib/crypto.js';
import { conversationRows } from '../lib/desktop.js';
import { executeIntent, parseIntent } from '../lib/intents.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { GRAD_SCHEMA, saveGraduationJournal } from '../lib/local-graduate-journal.js';
import { localStorePaths, withFileLock } from '../lib/local-store-io.js';
import { NETWORKS } from '../lib/networks.js';
import {
  ARKENSTONE_ORACLE_PROGRAM,
  clearOctPriceCache,
  fetchOctPrice,
  formatOctUsd,
  formatUsdPrice,
  parseArkenstonePrice
} from '../lib/octra-price.js';
import { buildAgentsPlaybook } from '../lib/playbook.js';
import { portalFrame, portalSelectFrame, setupChoices } from '../lib/portal.js';
import { isRetryableRpcError, Rpc } from '../lib/rpc-core.js';
import { plain, theme, width } from '../lib/terminal.js';
import { keyboard } from '../lib/tui-loop.js';
import { detailLines, frame } from '../lib/views.js';
import { CIRCLE_BACKUP_BRIEFING, LOCAL_HEADER_CTA, openCircleBackupBriefing } from '../lib/wizard-local.js';
import { createWorkspace, demoWorkspace, getWalletCache, indexOfItem, sectionItems } from '../lib/workspace.js';
import { buildDeleteLocalPrompt, workspaceLauncherChoices } from '../lib/workspace-launcher.js';
import { deleteLocalStoreSafely, loadWorkspaces, reserveRegistrySlot } from '../lib/workspace-registry.js';
import { commands } from '../lib/workspace-state.js';
import { mockPinnedHttp } from './mock-http.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI_PATH = path.join(ROOT, 'cli', 'cloud.js');

function tmpDir(t, prefix = 'octra-g4p-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('Polish #1: /backup primary command, /upgrade-to-circle alias, CLI blockedCmd for agents, and separator-free amber CTA', async t => {
  const home = tmpDir(t);
  const blocked = spawnSync(process.execPath, [CLI_PATH, 'backup', '--json'], {
    env: { ...process.env, OCTRA_HOME: home, OCTRA_AGENT: 'codex' },
    encoding: 'utf8'
  });
  assert.notEqual(blocked.status, 0);
  assert.match(blocked.stderr + blocked.stdout, /requires the owner terminal/i);

  const blockedAlias = spawnSync(process.execPath, [CLI_PATH, 'upgrade-to-circle', '--json'], {
    env: { ...process.env, OCTRA_HOME: home, OCTRA_AGENT: 'claude' },
    encoding: 'utf8'
  });
  assert.notEqual(blockedAlias.status, 0);
  assert.match(blockedAlias.stderr + blockedAlias.stdout, /requires the owner terminal/i);

  const cliBackup = spawnSync(process.execPath, [CLI_PATH, 'backup', '--json'], {
    env: { ...process.env, OCTRA_HOME: home },
    encoding: 'utf8'
  });
  assert.notEqual(cliBackup.status, 0);
  assert.match(cliBackup.stderr + cliBackup.stdout, /local workspace/i);

  const helpOut = spawnSync(process.execPath, [CLI_PATH, 'help', 'backup'], {
    env: { ...process.env, OCTRA_HOME: home },
    encoding: 'utf8'
  });
  assert.equal(helpOut.status, 0);
  assert.match(helpOut.stdout, /octra backup/i);
  assert.match(helpOut.stdout, /upgrade-to-circle/i);

  assert.ok(
    commands.some(c => c.cmd === 'backup'),
    '/backup must be in TUI slash commands'
  );
  assert.ok(
    commands.some(c => c.cmd === 'upgrade-to-circle'),
    '/upgrade-to-circle alias must remain in slash commands'
  );

  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: 'local-12345678',
    network: 'mainnet',
    primary: { name: 'octra', chain: 'octra', address: generateWallet().address, is_primary: true, has_signer: true }
  });
  const tm = theme({ NO_COLOR: '1' }, true, true);
  const rendered = frame(app, tm, 140, 32).map(plain).join('\n');
  assert.ok(rendered.includes(`${LOCAL_HEADER_CTA}   press 8 (settings) or run /backup`));
  const bannerRow = rendered.split('\n').find(r => r.includes(LOCAL_HEADER_CTA)) || '';
  assert.equal(/[·|]/.test(bannerRow), false, 'amber CTA bar must have zero dot or pipe separators');

  const picks = [];
  const actions = createActions(app, {
    client: {
      workspaceMode: 'local',
      workspaceId: 'local-12345678',
      network: 'mainnet',
      signer: { address: app.wallets[0].address }
    },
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
    confirm: async () => false,
    info: async () => null,
    pick: async (title, options, desc, initial, layout) => {
      picks.push({ title, options, desc, initial, layout });
      return 'stay';
    },
    dialog: async () => null,
    previewChat: async () => null
  });
  await actions.submit('/backup');
  await actions.submit('/upgrade-to-circle');
  assert.equal(picks.length, 2);
  assert.equal(picks[0].title, picks[1].title);
});

test('Polish #2 & #3: unmistakable encrypted Circle copy and structured bold-heading sections in dialogs and portal', () => {
  assert.equal(setupChoices[1][0], 'create encrypted circle');
  assert.equal(setupChoices[1][1], 'encrypted cloud backup, multi-device, teams');
  assert.match(setupChoices[1][2], /end-to-end encrypted on this device before saving to octra/i);
  assert.equal(setupChoices[2][1], 'encrypted backup file or circle password');
  for (const [, hint] of setupChoices) {
    assert.ok(hint.length <= 44, `hint exceeds 44 chars: ${hint}`);
    assert.equal(/[·|]/.test(hint), false, `hint must not contain dot or pipe: ${hint}`);
  }

  const tm = theme({ COLORTERM: 'truecolor' }, true, true);
  const welcome = portalFrame({ mode: 'setup', version: '0.8.2', choice: 0 }, tm, 100, 30).map(plain).join('\n');
  assert.ok(welcome.includes('encrypted agents, wallets and secrets on octra'));
  assert.ok(welcome.includes('create encrypted circle'));

  const launcher = workspaceLauncherChoices(
    [{ workspace_id: 'oct' + '1'.repeat(44), workspace_name: 'Team', workspace_mode: 'circle', network: 'mainnet' }],
    ''
  );
  assert.match(launcher[0].hint, /encrypted circle/i);
  assert.equal(launcher.find(x => x.value === 'new_circle')?.label, '+ create encrypted circle');

  const app = createWorkspace({ workspaceMode: 'local', workspaceId: 'local-12345678', network: 'mainnet' });
  app.dialog = {
    type: 'pick',
    index: 0,
    scroll: 0,
    title: 'back up to an encrypted octra circle',
    description: 'reuses your existing local octra wallet.',
    sections: CIRCLE_BACKUP_BRIEFING,
    options: [
      { value: 'continue', label: 'continue to encrypted circle backup' },
      { value: 'stay', label: 'stay local' }
    ]
  };
  const dlgRows = frame(app, tm, 110, 40);
  const dlgPlain = dlgRows.map(plain);
  const encIdx = dlgPlain.findIndex(r => r.trim() === 'encrypted on this device first');
  const pubIdx = dlgPlain.findIndex(r => r.trim() === 'public onchain metadata');
  assert.ok(encIdx > 0 && pubIdx > encIdx + 1, 'sections must render with headings and spacer lines');
  assert.equal(dlgPlain[pubIdx - 1].trim(), '', 'blank spacer line must separate structured sections');
  assert.ok(dlgRows[encIdx].includes('\x1b[1m'), 'section heading must be bold styled');

  const portalRows = portalSelectFrame(
    {
      version: '0.8.2',
      title: 'back up to an encrypted octra circle',
      subtitle: 'reuses your existing local octra wallet.',
      sections: CIRCLE_BACKUP_BRIEFING,
      choices: [{ value: 'continue', label: 'continue' }],
      index: 0
    },
    tm,
    110,
    40
  );
  const portalPlain = portalRows.map(plain);
  const pHead = portalPlain.findIndex(r => r.trim() === 'cost and workspace switch');
  assert.ok(pHead > 0 && portalRows[pHead].includes('\x1b[1m'), 'portal structured section heading must be bold');
});

test('Polish #4: standardized agent markdown formatting renders bold, inline code, headings, and bullets with exact widths and clean escapes', () => {
  const spans = parseInlineSpans('Use **`/backup`** or **multi word bold** and `keep **literal** code` here.');
  assert.ok(spans.some(s => s.style === 'bold' && s.text === 'multi word bold'));
  assert.ok(spans.some(s => s.style === 'code' && s.text === 'keep **literal** code'));

  const sample = [
    '### Backup Steps',
    '- Run `/backup` in the **octra terminal right now** to begin an **encrypted backup spanning multiple wrapped lines**.',
    '* Keep `graduation.json` intact if paused.',
    '```',
    'octra backup --mainnet',
    '```'
  ].join('\n');

  for (const [env, isAscii] of [
    [{ COLORTERM: 'truecolor' }, false],
    [{ NO_COLOR: '1' }, false],
    [{ OCTRA_ASCII: '1', NO_COLOR: '1' }, true]
  ]) {
    const t = theme(env, true, true);
    const w = 42;
    const lines = formatAgentMessage(sample, t, w);
    const joinedPlain = lines.map(plain).join('\n');
    assert.equal(joinedPlain.includes('**'), false, 'raw ** asterisks must never appear');
    assert.equal(joinedPlain.includes('###'), false, 'raw ### heading prefix must never appear');
    assert.ok(joinedPlain.includes('Backup Steps'));
    assert.ok(joinedPlain.includes('/backup'));
    assert.ok(joinedPlain.includes(isAscii ? '- Run /backup' : '• Run /backup'));
    if (isAscii) assert.equal(/[^\x00-\x7f]/.test(joinedPlain), false);
    for (const line of lines) {
      assert.ok(width(line) <= w, `wrapped markdown line overflowed width ${w}: "${plain(line)}"`);
      if (t.depth > 0 && line.includes('\x1b[')) {
        const opens = (line.match(/\x1b\[[1-9][\d;]*m/g) || []).length;
        const closes = (line.match(/\x1b\[0m/g) || []).length;
        assert.equal(opens, closes, `unbalanced ANSI escape codes on line: ${JSON.stringify(line)}`);
      }
    }
  }

  const tColor = theme({ COLORTERM: 'truecolor' }, true, true);
  const rows = conversationRows(
    [
      { kind: 'you / claude', text: 'literal **user** text' },
      { kind: 'claude', text: 'Agent says **encrypted** with `/backup`.' }
    ],
    tColor,
    80
  );
  const renderedPlain = rows.map(plain).join('\n');
  assert.ok(renderedPlain.includes('literal **user** text'), 'user messages must remain literal');
  assert.ok(renderedPlain.includes('Agent says encrypted with /backup.'), 'agent bold/code markers must render cleanly');
  assert.equal(renderedPlain.includes('**encrypted**'), false);
});

test('Polish #5: backup intent parsing, TUI /do routing, safe MCP guidance without spending, and agent docs', async () => {
  for (const phrase of [
    'backup',
    'back up',
    'backup workspace',
    'back up to circle',
    'upgrade to circle',
    'graduate to circle',
    'please back up my local workspace to an encrypted octra circle'
  ]) {
    assert.deepEqual(parseIntent(phrase), { action: 'backup_circle' }, `failed to parse: ${phrase}`);
  }

  const localAddr = generateWallet().address;
  const localRes = await executeIntent(
    { workspaceMode: 'local', network: 'mainnet', primaryOctraWalletMeta: () => ({ address: localAddr }) },
    'backup workspace'
  );
  assert.equal(localRes.ok, true);
  assert.equal(localRes.result.workspace_mode, 'local');
  assert.equal(localRes.result.owner_only, true);
  assert.equal(localRes.result.owner_commands.tui, '/backup');
  assert.equal(localRes.result.owner_commands.cli, 'octra backup');
  assert.equal(localRes.result.recommended_fund_oct, '10');

  const circleId = generateWallet().address;
  const circleRes = await executeIntent({ workspaceMode: 'circle', circleId }, 'back up to circle');
  assert.equal(circleRes.result.already_backed_up, true);
  assert.equal(circleRes.result.circle_id, circleId);

  let openedBackup = false;
  const app = createWorkspace({ workspaceMode: 'local', workspaceId: 'local-12345678', network: 'mainnet' });
  const actions = createActions(app, {
    client: { workspaceMode: 'local', workspaceId: 'local-12345678', network: 'mainnet', signer: { address: localAddr } },
    runUpgradeToCircle: async () => (openedBackup = true),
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
    confirm: async () => false,
    info: async () => null,
    pick: async () => 'continue',
    dialog: async () => null,
    previewChat: async () => null
  });
  await actions.submit('/do backup workspace');
  assert.equal(openedBackup, true, '/do backup workspace in TUI must open the owner backup briefing');

  const playbook = buildAgentsPlaybook({ cloudName: 'MyWS', networkId: 'mainnet' });
  assert.match(playbook, /\/backup/);
  assert.match(playbook, /10 OCT/);
  assert.match(playbook, /AES-256-GCM/);

  const localBrief = buildCloudBriefing({
    workspaceMode: 'local',
    workspaceId: 'local-12345678',
    agentId: 'codex',
    networkId: 'mainnet'
  });
  assert.match(localBrief, /\/backup/);
  assert.match(localBrief, /graduation\.json/);

  const skillMd = fs.readFileSync(path.join(ROOT, 'skills', 'octra', 'SKILL.md'), 'utf8');
  assert.match(skillMd, /\/backup/);
  assert.match(skillMd, /10 OCT/);
});

test('Polish #6 & #7: live Arkenstone onchain oracle, 5m cache + 55s failure cooldown, zero-network local boot, unchecked primary honesty, and 10 OCT recommendation', async t => {
  assert.equal(NETWORKS.mainnet.recommended_fund_oct, '10');
  assert.equal(parseArkenstonePrice({ result: { result: '1455956' } }), 0.01455956);
  assert.equal(parseArkenstonePrice({ result: { result: '0' } }), null);
  assert.equal(parseArkenstonePrice({ error: { code: -32005 } }), null);
  assert.equal(formatUsdPrice(0.01455956), '$0.0146');
  assert.equal(formatOctUsd('10', 0.01455956), '~$0.15');

  clearOctPriceCache();
  let calls = 0;
  let nowVal = 1_000_000;
  const stubRpc = {
    async call(method, params) {
      calls++;
      assert.equal(method, 'octra_programCall');
      assert.deepEqual(params, [ARKENSTONE_ORACLE_PROGRAM, 'get_price', ['oct-usd', 60]]);
      return { result: { result: '1455956' } };
    }
  };
  assert.equal(await fetchOctPrice({ network: 'devnet', rpc: stubRpc, now: () => nowVal }), null);
  assert.equal(calls, 0, 'devnet must skip mainnet oracle completely');

  const q1 = await fetchOctPrice({ network: 'mainnet', rpc: stubRpc, now: () => nowVal });
  assert.equal(q1.priceUsd, 0.01455956);
  assert.equal(calls, 1);

  nowVal += 60_000;
  const q2 = await fetchOctPrice({ network: 'mainnet', rpc: stubRpc, now: () => nowVal });
  assert.equal(q2.priceUsd, 0.01455956);
  assert.equal(calls, 1, 'quote must be cached for 5 minutes');

  clearOctPriceCache();
  let failCalls = 0;
  const failingRpc = {
    async call() {
      failCalls++;
      throw new Error('rpc offline');
    }
  };
  assert.equal(await fetchOctPrice({ network: 'mainnet', rpc: failingRpc, now: () => nowVal }), null);
  assert.equal(failCalls, 1);
  nowVal += 30_000;
  assert.equal(await fetchOctPrice({ network: 'mainnet', rpc: failingRpc, now: () => nowVal }), null);
  assert.equal(failCalls, 1, 'failed oracle lookups must be throttled for >=55s');
  nowVal += 30_000;
  assert.equal(await fetchOctPrice({ network: 'mainnet', rpc: failingRpc, now: () => nowVal }), null);
  assert.equal(failCalls, 2);

  const prevOffline = process.env.OCTRA_OFFLINE;
  t.after(() => {
    if (prevOffline === undefined) delete process.env.OCTRA_OFFLINE;
    else process.env.OCTRA_OFFLINE = prevOffline;
  });
  delete process.env.OCTRA_OFFLINE;

  const home = tmpDir(t, 'octra-g4p-zero-net-');
  let httpHits = 0;
  mockPinnedHttp(t, async () => {
    httpHits++;
    throw new Error('offline path must not touch network');
  });
  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'ZeroNet',
    handle: 'alex',
    password: 'zero-network-local-boot-123',
    stateDir: home
  });
  t.after(() => client.wipeKeys());
  const unlocked = await LocalWorkspaceClient.unlock({
    workspaceId: client.workspaceId,
    password: 'zero-network-local-boot-123',
    stateDir: home
  });
  const localStat = await unlocked.getStatus();
  unlocked.wipeKeys();
  assert.equal(localStat.balance, null);
  assert.equal(localStat.encrypted_status, 'local_offline');
  assert.equal(httpHits, 0, 'LocalWorkspaceClient.create, unlock, and getStatus must stay 100% zero-network');

  const cliHome = tmpDir(t, 'octra-g4p-cli-zero-');
  const initRun = spawnSync(
    process.execPath,
    [CLI_PATH, 'init', '--local', '--password', 'zero-network-cli-init-123', '--no-shell', '--no-unlock', '--json'],
    { env: { ...process.env, OCTRA_HOME: cliHome }, encoding: 'utf8' }
  );
  assert.equal(initRun.status, 0, `octra init --local must stay zero-network: ${initRun.stderr}`);

  process.env.OCTRA_OFFLINE = '1';
  const localApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    network: 'mainnet',
    primary: client.primaryOctraWalletMeta()
  });
  const actions = createActions(localApp, {
    client,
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
    confirm: async () => false,
    info: async () => null,
    pick: async () => null,
    dialog: async () => null,
    previewChat: async () => null
  });
  await actions.refresh(false, false);
  await actions.waitBackground();
  assert.equal(httpHits, 0, 'OCTRA_OFFLINE=1 local TUI boot refresh must make zero network calls');
  assert.equal(localApp.octPriceUsd, null);

  const tm = theme({ NO_COLOR: '1' }, true, true);
  const uncheckedView = frame(localApp, tm, 160, 34).map(plain).join('\n');
  assert.ok(uncheckedView.includes('check'), 'unchecked local primary wallet should display muted check instead of 0 OCT');
  assert.equal(uncheckedView.includes('octra  oct') && uncheckedView.includes('0 OCT'), false);

  localApp.octPriceUsd = 0.01455956;
  localApp.status = { workspace_mode: 'local', address: client.signer.address, balance: '10', encrypted_status: 'zero' };
  const pricedView = frame(localApp, tm, 180, 36).map(plain).join('\n');
  assert.ok(pricedView.includes('OCT $0.0146'), 'main wallets panel must show live OCT USD price');
  assert.ok(pricedView.includes('~$0.15'), 'main wallets panel must show approx USD balance');
});

test('Polish #8: non-blocking background backup keeps TUI responsive, updates amber banner, blocks duplicates, and handles pause/complete', async t => {
  const home = tmpDir(t, 'octra-g4p-bg-');
  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'BgBackup',
    handle: 'alex',
    password: 'background-backup-pw-123',
    stateDir: home
  });
  t.after(() => client.wipeKeys());

  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    network: 'devnet',
    primary: client.primaryOctraWalletMeta()
  });

  let releaseDeploy;
  const deployPending = new Promise(r => (releaseDeploy = r));
  const bgJobs = [];
  const notices = [];
  let switchedTo = '';

  const startBackgroundBackup = (gradPromise, meta = {}) => {
    app.backupJob = {
      status: 'running',
      stage: meta.stage || 'deploying encrypted circle',
      network: meta.net,
      circleId: '',
      error: ''
    };
    if (meta.onProgressRef) {
      meta.onProgressRef.fn = s => {
        app.backupJob.stage = s;
      };
    }
    bgJobs.push({ gradPromise, meta });
    gradPromise.then(
      res => {
        app.backupJob = {
          status: 'complete',
          stage: 'complete',
          circleId: res.circle_id,
          recoveryFile: res.recovery_file,
          error: ''
        };
      },
      err => {
        app.backupJob = { status: 'paused', stage: 'paused', circleId: '', error: err.message };
      }
    );
  };

  mockPinnedHttp(t, async (_url, { body }) => {
    const req = JSON.parse(body || '{}');
    if (req.method === 'octra_runtimeVersion') return { json: async () => ({ result: { tx_signing: { mode: 'legacy' } } }) };
    if (req.method === 'octra_balance')
      return { json: async () => ({ result: { balance_raw: '20000000', nonce: 1, pending_nonce: 1 } }) };
    if (req.method === 'octra_feeQuote') return { json: async () => ({ result: { min_fee_raw: '10000' } }) };
    if (req.method === 'octra_submit') {
      await deployPending;
      return { json: async () => ({ error: { code: -32000, message: 'simulated pause after confirm' } }) };
    }
    return { json: async () => ({ result: {} }) };
  });

  const pickQueue = ['continue'];
  const ui = {
    client,
    pick: async () => pickQueue.shift(),
    confirm: async () => true,
    ask: async () => '',
    busy() {},
    notify: m => notices.push(m),
    quit: r => (switchedTo = r?.switchTo || ''),
    getBackupJob: () => app.backupJob,
    startBackgroundBackup
  };

  const started = await openCircleBackupBriefing(ui);
  assert.equal(started, true, 'openCircleBackupBriefing must return immediately after deploy confirm');
  assert.equal(bgJobs.length, 1);
  assert.equal(app.backupJob.status, 'running');

  const tm = theme({ NO_COLOR: '1' }, true, true);
  const runningFrame = frame(app, tm, 140, 30).map(plain).join('\n');
  assert.ok(runningFrame.includes('backing up to encrypted circle:'), 'amber banner must display live background backup stage');
  const runningLine = frame(app, tm, 140, 30)
    .map(plain)
    .find(l => l.includes('backing up to encrypted circle:'));
  const leadSpaces = runningLine.match(/^ */)[0].length;
  const rightMargin = 140 - runningLine.trimEnd().length;
  assert.ok(Math.abs(leadSpaces - rightMargin) <= 1, 'amber banner text must be horizontally centered across the terminal');

  let openedTab = '';
  const kb = keyboard(
    app,
    { submit() {}, refresh() {}, loadDetail() {}, activate() {}, newItem() {}, setDefault() {}, cycleAgent() {} },
    {
      open: tab => {
        openedTab = tab;
        app.tab = tab;
      },
      draw() {},
      notify() {},
      task: fn => fn(),
      dialog: async () => null,
      previewChat: async () => null,
      quit() {},
      height: () => 30
    }
  );
  kb.homeKey({ name: 'tab' });
  assert.equal(openedTab, 'wallets', 'TUI navigation must remain completely responsive during background backup');

  const dup = await openCircleBackupBriefing(ui);
  assert.equal(dup, false, 'duplicate /backup while running must be prevented');
  assert.match(notices.at(-1), /already running/i);

  releaseDeploy();
  await bgJobs[0].gradPromise.catch(err => err);
  assert.equal(app.backupJob.status, 'paused');
  const pausedFrame = frame(app, tm, 140, 30).map(plain).join('\n');
  assert.ok(pausedFrame.includes('backup paused:') && pausedFrame.includes('/backup to resume'));

  app.backupJob = {
    status: 'complete',
    stage: 'complete',
    circleId: 'oct' + '9'.repeat(44),
    recoveryFile: '/tmp/rec.octra.json',
    error: ''
  };
  pickQueue.push('switch');
  await openCircleBackupBriefing(ui);
  assert.equal(switchedTo, 'oct' + '9'.repeat(44));
});

test('Polish #9: -32005 Program view busy retries up to 10x without _circleRead auth poisoning, and paused backup offers interactive retry/resume', async t => {
  let busyAttempts = 0;
  mockPinnedHttp(t, async (_url, { body }) => {
    const req = JSON.parse(body || '{}');
    busyAttempts++;
    if (busyAttempts <= 7) {
      return { json: async () => ({ error: { code: -32005, message: 'Program view busy' } }) };
    }
    if (req.method === 'octra_programCall') return { json: async () => ({ result: { result: '1455956' } }) };
    if (req.method === 'octra_circleInfo') return { json: async () => ({ result: { privacy_class: 'public' } }) };
    return { json: async () => ({ result: { result: JSON.stringify({ ok: true }) } }) };
  });

  assert.equal(isRetryableRpcError({ code: -32005, message: 'Program view busy' }), true);
  assert.equal(isRetryableRpcError({ code: -32012, message: 'committed state changed during read' }), true);
  assert.equal(isRetryableRpcError({ code: 110, message: 'relay unavailable' }), true);

  const rpc = new Rpc('https://octra.network/rpc', 'mainnet');
  rpc._retryDelayMs = 1;
  const cid = generateWallet().address;
  const val = await rpc.viewJson(cid, 'get_meta', []);
  assert.deepEqual(val, { ok: true });
  assert.equal(busyAttempts, 8, 'circle_view must survive 7 consecutive -32005 busy responses');

  busyAttempts = 0;
  const info = await rpc.circleInfo(cid);
  assert.equal(info.privacy_class, 'public');
  assert.equal(busyAttempts, 8, 'octra_circleInfo must also survive 7 consecutive -32005 busy responses');

  busyAttempts = 0;
  const oracleReply = await rpc.call('octra_programCall', [ARKENSTONE_ORACLE_PROGRAM, 'get_price', ['oct-usd', 60]], 3);
  assert.equal(parseArkenstonePrice(oracleReply), 0.01455956);
  assert.equal(busyAttempts, 8, 'octra_programCall must also share the -32005 retry budget');

  let authCalls = 0;
  mockPinnedHttp(t, async () => ({ json: async () => ({ error: { code: -32005, message: 'Program view busy' } }) }));
  const rpc2 = new Rpc('https://octra.network/rpc', 'mainnet');
  rpc2._retryDelayMs = 1;
  const fakeSigner = {
    address: generateWallet().address,
    async viewAuthRaw() {
      authCalls++;
      return { result: { result: '{}' } };
    }
  };
  await assert.rejects(() => rpc2.viewJson(cid, 'get_meta', [], fakeSigner), /-32005/);
  assert.equal(authCalls, 0, '_circleRead must NOT fall back to signed auth on transient -32005 busy errors');
  assert.equal(rpc2._authCircles.has(cid), false, '_circleRead must NOT poison _authCircles on transient busy errors');

  mockPinnedHttp(t, async () => ({ json: async () => ({ error: { code: 190, message: 'private circle access denied' } }) }));
  const resAuth = await rpc2.viewJson(cid, 'get_meta', [], fakeSigner);
  assert.deepEqual(resAuth, {});
  assert.equal(authCalls, 1, '_circleRead MUST still fall back to signed auth on genuine auth denial');
  assert.equal(rpc2._authCircles.has(cid), true);

  const home = tmpDir(t, 'octra-g4p-pause-');
  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'PauseMenu',
    handle: 'alex',
    password: 'pause-menu-password-123',
    stateDir: home
  });
  t.after(() => client.wipeKeys());
  const deployedCid = generateWallet().address;
  saveGraduationJournal(client.workspaceId, home, {
    schema: GRAD_SCHEMA,
    run_id: 'paused-run-1',
    network: 'devnet',
    rpc_url: 'https://devnet.octrascan.io/rpc',
    privacy_class: 'public',
    include_owner_wrap: false,
    local_vault: false,
    source_write_seq: client._envelope.write_seq,
    started_at_ms: Date.now(),
    circle_id: deployedCid,
    stage: 'copy',
    broadcast_count: 1,
    inflight: null,
    cutover_committed: false,
    context_blobs: [],
    steps: {}
  });

  const pausePicks = [];
  const copied = [];
  const pauseQueue = ['copy', 'stay'];
  const pausedRes = await openCircleBackupBriefing({
    client,
    copyField: v => {
      copied.push(v);
      return { ok: true };
    },
    pick: async (title, options, desc, initial, layout) => {
      pausePicks.push({ title, options, desc, initial, layout });
      return pauseQueue.shift() ?? 'stay';
    },
    notify() {}
  });
  assert.equal(pausedRes, false);
  assert.equal(pausePicks.length, 2, 'copy address should stay in interactive pause menu until stay/retry');
  assert.equal(pausePicks[0].title, 'encrypted circle backup paused');
  assert.deepEqual(
    pausePicks[0].options.map(o => o.value),
    ['retry', 'copy', 'stay']
  );
  assert.equal(pausePicks[0].layout.fields.find(([k]) => k === 'deployed circle')?.[1], deployedCid);
  assert.equal(copied[0], client.signer.address);
});

test('Surgical #1: paused backup blocks changePassword/rotate with modal; changePassword failure and success both show persistent modals', async t => {
  const home = tmpDir(t, 'octra-g4p-pw-');
  const prevHome = process.env.OCTRA_HOME;
  const prevOffline = process.env.OCTRA_OFFLINE;
  process.env.OCTRA_HOME = home;
  process.env.OCTRA_OFFLINE = '1';
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    if (prevOffline === undefined) delete process.env.OCTRA_OFFLINE;
    else process.env.OCTRA_OFFLINE = prevOffline;
  });

  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'PwModalWs',
    handle: 'alex',
    password: 'initial-local-password-123',
    stateDir: home
  });
  t.after(() => client.wipeKeys());

  const deployedCid = generateWallet().address;
  saveGraduationJournal(client.workspaceId, home, {
    schema: GRAD_SCHEMA,
    run_id: 'paused-pw-run',
    network: 'mainnet',
    rpc_url: 'https://octra.network/rpc',
    privacy_class: 'public',
    include_owner_wrap: false,
    local_vault: false,
    source_write_seq: client._envelope.write_seq,
    started_at_ms: Date.now(),
    circle_id: deployedCid,
    stage: 'copy',
    broadcast_count: 1,
    inflight: null,
    cutover_committed: false,
    context_blobs: [],
    steps: {}
  });

  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    network: 'mainnet',
    primary: client.primaryOctraWalletMeta()
  });
  app.tab = 'settings';

  const infos = [];
  const asks = [];
  const askQueue = [];
  const actions = createActions(app, {
    client,
    draw() {},
    open() {},
    notify() {},
    feed() {},
    clearFeed() {},
    busy() {},
    task: fn => fn(),
    quit() {},
    height: () => 30,
    ask: async title => {
      asks.push(title);
      return askQueue.shift() ?? '';
    },
    confirm: async () => true,
    info: async (title, body, fields) => {
      infos.push({ title, body, fields });
    },
    pick: async () => null,
    dialog: async () => null,
    previewChat: async () => null
  });

  app.cursor.settings = indexOfItem(app, 'settings', 'password');
  await actions.activate();
  assert.equal(asks.length, 0, 'changePassword must block BEFORE prompting when paused graduation exists');
  assert.equal(infos.at(-1).title, 'backup in progress or paused');
  assert.match(infos.at(-1).body, /\/backup/);
  assert.equal(infos.at(-1).fields.find(([k]) => k === 'circle ID')?.[1], deployedCid);

  app.cursor.settings = indexOfItem(app, 'settings', 'rotate');
  await actions.activate();
  assert.equal(asks.length, 0, 'rotate must block BEFORE prompting when paused graduation exists');
  assert.equal(infos.at(-1).title, 'backup in progress or paused');
  assert.equal(infos.at(-1).fields.find(([k]) => k === 'circle ID')?.[1], deployedCid);

  fs.unlinkSync(localStorePaths(client.workspaceId, home).gradPath);

  const realChangePassword = client.changePassword.bind(client);
  client.changePassword = async () => {
    throw new Error('simulated store lock failure');
  };
  askQueue.push('brand-new-password-2027', 'brand-new-password-2027');
  app.cursor.settings = indexOfItem(app, 'settings', 'password');
  await actions.activate();
  assert.equal(infos.at(-1).title, 'password not changed');
  assert.match(infos.at(-1).body, /simulated store lock failure/);

  client.changePassword = realChangePassword;
  askQueue.push('brand-new-password-2027', 'brand-new-password-2027');
  await actions.activate();
  assert.equal(infos.at(-1).title, 'password changed');
  assert.equal(infos.at(-1).body, 'your new password is now active. export a fresh backup with /recovery.');

  const reopened = await LocalWorkspaceClient.unlock({
    workspaceId: client.workspaceId,
    password: 'brand-new-password-2027',
    stateDir: home
  });
  reopened.wipeKeys();
});

test('Surgical #2: paused graduation deletion deadlock fix preserves safe defaults and active gradLock while allowing explicit launcher cleanup', async t => {
  const home = tmpDir(t, 'octra-g4p-del-');
  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'PausedDeleteWs',
    handle: 'alex',
    password: 'paused-delete-password-123',
    stateDir: home
  });
  const wid = client.workspaceId;
  const ownerAddr = client.signer.address;
  const deployedCid = generateWallet().address;
  const pausedGrad = saveGraduationJournal(wid, home, {
    schema: GRAD_SCHEMA,
    run_id: 'paused-del-run',
    network: 'mainnet',
    rpc_url: 'https://octra.network/rpc',
    privacy_class: 'public',
    include_owner_wrap: false,
    local_vault: false,
    source_write_seq: client._envelope.write_seq,
    started_at_ms: Date.now(),
    circle_id: deployedCid,
    stage: 'copy',
    broadcast_count: 1,
    inflight: null,
    cutover_committed: false,
    context_blobs: [],
    steps: {}
  });
  client.wipeKeys();

  reserveRegistrySlot(wid, { stateDir: home });
  assert.ok((loadWorkspaces({ stateDir: home, migrate: false }).reservations || []).some(r => r.id === wid));

  const prompt = buildDeleteLocalPrompt(
    { workspace_name: 'PausedDeleteWs', workspace_mode: 'local', network: 'mainnet', workspace_id: wid, owner: ownerAddr },
    pausedGrad
  );
  assert.equal(prompt.hasPaused, true);
  assert.match(prompt.subtitle, /paused circle backup/i);
  assert.equal(prompt.fields.find(([k]) => k === 'wallet')?.[1], ownerAddr);
  assert.equal(prompt.fields.find(([k]) => k === 'deployed circle')?.[1], deployedCid);
  assert.match(prompt.fields.find(([k]) => k === 'backup status')?.[1] || '', /paused \(copy\)/);

  await assert.rejects(
    deleteLocalStoreSafely({ workspaceId: wid, stateDir: home, confirmed: true }),
    /graduation is in progress/,
    'default deleteLocalStoreSafely without allowPausedGraduation must still refuse graduation.json'
  );

  const paths = localStorePaths(wid, home);
  await withFileLock(
    paths.gradLockPath,
    async () => {
      await assert.rejects(
        deleteLocalStoreSafely({ workspaceId: wid, stateDir: home, confirmed: true, allowPausedGraduation: true }),
        /lock/i,
        'active gradLockPath must still fail closed even when allowPausedGraduation is true'
      );
    },
    { timeoutMs: 0 }
  );

  const deleted = await deleteLocalStoreSafely({
    workspaceId: wid,
    stateDir: home,
    confirmed: true,
    allowPausedGraduation: true
  });
  assert.deepEqual(deleted, { deleted: true, workspace_id: wid });
  assert.equal(fs.existsSync(paths.storePath), false, 'deleted local store directory must be removed');
  assert.equal(
    (loadWorkspaces({ stateDir: home, migrate: false }).reservations || []).some(r => r.id === wid),
    false,
    'reserved registry slot must be released on paused-graduation deletion'
  );
});

test('Surgical #3: demo mode allows exit_workspace, lock, mouse, and overview without previewOnly or settings.json writes while live settings stay guarded', async t => {
  const home = tmpDir(t, 'octra-g4p-demo-');
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  });

  const app = demoWorkspace('0.8.2');
  app.tab = 'settings';
  app.mouse = false;
  app.showOverview = true;

  const quits = [];
  const infos = [];
  const mouseCalls = [];
  let draws = 0;

  const actions = createActions(app, {
    draw() {
      draws++;
    },
    open() {},
    notify() {},
    feed() {},
    clearFeed() {},
    busy() {},
    task: fn => fn(),
    quit: res => quits.push(res),
    setMouse: on => mouseCalls.push(on),
    height: () => 30,
    ask: async () => '',
    confirm: async () => false,
    info: async (title, body) => {
      infos.push({ title, body });
    },
    pick: async () => null,
    dialog: async () => null,
    previewChat: async () => null
  });

  app.cursor.settings = indexOfItem(app, 'settings', 'exit_workspace');
  await actions.activate();
  assert.deepEqual(quits.at(-1), { mainScreen: true });
  assert.equal(infos.length, 0, 'exit_workspace must not trigger offline preview modal in demo mode');

  app.cursor.settings = indexOfItem(app, 'settings', 'lock');
  await actions.activate();
  assert.equal(quits.length, 2);
  assert.equal(quits.at(-1), undefined);
  assert.equal(infos.length, 0, 'lock must not trigger offline preview modal in demo mode');

  app.cursor.settings = indexOfItem(app, 'settings', 'mouse');
  await actions.activate();
  assert.equal(app.mouse, true);
  assert.equal(mouseCalls.at(-1), true);
  assert.equal(infos.length, 0);
  assert.equal(fs.existsSync(path.join(home, 'settings.json')), false, 'demo mouse toggle must not write settings.json');

  app.cursor.settings = indexOfItem(app, 'settings', 'overview');
  await actions.activate();
  assert.equal(app.showOverview, false);
  assert.ok(draws >= 1);
  assert.equal(infos.length, 0);
  assert.equal(fs.existsSync(path.join(home, 'settings.json')), false, 'demo overview toggle must not write settings.json');

  for (const id of ['network', 'password', 'recovery']) {
    app.cursor.settings = indexOfItem(app, 'settings', id);
    await actions.activate();
  }
  assert.equal(infos.length, 3, 'live settings must still route to offline preview modal in demo mode');
  for (const entry of infos) assert.equal(entry.title, 'offline preview · workspace');
});

test('Surgical #4: 8 settings tab shows real state values only on left and structured heading/current/description/action on right', () => {
  const tmColor = theme({ FORCE_COLOR: '1' }, true, true);
  const tmPlain = theme({ NO_COLOR: '1' }, true, true);
  const pureActionIds = new Set([
    'recovery',
    'exit_workspace',
    'upgrade',
    'members',
    'password',
    'reset_devices',
    'reset',
    'lock'
  ]);
  const stateIds = new Set([
    'network',
    'backup_circle',
    'workspace',
    'default_agent',
    'local_model',
    'mouse',
    'overview',
    'ttl',
    'ephemeral',
    'rotate'
  ]);

  const localApp = createWorkspace({
    workspaceMode: 'local',
    workspace: 'Studio',
    workspaceId: 'local:' + 'a'.repeat(32),
    network: 'mainnet',
    settings: { default_network: 'mainnet', session_ttl_sec: 1800, mouse: false, show_overview: true }
  });
  localApp.tab = 'settings';
  localApp.mouse = false;
  localApp.showOverview = true;
  localApp.activeAgent = 'codex';
  localApp.status = { meta: { key_epoch: 3 } };

  const localItems = sectionItems(localApp, 'settings');
  for (const item of localItems) {
    assert.ok(typeof item.description === 'string' && item.description.length > 20, `${item.id} needs a clear description`);
    if (pureActionIds.has(item.id)) assert.equal(item.value, '', `${item.id} must have empty value on left list`);
    if (stateIds.has(item.id)) assert.ok(item.value.length > 0, `${item.id} must display live state value`);
  }
  assert.equal(localItems.find(x => x.id === 'backup_circle').value, 'local only');
  assert.equal(localItems.find(x => x.id === 'rotate').value, 'ep3');
  assert.equal(localItems.find(x => x.id === 'mouse').value, 'off');
  assert.equal(localItems.find(x => x.id === 'default_agent').value, 'codex');
  assert.equal(
    localItems.findIndex(x => x.id === 'exit_workspace'),
    localItems.findIndex(x => x.id === 'lock') - 1,
    'exit workspace must sit directly above lock session and quit'
  );

  localApp.backupJob = { status: 'running', stage: 'deploying' };
  assert.equal(sectionItems(localApp, 'settings').find(x => x.id === 'backup_circle').value, 'running');
  localApp.backupJob = { status: 'paused', stage: 'copy', circleId: 'oct' + '1'.repeat(44) };
  assert.equal(sectionItems(localApp, 'settings').find(x => x.id === 'backup_circle').value, 'paused');

  const circleApp = createWorkspace({
    workspaceMode: 'circle',
    workspace: 'TeamCircle',
    circleId: 'oct' + '2'.repeat(44),
    network: 'mainnet',
    settings: { default_network: 'mainnet', session_ttl_sec: 3600 }
  });
  circleApp.tab = 'settings';
  circleApp.status = { circle_id: 'oct' + '2'.repeat(44), meta: { key_epoch: 2 } };
  const circleItems = sectionItems(circleApp, 'settings');
  assert.equal(
    circleItems.findIndex(x => x.id === 'exit_workspace'),
    circleItems.findIndex(x => x.id === 'lock') - 1,
    'circle exit workspace must sit directly above lock session and quit'
  );
  for (const item of circleItems) {
    assert.ok(typeof item.description === 'string' && item.description.length > 20, `${item.id} needs a clear description`);
    if (pureActionIds.has(item.id)) assert.equal(item.value, '', `circle ${item.id} must have empty value`);
    if (stateIds.has(item.id)) assert.ok(item.value.length > 0, `circle ${item.id} must display live state value`);
  }

  const netRow = circleItems.find(x => x.id === 'network');
  const netDetailColor = detailLines(circleApp, tmColor, netRow, 72);
  assert.ok(netDetailColor[0].includes('\x1b[1m'), 'settings detail heading must be bold');
  const netDetailPlain = detailLines(circleApp, tmPlain, netRow, 72).join('\n');
  assert.match(netDetailPlain, /^network\n\n/);
  assert.match(netDetailPlain, /current\s+mainnet\n\ndescription\s+this encrypted circle is deployed on mainnet/);
  assert.match(netDetailPlain, /\n\naction\s+press enter for network options/);

  const pwRow = circleItems.find(x => x.id === 'password');
  const pwDetailPlain = detailLines(circleApp, tmPlain, pwRow, 72).join('\n');
  assert.match(pwDetailPlain, /^change password\n\n/);
  assert.equal(/\bcurrent\b/.test(pwDetailPlain), false, 'pure action must omit current row completely');
  assert.match(pwDetailPlain, /description\s+re-wraps your workspace encryption keys/);
  assert.match(pwDetailPlain, /\n\naction\s+press enter to change workspace password/);

  circleApp.cursor.settings = indexOfItem(circleApp, 'settings', 'password');
  const fullScreen = frame(circleApp, tmPlain, 130, 34).map(plain).join('\n');
  for (const filler of ['security', 'wasm', 'access', 'sync', 'defaults', 'main screen']) {
    const leftLines = fullScreen
      .split('\n')
      .map(l => l.split('│')[0] || '')
      .join('\n');
    assert.equal(
      new RegExp(`\\s${filler}\\s*$`, 'm').test(leftLines),
      false,
      `left settings list must not show filler badge "${filler}"`
    );
  }
});

test('Background auto-fetch: non-blocking local + secondary balances & mainnet price, <=3 concurrency, offline fail-soft, OCTRA_OFFLINE=1, and stale-reply discard', async t => {
  clearOctPriceCache();
  const prevOffline = process.env.OCTRA_OFFLINE;
  delete process.env.OCTRA_OFFLINE;
  t.after(() => {
    clearOctPriceCache();
    if (prevOffline === undefined) delete process.env.OCTRA_OFFLINE;
    else process.env.OCTRA_OFFLINE = prevOffline;
  });

  const home = tmpDir(t, 'octra-g4p-bgfunds-');
  const { client } = await LocalWorkspaceClient.create({
    workspaceName: 'AutoFunds',
    handle: 'alex',
    password: 'auto-funds-password-2027',
    stateDir: home
  });
  t.after(() => client.wipeKeys());

  const watchOct = generateWallet().address;
  await client.addWatchWallet({ name: 'octra-watch', chain: 'octra', address: watchOct });
  await client.addWatchWallet({ name: 'eth-main', chain: 'ethereum', address: '0x' + '1'.repeat(40) });
  await client.addWatchWallet({ name: 'sol-main', chain: 'solana', address: '11111111111111111111111111111111' });

  let releaseGate;
  const gate = new Promise(r => (releaseGate = r));
  let active = 0;
  let maxConcurrent = 0;

  mockPinnedHttp(t, async (_url, { body }) => {
    const req = JSON.parse(body || '{}');
    active++;
    maxConcurrent = Math.max(maxConcurrent, active);
    try {
      await gate;
      if (req.method === 'octra_programCall') return { json: async () => ({ result: { result: '1455956' } }) };
      if (req.method === 'octra_encryptedBalance')
        return { json: async () => ({ result: { cipher: '0', has_pvac_pubkey: true } }) };
      if (req.method === 'octra_balance') {
        const addr = req.params?.[0];
        if (addr === client.signer.address)
          return { json: async () => ({ result: { balance: '12.5', balance_raw: '12500000' } }) };
        return { json: async () => ({ result: { balance: '4.2', balance_raw: '4200000' } }) };
      }
      if (req.method === 'eth_getBalance') return { json: async () => ({ result: '0x14d1120d7b160000' }) };
      if (req.method === 'getBalance') return { json: async () => ({ result: { value: 2500000000 } }) };
      return { json: async () => ({ result: {} }) };
    } finally {
      active--;
    }
  });

  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    workspace: 'AutoFunds',
    network: 'mainnet',
    primary: client.primaryOctraWalletMeta()
  });
  let draws = 0;
  const toasts = [];
  const actions = createActions(app, {
    client,
    draw() {
      draws++;
    },
    open() {},
    notify: (msg, err) => toasts.push({ msg, err }),
    feed() {},
    clearFeed() {},
    busy() {},
    task: fn => fn(),
    quit() {},
    height: () => 30,
    ask: async () => '',
    confirm: async () => false,
    info: async () => null,
    pick: async () => null,
    dialog: async () => null,
    previewChat: async () => null
  });

  await actions.refresh(false, false);
  assert.equal(app.loading, false, 'refresh must return immediately without blocking on background RPCs');
  assert.equal(app.status.balance, null, 'initial status remains instantaneous before background gate releases');
  const drawsBefore = draws;
  releaseGate();
  await actions.waitBackground();

  assert.ok(maxConcurrent <= 3, `background concurrency must stay <= 3 (saw ${maxConcurrent})`);
  assert.ok(draws > drawsBefore, 'background updates must trigger draw()');
  assert.equal(app.octPriceUsd, 0.01455956);
  assert.equal(app.status.balance, '12.5');
  const byName = n => app.wallets.find(w => w.name === n);
  assert.equal(getWalletCache(app, app.balances, byName('octra'))?.balance, '12.5');
  assert.equal(app.status.encrypted_status, 'zero');
  assert.equal(app.status.encrypted_balance, '0');
  assert.equal(app.status.has_pvac_pubkey, true);
  assert.equal(getWalletCache(app, app.balances, byName('octra-watch'))?.balance, '4.2');
  assert.equal(getWalletCache(app, app.balances, byName('eth-main'))?.balance, '1.5');
  assert.equal(getWalletCache(app, app.balances, byName('sol-main'))?.balance, '2.5');
  assert.equal(toasts.length, 0);

  const tm = theme({ NO_COLOR: '1' }, true, true);
  const view = frame(app, tm, 180, 36).map(plain).join('\n');
  assert.ok(view.includes('12.5 OCT'), 'main view must show auto-fetched primary balance');
  assert.ok(view.includes('OCT $0.0146'), 'main view must show auto-fetched mainnet price');
  assert.ok(view.includes('~$0.18'), 'main view must show approx USD value');

  clearOctPriceCache();
  client.rpc._retryDelayMs = 1;
  let failHits = 0;
  mockPinnedHttp(t, async () => {
    failHits++;
    throw new Error('ECONNREFUSED offline');
  });
  const offlineApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    workspace: 'AutoFunds',
    network: 'mainnet',
    primary: client.primaryOctraWalletMeta()
  });
  const offlineToasts = [];
  const offlineActions = createActions(offlineApp, {
    client,
    draw() {},
    open() {},
    notify: (msg, err) => offlineToasts.push({ msg, err }),
    feed() {},
    clearFeed() {},
    busy() {},
    task: fn => fn(),
    quit() {},
    height: () => 30,
    ask: async () => '',
    confirm: async () => false,
    info: async () => null,
    pick: async () => null,
    dialog: async () => null,
    previewChat: async () => null
  });
  await offlineActions.refresh(false, false);
  await offlineActions.waitBackground();
  assert.ok(failHits > 0);
  const nonApprovalErrs = Object.keys(offlineApp.errors).filter(k => k !== 'approvals');
  assert.deepEqual(nonApprovalErrs, [], 'offline background RPC failures must never write into app.errors');
  assert.equal(offlineToasts.length, 0, 'offline background RPC failures must never emit error toasts');
  assert.equal(offlineApp.balances.size, 0);
  assert.equal(offlineApp.status.balance, null);
  assert.equal(offlineApp.status.encrypted_status, 'local_offline');
  assert.ok(frame(offlineApp, tm, 160, 34).map(plain).join('\n').includes('check'));

  process.env.OCTRA_OFFLINE = '1';
  const hitsBeforeOffline = failHits;
  await offlineActions.refresh(false, false);
  await offlineActions.waitBackground();
  assert.equal(failHits, hitsBeforeOffline, 'OCTRA_OFFLINE=1 must emit zero network calls');
  delete process.env.OCTRA_OFFLINE;

  clearOctPriceCache();
  let releaseStaleMainnet;
  const staleMainnetGate = new Promise(r => (releaseStaleMainnet = r));
  mockPinnedHttp(t, async (url, { body }) => {
    const req = JSON.parse(body || '{}');
    const isMainnetPrimary =
      String(url).includes('octra.network') && (req.method === 'octra_programCall' || req.params?.[0] === client.signer.address);
    if (isMainnetPrimary) {
      await staleMainnetGate;
      if (req.method === 'octra_programCall') return { json: async () => ({ result: { result: '5000000' } }) };
      if (req.method === 'octra_encryptedBalance')
        return { json: async () => ({ result: { cipher: '0', has_pvac_pubkey: false } }) };
      if (req.method === 'octra_balance') return { json: async () => ({ result: { balance: '99.9', balance_raw: '99900000' } }) };
      return { json: async () => ({ result: {} }) };
    }
    if (req.method === 'octra_encryptedBalance')
      return { json: async () => ({ result: { cipher: '0', has_pvac_pubkey: false } }) };
    if (req.method === 'octra_balance') return { json: async () => ({ result: { balance: '7.7', balance_raw: '7700000' } }) };
    if (req.method === 'eth_getBalance') return { json: async () => ({ result: '0x0' }) };
    if (req.method === 'getBalance') return { json: async () => ({ result: { value: 0 } }) };
    return { json: async () => ({ result: {} }) };
  });

  const switchApp = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    workspace: 'AutoFunds',
    network: 'mainnet',
    primary: client.primaryOctraWalletMeta()
  });
  const switchActions = createActions(switchApp, {
    client,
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
    confirm: async () => false,
    info: async () => null,
    pick: async () => null,
    dialog: async () => null,
    previewChat: async () => null
  });
  await switchActions.refresh(false, false);
  const staleBg = switchActions.waitBackground();

  await client.setNetwork('devnet');
  Object.assign(switchApp, { network: 'devnet', status: null });
  switchApp.balances.clear();
  await switchActions.refresh(false, false);
  await switchActions.waitBackground();
  assert.equal(switchApp.status.balance, '7.7');
  assert.equal(switchApp.octPriceUsd, null);

  releaseStaleMainnet();
  await staleBg;
  assert.equal(switchApp.status.balance, '7.7', 'stale mainnet balance must be discarded after live switch to devnet');
  assert.equal(getWalletCache(switchApp, switchApp.balances, switchApp.wallets[0])?.balance, '7.7');
  assert.equal(switchApp.octPriceUsd, null, 'stale mainnet price must be discarded after live switch to devnet');
});
