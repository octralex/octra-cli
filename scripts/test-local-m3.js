import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { mockPinnedHttp } from './mock-http.js';
import { AgentCloudClient } from '../lib/client.js';
import { CryptoError } from '../lib/errors.js';
import { getUnlockedClient } from '../cli/parse.js';
import { runSetupWizard } from '../lib/wizard.js';
import { createActions } from '../lib/actions.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { portalFrame, setupChoiceIds, setupChoices, setupShortLabels } from '../lib/portal.js';
import { readRecoveryFile, verifyRecoveryRestore } from '../lib/recovery.js';
import {
  loadLocalConfig,
  lockOrRejectForeignSession,
  ownerSessionToken,
  pingSession,
  spawnSessionDaemon
} from '../lib/session.js';
import { loadSettings, setSetting } from '../lib/settings.js';
import { field, plain, theme, width } from '../lib/terminal.js';
import { keyboard } from '../lib/tui-loop.js';
import { frame } from '../lib/views.js';
import { CIRCLE_BACKUP_BRIEFING, LOCAL_HEADER_CTA, openCircleBackupBriefing } from '../lib/wizard-local.js';
import { createWorkspace, sectionItems, sections } from '../lib/workspace.js';
import { workspaceLauncherChoices } from '../lib/workspace-launcher.js';
import { listWorkspaces, upsertWorkspace } from '../lib/workspace-registry.js';
const CLI_PATH = fileURLToPath(new URL('../cli/cloud.js', import.meta.url));
function tmpDir(t, prefix = 'octra-m3-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('M3: 4-choice local-first welcome renders cleanly at 21x7, 40x12, 80x24 and non-interactive init fails closed', t => {
  assert.equal(setupChoices.length, 4);
  assert.deepEqual(setupChoiceIds, ['local', 'circle', 'join', 'demo']);
  assert.deepEqual(setupShortLabels, ['local', 'circle', 'join', 'demo']);
  for (const [title, hint] of setupChoices) {
    assert.ok(hint.length <= 44, `hint too long: ${hint}`);
    assert.equal(hint.includes('·'), false);
    assert.equal(hint.includes('|'), false);
    assert.equal(title.includes('·'), false);
    assert.equal(title.includes('|'), false);
  }
  const themes = [theme({ COLORTERM: 'truecolor' }, true, true), theme({ NO_COLOR: '1', OCTRA_ASCII: '1' }, true, true)];
  for (const tm of themes) {
    for (const [w, h] of [
      [21, 7],
      [40, 12],
      [80, 24]
    ]) {
      for (const choice of [0, 1, 2, 3]) {
        const rows = portalFrame({ mode: 'setup', choice, version: '0.9.0', field: field() }, tm, w, h);
        assert.equal(rows.length, h);
        for (const r of rows) assert.ok(width(r) <= w, `${w}x${h} overflow: ${plain(r)}`);
        const text = rows.map(plain).join('\n');
        if (w === 21) {
          for (const lbl of setupShortLabels) assert.ok(text.includes(lbl), `missing ${lbl} at 21x7`);
        } else if (w === 80) {
          assert.ok(text.includes('create local workspace'));
          assert.ok(text.includes('create encrypted circle'));
          assert.ok(text.includes('restore or join'));
          assert.ok(text.includes('explore offline'));
          assert.ok(text.includes('1-4'));
        }
      }
    }
  }
  const home = tmpDir(t);
  const res = spawnSync(process.execPath, [CLI_PATH, 'init'], {
    env: { ...process.env, OCTRA_HOME: home },
    encoding: 'utf8',
    timeout: 10000
  });
  assert.notEqual(res.status, 0);
  assert.match(res.stderr, /requires --local/i);
});

test('M3: headless octra init --local succeeds offline without PATH probes and creates verified recovery file', async t => {
  const home = tmpDir(t);
  const recOut = path.join(home, 'my-local-backup.octra.json');
  const pw = 'm3-local-init-password-123';
  const res = spawnSync(
    process.execPath,
    [
      CLI_PATH,
      'init',
      '--local',
      '--no-unlock',
      '--no-shell',
      '--json',
      '--name',
      'Lab Zero',
      '--handle',
      'alex',
      '--recovery-out',
      recOut
    ],
    { env: { OCTRA_HOME: home, OCTRA_PASSWORD: pw, PATH: '/usr/bin:/bin', HOME: home }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(res.status, 0, res.stderr);
  const out = JSON.parse(res.stdout);
  assert.equal(out.ok, true);
  assert.equal(out.workspace_mode, 'local');
  assert.match(out.workspace_id, /^local:[0-9a-f]{32}$/);
  assert.equal(out.recovery_file, recOut);
  assert.equal(fs.existsSync(recOut), true);
  const verified = await verifyRecoveryRestore({ record: readRecoveryFile(recOut), password: pw });
  assert.equal(verified.ok, true);
  assert.equal(verified.workspace_id, out.workspace_id);
  assert.equal(verified.counts.contexts, 3, 'initial local backup must include all 3 encrypted starter notes');

  const unlocked = await LocalWorkspaceClient.unlock({ workspaceId: out.workspace_id, password: pw, stateDir: home });
  t.after(() => unlocked.wipeKeys());
  const { contexts } = await unlocked.listContexts();
  const slots = contexts.map(c => c.slot).sort();
  assert.deepEqual(slots, ['agents.md', 'memory/charter', 'memory/decisions']);
  const dec = await unlocked.getContext('memory/decisions');
  assert.ok(dec.body.includes(`(local workspace ${out.workspace_id})`), 'decisions starter note must identify local workspace');
  assert.equal(dec.body.includes('(circle )'), false, 'local decisions starter note must not contain empty (circle )');
  const pb = await unlocked.getContext('agents.md');
  assert.ok(pb.body.includes(out.workspace_id), 'agents.md starter note must include local workspaceId');
  const { rewritePlaybookBody, snapshotLocalWorkspace, computeWorkspaceLogicalDigest } =
    await import('../lib/local-graduate-copy.js');
  const fakeCircle = 'oct' + '7'.repeat(44);
  const rewritten = rewritePlaybookBody('agents.md', pb.body, out.workspace_id, fakeCircle);
  assert.ok(rewritten.includes(fakeCircle), 'graduation rewrite must swap local workspaceId to new circleId');
  assert.equal(rewritten.includes(out.workspace_id), false, 'graduation rewrite must leave no stale local workspaceId');
  const snap = await snapshotLocalWorkspace(unlocked);
  const gradDigest = computeWorkspaceLogicalDigest(snap, out.workspace_id, fakeCircle);
  assert.match(gradDigest.digest, /^[0-9a-f]{64}$/);
  assert.equal(gradDigest.counts.contexts, 3);

  const list = listWorkspaces({ stateDir: home });
  assert.equal(list.length, 1);
  assert.equal(list[0].vault_v2, undefined);
});

test('M3: headless TUI covers all 7 tabs, arrows, local CTA briefing, contextual prompts, settings persistence, and workspace switch', async t => {
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('unexpected network call in zero-network local TUI');
  };
  t.after(() => {
    globalThis.fetch = origFetch;
  });

  const home = tmpDir(t);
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

  const pw = 'm3-tui-local-pass-123';
  const created1 = await LocalWorkspaceClient.create({
    workspaceName: 'Local One',
    handle: 'alex',
    password: pw,
    stateDir: home
  });
  assert.equal(created1.network, 'mainnet', 'new local workspaces should default to mainnet');
  const created2 = await LocalWorkspaceClient.create({
    workspaceName: 'Local Two',
    handle: 'alex',
    password: pw,
    stateDir: home
  });
  upsertWorkspace({
    workspace_mode: 'local',
    workspace_id: created1.workspace_id,
    workspace_name: 'Local One',
    handle: 'alex',
    owner: created1.owner,
    network: created1.network
  });
  upsertWorkspace({
    workspace_mode: 'local',
    workspace_id: created2.workspace_id,
    workspace_name: 'Local Two',
    handle: 'alex',
    owner: created2.owner,
    network: created2.network
  });
  const client = created1.client;
  await client.putContext({ slot: 'projects/plan', title: 'Plan', body: 'zero network note' });
  await client.createHandoff({ toAgent: 'codex', title: 'Audit M3', summary: 'check UI' });
  await client.putSecret({ name: 'api/demo', policy: 'owner-only', value: 'secret-val' });

  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    workspace: 'Local One',
    network: 'mainnet',
    privacyClass: 'local',
    primary: client.primaryOctraWalletMeta()
  });
  const picks = [];
  const toasts = [];
  let quitArg = null;
  let liveMouse = null;
  const pickQueue = [];
  const controls = {
    client,
    draw() {},
    setMouse(v) {
      liveMouse = v;
    },
    open(tab) {
      app.tab = tab;
      app.scroll = 0;
    },
    notify(msg, err) {
      toasts.push({ msg, err: Boolean(err) });
    },
    feed() {},
    clearFeed() {},
    busy() {},
    task: fn => fn(),
    quit(arg) {
      quitArg = arg;
    },
    height: () => 30,
    ask: async () => '',
    confirm: async () => true,
    info: async () => null,
    pick: async (title, options, desc, initial = 0, layout = {}) => {
      picks.push({ title, options, desc, initial, layout });
      return pickQueue.shift() ?? options[0]?.value;
    },
    dialog: async () => null,
    previewChat: async () => null
  };
  const actions = createActions(app, controls);
  await actions.refresh(false, false);

  const tm = theme({ COLORTERM: 'truecolor' }, true, true);
  const rendered = frame(app, tm, 140, 32).map(plain).join('\n');
  assert.ok(rendered.includes(LOCAL_HEADER_CTA));
  assert.ok(rendered.includes('/backup'));
  assert.equal(rendered.includes('privacy unverified'), false);
  const ctaTargets = app.targets.filter(x => x.upgradeCta);
  assert.ok(ctaTargets.length >= 2, 'expected clickable CTA in both persisted amber bar and home overview');
  assert.equal(ctaTargets[0].length, 134, 'persisted amber CTA bar should span full inner terminal width');
  for (const tab of sections) {
    app.tab = tab;
    const tabRows = frame(app, tm, 140, 32);
    const tabText = tabRows.map(plain).join('\n');
    assert.ok(tabText.includes(LOCAL_HEADER_CTA) && tabText.includes('/backup'), `missing amber CTA bar on ${tab}`);
    assert.ok(
      tabRows.some(r => r.includes('48;2;245;166;35m')),
      `missing amber background styling on ${tab}`
    );
  }
  const narrow = frame(app, tm, 40, 12).map(plain).join('\n');
  assert.ok(narrow.includes('back up now') && narrow.includes('/backup'), 'narrow amber CTA bar should keep command visible');
  app.tab = 'home';

  const kb = keyboard(app, actions, controls);
  for (const tab of sections.slice(1)) {
    app.tab = tab;
    app.cursor[tab] = 0;
    kb.browseKey({ name: 'down', text: '' });
    const afterDown = app.cursor[tab] || 0;
    kb.browseKey({ name: 'up', text: '' });
    assert.equal(app.cursor[tab] || 0, 0);
    kb.browseKey({ name: 'text', text: 'j' });
    assert.equal(app.cursor[tab] || 0, afterDown);
    kb.browseKey({ name: 'text', text: 'k' });
    assert.equal(app.cursor[tab] || 0, 0);
  }
  app.tab = 'home';

  pickQueue.push('stay');
  await actions.submit('/upgrade-to-circle');
  const brief = picks.pop();
  assert.equal(brief.options[0].value, 'continue');
  const secHeadings = (brief.layout?.sections || []).map(([k]) => k);
  for (const [k] of CIRCLE_BACKUP_BRIEFING) assert.ok(secHeadings.includes(k));
  assert.equal(brief.desc.includes('·'), false);
  assert.equal(brief.desc.includes('|'), false);

  for (const cmd of ['/members', '/chat sync', '/checkout', '/push']) {
    pickQueue.push('stay');
    await actions.submit(cmd);
    const p = picks.pop();
    assert.equal(p.options[0].value, 'backup');
    assert.equal(p.options[0].label, 'back up to encrypted circle');
    assert.equal(p.options[1].value, 'stay');
    assert.equal(p.options[1].label, 'stay local');
  }

  pickQueue.push('circle', 'stay');
  await actions.submit('/recovery');
  const recPick = picks[picks.length - 2];
  assert.ok(recPick.options.some(o => o.value === 'export'));
  assert.ok(recPick.options.some(o => o.label === 'back up to an encrypted circle'));

  setSetting('mouse', false);
  setSetting('show_overview', false);
  setSetting('session_ttl_sec', 3600);
  assert.equal(loadSettings().mouse, false);
  assert.equal(loadSettings().show_overview, false);
  assert.equal(loadSettings().session_ttl_sec, 3600);
  const reloaded = createWorkspace({
    workspaceMode: 'local',
    workspaceId: client.workspaceId,
    showOverview: loadSettings().show_overview
  });
  assert.equal(reloaded.showOverview, false);

  await actions.submit('/settings');
  assert.equal(app.tab, 'settings');
  const settingsText = frame(app, tm, 140, 32).map(plain).join('\n');
  assert.ok(settingsText.includes('8 settings'), 'top nav should include 8 settings tab');
  assert.ok(settingsText.includes('mainnet'), 'settings tab should display active mainnet network');
  assert.ok(settingsText.includes('back up to encrypted circle'), 'settings tab should prominently include backup');
  assert.ok(settingsText.includes('exit workspace'), 'settings tab should allow returning to main screen');
  app.cursor.settings = 0;
  pickQueue.push('devnet');
  await actions.activate();
  assert.equal(client.network, 'devnet');
  assert.equal(app.network, 'devnet');
  assert.equal(loadLocalConfig().network, 'devnet');
  assert.equal(loadSettings().default_network, 'devnet');
  const unlockedAfterSwitch = await LocalWorkspaceClient.unlock({
    workspaceId: client.workspaceId,
    password: pw,
    stateDir: home
  });
  assert.equal(unlockedAfterSwitch.network, 'devnet');
  unlockedAfterSwitch.wipeKeys();
  pickQueue.push('mainnet');
  await actions.submit('/network');
  assert.equal(client.network, 'mainnet');
  assert.equal(app.network, 'mainnet');
  assert.equal(loadLocalConfig().network, 'mainnet');

  const settingsList = sectionItems(app, 'settings');
  app.cursor.settings = settingsList.findIndex(x => x.id === 'mouse');
  await actions.activate();
  assert.equal(liveMouse, true, 'toggling mouse in settings tab should update live terminal mouse mode immediately');

  app.cursor.settings = settingsList.findIndex(x => x.id === 'exit_workspace');
  await actions.activate();
  assert.deepEqual(quitArg, { mainScreen: true });

  const launcherOpts = workspaceLauncherChoices(
    [
      { workspace_id: created1.workspace_id, workspace_name: 'Local One', workspace_mode: 'local', network: 'mainnet' },
      { workspace_id: created2.workspace_id, workspace_name: 'Local Two', workspace_mode: 'local', network: 'devnet' }
    ],
    created1.workspace_id
  );
  assert.equal(launcherOpts[0].value, 'open:' + created1.workspace_id);
  assert.ok(launcherOpts.some(o => o.value === 'new_local'));
  assert.ok(launcherOpts.some(o => o.value === 'delete'));

  app.folderGrant = { path: '/tmp/ephemeral', mode: 'read', remainingTurns: 1 };
  pickQueue.push(created2.workspace_id);
  await actions.submit('/workspace');
  assert.equal(app.folderGrant, null);
  assert.deepEqual(quitArg, { switchTo: created2.workspace_id });
  assert.equal(loadLocalConfig().workspace_id, created2.workspace_id);
});

test('M3: Gate-4 regressions (real daemon live switchNetwork without EPIPE and foreign lock rejection)', async t => {
  const home = tmpDir(t, 'octra-m3-g4-');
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

  const pw = 'm3-g4-daemon-switch-123';
  const c1 = await LocalWorkspaceClient.create({ workspaceName: 'Net Alpha', handle: 'alex', password: pw, stateDir: home });
  const c2 = await LocalWorkspaceClient.create({ workspaceName: 'Net Beta', handle: 'alex', password: pw, stateDir: home });
  upsertWorkspace({
    workspace_mode: 'local',
    workspace_id: c1.workspace_id,
    workspace_name: 'Net Alpha',
    handle: 'alex',
    owner: c1.owner,
    network: 'mainnet'
  });
  upsertWorkspace({
    workspace_mode: 'local',
    workspace_id: c2.workspace_id,
    workspace_name: 'Net Beta',
    handle: 'alex',
    owner: c2.owner,
    network: 'mainnet'
  });
  const sock = path.join(home, 'session.sock');
  const sess = await spawnSessionDaemon(c1.client, { cliPath: CLI_PATH, ttlSec: 300, sock });
  t.after(async () => {
    try {
      await lockOrRejectForeignSession(c1.client, { sockPath: sock });
    } catch (err) {
      if (!['ENOENT', 'ECONNREFUSED'].includes(err?.code)) process.emitWarning(String(err));
    }
  });
  assert.equal(sess.network, 'mainnet');

  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: c1.workspace_id,
    workspace: 'Net Alpha',
    network: 'mainnet',
    privacyClass: 'local',
    session: sess,
    primary: c1.client.primaryOctraWalletMeta()
  });
  const pickQueue = ['devnet', 'mainnet'];
  const controls = {
    client: c1.client,
    draw() {},
    open(tab) {
      app.tab = tab;
    },
    notify() {},
    feed() {},
    clearFeed() {},
    busy() {},
    task: fn => fn(),
    quit() {},
    height: () => 30,
    ask: async () => '',
    confirm: async () => true,
    info: async () => null,
    pick: async () => pickQueue.shift(),
    dialog: async () => null,
    previewChat: async () => null,
    sessionOwnerToken: s => ownerSessionToken(c1.client, s),
    respawnSession: async c => spawnSessionDaemon(c, { cliPath: CLI_PATH, ttlSec: 300, sock })
  };
  const actions = createActions(app, controls);
  await actions.submit('/network');
  assert.equal(c1.client.network, 'devnet');
  assert.equal(app.network, 'devnet');
  assert.equal(app.session?.network, 'devnet');
  assert.equal((await pingSession(sock))?.network, 'devnet');

  await actions.submit('/network');
  assert.equal(c1.client.network, 'mainnet');
  assert.equal(app.network, 'mainnet');
  assert.equal(app.session?.network, 'mainnet');
  assert.equal((await pingSession(sock))?.network, 'mainnet');

  await assert.rejects(
    lockOrRejectForeignSession(c2.client, { session: null, sockPath: sock }),
    /another workspace session is unlocked/i
  );
  assert.equal((await pingSession(sock))?.workspace_id, c1.workspace_id);
  const locked = await lockOrRejectForeignSession(c1.client, { session: null, sockPath: sock });
  assert.equal(locked, true);
  assert.equal(await pingSession(sock), null);

  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ workspace_mode: 'local', workspace_id: c1.workspace_id, workspace_name: 'Net Alpha', network: 'mainnet' })
  );
  const appB = createWorkspace({
    workspaceMode: 'local',
    workspaceId: c2.workspace_id,
    workspace: 'Net Beta',
    network: 'mainnet',
    privacyClass: 'local',
    primary: c2.client.primaryOctraWalletMeta()
  });
  const actB = createActions(appB, { ...controls, client: c2.client, pick: async () => 'devnet', respawnSession: null });
  await actB.submit('/network');
  const regAfterB = listWorkspaces({ stateDir: home });
  assert.equal(
    regAfterB.find(w => w.workspace_id === c2.workspace_id)?.workspace_name,
    'Net Beta',
    'F4: switchNetwork must not rename non-active workspace'
  );
  assert.equal(regAfterB.find(w => w.workspace_id === c2.workspace_id)?.network, 'devnet');
  assert.equal(
    loadLocalConfig().workspace_id,
    c1.workspace_id,
    'F4: switchNetwork on --workspace B must not hijack active config pointer'
  );
});

test('M3: Gate-6 regressions (presetMode overrides localMode and CryptoError triggers get_vault fallback)', async t => {
  const wizRes = await runSetupWizard({ localMode: true, presetMode: 'demo', forceRepl: true });
  assert.equal(wizRes, null, 'presetMode must take precedence over stale localMode');

  const calls = [];
  t.mock.method(AgentCloudClient, 'unlock', async args => {
    calls.push(args.vaultV2);
    if (calls.length === 1) throw new CryptoError('cached vault decryption failed');
    return { circleId: args.circleId, recoveredFromChain: true };
  });
  const circleId = 'oct' + 'A'.repeat(44);
  const client = await getUnlockedClient(
    {},
    'password',
    {
      cfg: { circle_id: circleId, vault_v2: 'stale-corrupted-vault' },
      entry: null,
      workspaceMode: 'circle',
      workspaceId: circleId,
      rpcUrl: 'https://rpc.octra.network',
      network: 'mainnet',
      circleId,
      handle: 'alex'
    },
    'correct-password-123'
  );
  assert.deepEqual(calls, ['stale-corrupted-vault', '']);
  assert.equal(client.recoveredFromChain, true);

  let infoShown = false;
  const pickReplies = ['continue'];
  const briefRes = await openCircleBackupBriefing({
    client: { workspaceMode: 'local', signer: { address: 'oct' + 'B'.repeat(44) } },
    pick: async () => pickReplies.shift(),
    ask: async () => '',
    info: async () => {
      infoShown = true;
    }
  });
  assert.equal(briefRes, false, 'Esc/empty password after briefing must return false cleanly');
  assert.equal(infoShown, false, 'Esc/empty password after briefing must not render error modal');

  const home = tmpDir(t, 'octra-m3-g7-reset-');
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
  const created = await LocalWorkspaceClient.create({
    workspaceName: 'ResetCheck',
    handle: 'alex',
    password: 'm3-reset-password-123',
    stateDir: home
  });
  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: created.workspace_id,
    workspace: 'ResetCheck',
    network: 'mainnet',
    primary: created.client.primaryOctraWalletMeta()
  });
  app.ephemeralChat = true;
  app.feed.push({ role: 'user', text: 'EPHEMERAL_SECRET_MARKER' });
  const actions = createActions(app, {
    client: created.client,
    draw() {},
    open() {},
    notify() {},
    feed() {},
    clearFeed() {
      app.feed.length = 0;
    },
    busy() {},
    task: fn => fn(),
    quit() {},
    height: () => 30,
    ask: async () => '',
    confirm: async () => true,
    info: async () => null,
    pick: async () => null,
    dialog: async () => null,
    previewChat: async () => null
  });
  const items = sectionItems(app, 'settings');
  app.tab = 'settings';
  app.cursor.settings = items.findIndex(x => x.id === 'reset');
  await actions.activate();
  assert.equal(app.ephemeralChat, false);
  assert.equal(
    app.feed.some(m => String(m?.text || '').includes('EPHEMERAL_SECRET_MARKER')),
    false,
    'Codex M2: reset preferences must purge memory-only feed via switchChatMode(device)'
  );

  mockPinnedHttp(t, async (_url, { body }) => {
    const req = JSON.parse(body || '{}');
    if (req.method === 'octra_balance') return { json: async () => ({ result: { balance_raw: '0' } }) };
    if (req.method === 'octra_feeQuote') return { json: async () => ({ result: { min_fee_raw: '10000' } }) };
    return { json: async () => ({ result: {} }) };
  });
  const fundPicks = [];
  const fundReplies = ['continue', 'stay'];
  let pausedInfo = false;
  const zeroOctRes = await openCircleBackupBriefing({
    client: created.client,
    pick: async (title, choices, desc) => {
      fundPicks.push({ title, choices, desc });
      return fundReplies.shift() ?? 'stay';
    },
    confirm: async () => true,
    info: async title => {
      if (/paused/i.test(title)) pausedInfo = true;
    }
  });
  assert.equal(zeroOctRes, false, 'Gemini M5: staying local from 0-OCT funding screen returns false');
  assert.equal(pausedInfo, false, 'Gemini M5: 0-OCT wallet must enter funding flow, NOT circle backup paused');
  assert.equal(fundPicks.length, 2, 'briefing must default directly to client network without extra network picker');
  assert.equal(fundPicks.at(-1)?.title, 'fund wallet to back up to encrypted circle');
  assert.equal(fundPicks.at(-1)?.choices[0]?.value, 'retry');
});

test('M3: Gate-9 regressions (H1 shell flag preservation, CLI>env precedence, legacy v0.8.x switchNetwork pointer)', async t => {
  const { spawnSync } = await import('node:child_process');
  const h1 = tmpDir(t, 'octra-m3-g9-first-');
  const pw = 'gate9-shell-flags-pw-123';
  const r1 = spawnSync(
    process.execPath,
    [CLI_PATH, 'shell', '--devnet', '--local', '--password', pw, '--no-shell', '--no-unlock', '--json'],
    { env: { ...process.env, OCTRA_HOME: h1, OCTRA_NETWORK: 'mainnet', OCTRA_RPC: '' }, encoding: 'utf8' }
  );
  assert.equal(r1.status, 0, `H1: first-run shell --devnet --local failed: ${r1.stderr}`);
  const out1 = JSON.parse(r1.stdout);
  assert.equal(out1.network, 'devnet', 'H1: CLI --devnet must beat OCTRA_NETWORK=mainnet and survive first-run shell');

  const h2 = tmpDir(t, 'octra-m3-g9-rpc-');
  const customRpc = 'http://127.0.0.1:41417/rpc';
  const r2 = spawnSync(
    process.execPath,
    [CLI_PATH, 'shell', '--devnet', '--rpc', customRpc, '--local', '--password', pw, '--no-shell', '--no-unlock', '--json'],
    { env: { ...process.env, OCTRA_HOME: h2 }, encoding: 'utf8' }
  );
  assert.equal(r2.status, 0, `H1: first-run shell --devnet --rpc failed: ${r2.stderr}`);
  const cfg2 = JSON.parse(fs.readFileSync(path.join(h2, 'config.json'), 'utf8'));
  assert.equal(cfg2.network, 'devnet');
  assert.equal(cfg2.rpc_url, customRpc, 'H1: explicit --rpc must survive first-run shell');

  const h3 = tmpDir(t, 'octra-m3-g9-legacy-');
  const prevHome = process.env.OCTRA_HOME;
  const prevOffline = process.env.OCTRA_OFFLINE;
  process.env.OCTRA_HOME = h3;
  process.env.OCTRA_OFFLINE = '1';
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
    if (prevOffline === undefined) delete process.env.OCTRA_OFFLINE;
    else process.env.OCTRA_OFFLINE = prevOffline;
  });
  const loc = await LocalWorkspaceClient.create({ workspaceName: 'SideLocal', handle: 'alex', password: pw, stateDir: h3 });
  t.after(() => loc.client.wipeKeys());
  upsertWorkspace({
    workspace_mode: 'local',
    workspace_id: loc.workspace_id,
    workspace_name: 'SideLocal',
    handle: 'alex',
    owner: loc.owner,
    network: 'mainnet'
  });
  const legacyCircle = 'oct' + '1'.repeat(44);
  fs.writeFileSync(
    path.join(h3, 'config.json'),
    JSON.stringify({
      circle_id: legacyCircle,
      cloud_name: 'LegacyCircle',
      handle: 'owner',
      owner: loc.owner,
      network: 'mainnet'
    }),
    { mode: 0o600 }
  );
  const app = createWorkspace({
    workspaceMode: 'local',
    workspaceId: loc.workspace_id,
    workspace: 'SideLocal',
    network: 'mainnet',
    privacyClass: 'local',
    primary: loc.client.primaryOctraWalletMeta()
  });
  const actions = createActions(app, {
    client: loc.client,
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
    confirm: async () => true,
    info: async () => null,
    pick: async () => 'devnet',
    dialog: async () => null,
    previewChat: async () => null
  });
  await actions.submit('/network');
  const cfgAfter = JSON.parse(fs.readFileSync(path.join(h3, 'config.json'), 'utf8'));
  assert.equal(
    cfgAfter.circle_id,
    legacyCircle,
    'Gemini L2: switching side local workspace must not overwrite legacy v0.8.x circle pointer'
  );
});
