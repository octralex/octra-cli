import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { installFastOfflineScrypt } from './mock-scrypt.js';
installFastOfflineScrypt();
import { ClientBase } from '../lib/client-base.js';
import { AuthError, CryptoError, SessionError, ValidationError } from '../lib/errors.js';
import { LocalWorkspaceClient } from '../lib/local-client.js';
import { commitGraduatedConfigAt } from '../lib/local-graduate-journal.js';
import { localStorePaths, recoverStaleLock, withFileLock } from '../lib/local-store-io.js';
import { fetchOctraEncryptedBalance } from '../lib/octra-privacy.js';
import { executePrivacyAction } from '../lib/octra-privacy-tx.js';
import { readHandoffMarkdown } from '../lib/records.js';
import { searchRecords } from '../lib/work-journal.js';
import { readRecoveryFile } from '../lib/recovery.js';
import { saveJoin } from '../lib/ui-helpers.js';
import { generateEpochBundle, generateWallet } from '../lib/crypto-kdf.js';
import { briefingContext, launchAgent } from '../lib/agents.js';
import { executeIntent } from '../lib/intents.js';
import { matchesSession, matchesWorkspace, resolveEnvWorkspacePin } from '../lib/daemon-local.js';
import { executeTool } from '../lib/mcp.js';
import { agentEnvironment } from '../lib/process-env.js';
import { checkLocalRunnerStatus, formatCrontabLine, installLocalCrontab } from '../lib/routines.js';
import { parseIntent } from '../lib/intents-parse.js';
import {
  createEphemeralSession,
  loadActiveAgent,
  loadLocalConfig,
  lockLegacySession,
  ownerSessionToken,
  pingSession,
  saveActiveAgent,
  saveWorkspaceConfig,
  sessionCall,
  SESSION_PROTOCOL,
  startSessionServer,
  updateWorkspaceVault
} from '../lib/session.js';
import {
  DEFAULT_SETTINGS,
  getEffectiveSettings,
  loadSettings,
  resetSettings,
  setAgentModelSetting,
  setSetting,
  settingsFilePath,
  stateLockPath
} from '../lib/settings.js';
import { assertNoForbiddenKeys, resolveEffectiveSettings, validateSettingsDoc } from '../lib/settings-schema.js';
import {
  assertRegistryCapacity,
  deleteLocalStoreSafely,
  findWorkspace,
  listWorkspaces,
  MAX_WORKSPACES,
  updateRegistryRollover,
  upsertWorkspace
} from '../lib/workspace-registry.js';
import { writeRecoveryFile } from '../lib/recovery.js';
const CLI_PATH = fileURLToPath(new URL('../cli/cloud.js', import.meta.url));
function tmpDir(t, prefix = 'octra-m2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function runCli(args, env = {}) {
  return spawnSync(process.execPath, [CLI_PATH, ...args], { env: { ...process.env, ...env }, encoding: 'utf8', timeout: 15000 });
}

test('M2: settings-schema precedence, forbidden keys, strict validation, reset, and v0.8.x migration', t => {
  const stateDir = tmpDir(t);
  assert.equal(DEFAULT_SETTINGS.default_network, 'mainnet');
  for (const bad of [
    { password: 'x' },
    { nested: { privateKey: 'x' } },
    { arr: [{ owner_token: 'x' }] },
    { autoApprove: true },
    { folder_grant: '/tmp' },
    { allowUnrestricted: true },
    { enc_key_b64: 'abc' },
    { privB64: 'abc' },
    { mnemonic: 'words' },
    { SEED: 'hex' },
    JSON.parse('{"__proto__":{"polluted":1}}')
  ]) {
    assert.throws(() => assertNoForbiddenKeys(bad), ValidationError);
  }
  const eff = resolveEffectiveSettings(
    { ...DEFAULT_SETTINGS, session_ttl_sec: 3600, mouse: false, default_network: 'mainnet', default_agent: 'claude' },
    {
      cli: { ttl: '900', network: 'devnet', agent: 'codex', model: 'high' },
      env: { OCTRA_TTL: '7200', OCTRA_MOUSE: 'true', OCTRA_NETWORK: 'mainnet' },
      workspace: { network: 'mainnet', active_agent: 'kimi' }
    }
  );
  assert.equal(eff.session_ttl_sec, 900);
  assert.equal(eff.mouse, true);
  assert.equal(eff.default_network, 'devnet');
  assert.equal(eff.default_agent, 'kimi');
  assert.equal(eff.agent_models.codex, 'high');

  const circleId = generateWallet().address;
  fs.writeFileSync(
    path.join(stateDir, 'config.json'),
    JSON.stringify({
      network: 'mainnet',
      circle_id: circleId,
      cloud_name: 'Legacy Circle',
      handle: 'alex',
      owner: generateWallet().address,
      vault_v2: 'V2:legacy',
      ephemeral_chat: true,
      docs_circle_id: circleId,
      agent_models: { claude: 'opus' }
    })
  );
  const migrated = loadSettings({ stateDir });
  assert.equal(migrated.ephemeral_chat, true);
  assert.equal(migrated.docs_circle_id, circleId);
  assert.equal(migrated.agent_models.claude, 'opus');
  assert.equal(fs.existsSync(settingsFilePath(stateDir)), true);

  setSetting('mouse', 'false', { stateDir, fromCli: true });
  setAgentModelSetting('codex', 'medium', { stateDir });
  assert.equal(loadSettings({ stateDir }).mouse, false);
  assert.equal(loadSettings({ stateDir }).agent_models.codex, 'medium');

  const warnings = [];
  const rawWithExtra = { ...JSON.parse(fs.readFileSync(settingsFilePath(stateDir), 'utf8')), future_flag: 42 };
  fs.writeFileSync(settingsFilePath(stateDir), JSON.stringify(rawWithExtra));
  loadSettings({ stateDir, onWarning: w => warnings.push(w) });
  assert.equal(warnings.length, 1);
  assert.throws(() => validateSettingsDoc({ future_flag: 42 }, { strict: true }), ValidationError);
  assert.throws(() => validateSettingsDoc({ mouse: 'yes' }, { strict: false }), ValidationError);

  resetSettings('', { stateDir });
  assert.equal(fs.existsSync(settingsFilePath(stateDir)), true);
  assert.equal(loadSettings({ stateDir }).mouse, false);
  assert.equal(loadSettings({ stateDir }).default_network, 'mainnet');
  assert.equal(getEffectiveSettings({ stateDir }).session_ttl_sec, 1800);
});

test('M2: workspaces registry migration, 64-cap, rollover, inactive vault update, no local vault_v2, and safe delete', async t => {
  const stateDir = tmpDir(t);
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = stateDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  });

  const pw = 'local-m2-password-999';
  const created = await LocalWorkspaceClient.create({ workspaceName: 'Alpha Local', handle: 'alex', password: pw, stateDir });
  const localId = created.workspace_id;
  upsertWorkspace({
    workspace_mode: 'local',
    workspace_id: localId,
    workspace_name: 'Alpha Local',
    handle: 'alex',
    owner: created.owner,
    network: 'devnet',
    vault_v2: 'V2:must-never-persist'
  });
  const localEntry = findWorkspace(localId);
  assert.equal(localEntry.workspace_mode, 'local');
  assert.equal(localEntry.vault_v2, undefined);

  const c1 = generateWallet().address;
  const c2 = generateWallet().address;
  const owner = generateWallet().address;
  saveWorkspaceConfig({ network: 'mainnet', circle_id: c1, cloud_name: 'Team Circle', handle: 'alex', owner, vault_v2: 'V2:v1' });
  saveActiveAgent(c1, 'codex');
  assert.equal(loadActiveAgent(c1), 'codex');

  saveWorkspaceConfig({
    workspace_mode: 'local',
    workspace_id: localId,
    workspace_name: 'Alpha Local',
    handle: 'alex',
    owner: created.owner,
    network: 'devnet'
  });
  assert.equal(updateWorkspaceVault(c1, 'V2:updated-while-inactive'), true);
  assert.equal(findWorkspace(c1).vault_v2, 'V2:updated-while-inactive');

  assert.equal(updateRegistryRollover(c1, c2, 'public'), true);
  const rolled = findWorkspace(c2);
  assert.equal(rolled.root_circle_id, c1);
  assert.equal(rolled.circle_id, c2);

  const rec = await created.client.exportLocalRecovery();
  const insideRec = path.join(path.dirname(created.store_path), 'bad.octra.json');
  writeRecoveryFile(insideRec, rec);
  await assert.rejects(
    deleteLocalStoreSafely({
      workspaceId: localId,
      stateDir,
      recoveryPath: insideRec,
      verifyFn: r => LocalWorkspaceClient.verifyLocalRecovery({ record: r, password: pw })
    }),
    /outside the workspace directory/i
  );

  const outRec = path.join(stateDir, 'backup.octra.json');
  writeRecoveryFile(outRec, rec);
  await created.client.putContext({ slot: 'newer', body: 'advances write_seq' });
  await assert.rejects(
    deleteLocalStoreSafely({
      workspaceId: localId,
      stateDir,
      recoveryPath: outRec,
      verifyFn: r => LocalWorkspaceClient.verifyLocalRecovery({ record: r, password: pw })
    }),
    /write_seq/i
  );

  const freshRec = await created.client.exportLocalRecovery();
  writeRecoveryFile(outRec, freshRec);
  const del = await deleteLocalStoreSafely({
    workspaceId: localId,
    stateDir,
    recoveryPath: outRec,
    verifyFn: r => LocalWorkspaceClient.verifyLocalRecovery({ record: r, password: pw })
  });
  assert.equal(del.deleted, true);
  assert.equal(fs.existsSync(created.store_path), false);

  const fullDir = tmpDir(t, 'octra-m2-cap-');
  for (let i = 0; i < MAX_WORKSPACES; i++) {
    upsertWorkspace(
      { workspace_mode: 'circle', circle_id: generateWallet().address, workspace_name: `WS ${i}`, owner, network: 'devnet' },
      { stateDir: fullDir }
    );
  }
  assert.equal(listWorkspaces({ stateDir: fullDir }).length, MAX_WORKSPACES);
  assert.throws(
    () =>
      upsertWorkspace(
        { workspace_mode: 'circle', circle_id: generateWallet().address, workspace_name: 'Overflow', owner, network: 'devnet' },
        { stateDir: fullDir }
      ),
    /registry is full/i
  );
  assert.equal(listWorkspaces({ stateDir: fullDir }).length, MAX_WORKSPACES);

  const ambDir = tmpDir(t, 'octra-m2-amb-');
  upsertWorkspace(
    { workspace_mode: 'circle', circle_id: generateWallet().address, workspace_name: 'Shared', owner, network: 'devnet' },
    { stateDir: ambDir }
  );
  upsertWorkspace(
    { workspace_mode: 'circle', circle_id: generateWallet().address, workspace_name: 'Shared', owner, network: 'mainnet' },
    { stateDir: ambDir }
  );
  assert.throws(() => findWorkspace('Shared', { stateDir: ambDir }), /ambiguous/i);

  const lockDir = tmpDir(t, 'octra-m2-lock-');
  fs.writeFileSync(
    stateLockPath(lockDir),
    JSON.stringify({ pid: 9999998, host: os.hostname(), started_at: '2027-01-01T00:00:00Z', nonce: 'stale1' })
  );
  const unlocked = runCli(['workspace', 'unlock-store', '--state', '--json'], { OCTRA_HOME: lockDir });
  assert.equal(unlocked.status, 0, unlocked.stderr);
  assert.equal(JSON.parse(unlocked.stdout).removed, true);
  assert.equal(fs.existsSync(stateLockPath(lockDir)), false);
  assert.ok(loadLocalConfig());
});

test('M2: Wire v4, v1 vs v2 ownerSessionToken, dual v2/v3 legacy lock, local daemon, MCP pinning/latching, blockedCmd, and cron', async t => {
  const stateDir = tmpDir(t);
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = stateDir;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  });

  const w = generateWallet();
  const cid = generateWallet().address;
  const circleClient = { circleId: cid, rpcUrl: 'https://rpc.example', signer: { address: w.address, privB64: w.private_key } };
  const circleSess = { session_id: 'sid-1', circle_id: cid, rpc_url: 'https://rpc.example', address: w.address };
  const expectedV1 = crypto
    .createHmac('sha256', Buffer.from(w.private_key, 'base64'))
    .update(JSON.stringify(['octra:local-owner:v1', 'sid-1', cid, w.address, 'https://rpc.example']))
    .digest('hex');
  assert.equal(ownerSessionToken(circleClient, circleSess), expectedV1);

  const localA = (
    await LocalWorkspaceClient.create({ workspaceName: 'Local A', handle: 'alex', password: 'password-local-aaa', stateDir })
  ).client;
  const localB = (
    await LocalWorkspaceClient.create({ workspaceName: 'Local B', handle: 'alex', password: 'password-local-bbb', stateDir })
  ).client;
  const localSess = {
    session_id: 'sid-2',
    workspace_mode: 'local',
    workspace_id: localA.workspaceId,
    circle_id: null,
    rpc_url: localA.rpcUrl,
    address: localA.signer.address
  };
  const expectedV2 = crypto
    .createHmac('sha256', Buffer.from(localA.signer.privB64, 'base64'))
    .update(JSON.stringify(['octra:local-owner:v2', 'sid-2', 'local', localA.workspaceId, localA.signer.address, localA.rpcUrl]))
    .digest('hex');
  assert.equal(ownerSessionToken(localA, localSess), expectedV2);
  assert.equal(matchesWorkspace(localSess, localA), true);
  assert.equal(matchesWorkspace(localSess, localB), false);

  const v3Sock = path.join(stateDir, 'v3-legacy.sock');
  let v3LockedToken = '';
  const v3Server = net.createServer(sock => {
    sock.on('data', chunk => {
      const msg = JSON.parse(chunk.toString('utf8').trim());
      if (msg.v === 3 && msg.op === 'ping') {
        sock.write(
          JSON.stringify({
            v: 3,
            req_id: msg.req_id,
            ok: true,
            result: { session_id: 'sid-1', circle_id: cid, rpc_url: 'https://rpc.example', address: w.address }
          }) + '\n'
        );
      } else if (msg.v === 3 && msg.op === 'lock') {
        v3LockedToken = msg.owner_token || '';
        sock.write(JSON.stringify({ v: 3, req_id: msg.req_id, ok: true, result: { ok: true, locked: true } }) + '\n');
      } else {
        sock.write(
          JSON.stringify({ v: 3, req_id: msg.req_id, ok: false, error: { code: 'ERR_PROTOCOL', message: 'mismatch' } }) + '\n'
        );
      }
    });
  });
  await new Promise(r => v3Server.listen(v3Sock, r));
  t.after(() => v3Server.close());
  const lockedV3 = await lockLegacySession(v3Sock, 3000, p => ownerSessionToken(circleClient, p));
  assert.equal(lockedV3.locked, true);
  assert.equal(v3LockedToken, expectedV1);

  const envLocal = agentEnvironment('claude', '/tmp/s.sock', localA.workspaceId);
  assert.equal(envLocal.OCTRA_WORKSPACE, localA.workspaceId);
  assert.equal(envLocal.OCTRA_CIRCLE, undefined);
  assert.equal(envLocal.OCTRA_CLOUD_CIRCLE, undefined);
  assert.throws(() => resolveEnvWorkspacePin({ OCTRA_WORKSPACE: localA.workspaceId, OCTRA_CIRCLE: cid }), AuthError);

  const sockA = path.join(stateDir, 'local-a.sock');
  const srvA = await startSessionServer(localA, { sockPath: sockA, ttlSec: 120 });
  const pingA = await sessionCall('ping', {}, sockA);
  assert.equal(pingA.session_protocol, SESSION_PROTOCOL);
  assert.equal(pingA.workspace_mode, 'local');
  assert.equal(pingA.workspace_id, localA.workspaceId);
  assert.equal(pingA.circle_id, null);
  await localA.putContext({ slot: 'projects/raw-test', title: 'Raw', body: 'hello raw' });
  const rawCtx = await sessionCall('ctx_raw', { slot: 'projects/raw-test', owner_token: srvA.ownerToken }, sockA);
  assert.ok(rawCtx && rawCtx.slot === 'projects/raw-test');
  await assert.rejects(
    sessionCall('circle_info', { circleId: cid, owner_token: srvA.ownerToken }, sockA),
    err => err instanceof ValidationError && /octra backup|upgrade-to-circle/.test(err.message)
  );
  await assert.rejects(executeTool('cloud_status', {}, { sockPath: sockA, expectedWorkspaceId: localB.workspaceId }), AuthError);

  const mcpProc = spawn(process.execPath, [CLI_PATH, 'mcp-server'], {
    env: {
      ...process.env,
      OCTRA_HOME: stateDir,
      OCTRA_SOCK: sockA,
      OCTRA_WORKSPACE: '',
      OCTRA_CIRCLE: '',
      OCTRA_CLOUD_CIRCLE: ''
    },
    stdio: ['pipe', 'pipe', 'pipe']
  });
  t.after(() => mcpProc.kill('SIGKILL'));
  const replies = [];
  let buf = '';
  mcpProc.stdout.on('data', d => {
    buf += d.toString('utf8');
    for (let nl = buf.indexOf('\n'); nl !== -1; nl = buf.indexOf('\n')) {
      replies.push(JSON.parse(buf.slice(0, nl)));
      buf = buf.slice(nl + 1);
    }
  });
  const rpcMcp = async msg => {
    const before = replies.length;
    mcpProc.stdin.write(JSON.stringify(msg) + '\n');
    for (let i = 0; i < 60 && replies.length === before; i++) await new Promise(r => setTimeout(r, 25));
    return replies[replies.length - 1];
  };
  const r1 = await rpcMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'cloud_status', arguments: {} } });
  assert.equal(r1.result.isError, undefined);
  await srvA.close();
  const srvB = await startSessionServer(localB, { sockPath: sockA, ttlSec: 120 });
  t.after(() => srvB.close());
  const r2 = await rpcMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'cloud_status', arguments: {} } });
  assert.equal(r2.result.isError, true);
  assert.match(r2.result.content[0].text, /different workspace/i);

  for (const blocked of [['config', 'list'], ['workspace', 'ls'], ['upgrade-to-circle']]) {
    const res = runCli(blocked, { OCTRA_HOME: stateDir, OCTRA_AGENT: 'claude' });
    assert.notEqual(res.status, 0);
    assert.match(res.stderr, /requires the owner terminal/i);
  }

  const lineA = formatCrontabLine({ id: 'sweep', schedule: '*/15 * * * *' }, { workspaceId: localA.workspaceId });
  const lineB = formatCrontabLine({ id: 'sweep', schedule: '*/15 * * * *' }, { workspaceId: cid });
  assert.ok(lineA.includes(`OCTRA_WORKSPACE='${localA.workspaceId}'`));
  assert.ok(lineB.includes(`OCTRA_WORKSPACE='${cid}'`));
  assert.notEqual(lineA, lineB);

  const prevNetEnv = process.env.OCTRA_NETWORK;
  const prevHomeEnv = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = stateDir;
  t.after(() => {
    if (prevNetEnv === undefined) delete process.env.OCTRA_NETWORK;
    else process.env.OCTRA_NETWORK = prevNetEnv;
    if (prevHomeEnv === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHomeEnv;
  });
  const { resolveWorkspace } = await import('../cli/parse.js');
  const { saveChatHistory, loadChatHistory } = await import('../lib/session.js');
  const devRes = resolveWorkspace({ workspace: localA.workspaceId, devnet: true });
  assert.equal(devRes.network, 'devnet');
  assert.equal(devRes.rpcUrl, 'https://devnet.octrascan.io/rpc');
  const mainRes = resolveWorkspace({ workspace: localA.workspaceId, mainnet: true });
  assert.equal(mainRes.network, 'mainnet');
  assert.equal(mainRes.rpcUrl, 'https://octra.network/rpc');
  process.env.OCTRA_NETWORK = 'devnet';
  const envRes = resolveWorkspace({ workspace: localA.workspaceId });
  assert.equal(envRes.network, 'devnet');
  assert.equal(envRes.rpcUrl, 'https://devnet.octrascan.io/rpc');
  delete process.env.OCTRA_NETWORK;
  saveChatHistory(localA.workspaceId, [{ kind: 'you', text: 'hi', ts: new Date().toISOString() }]);
  assert.equal(loadChatHistory(localA.workspaceId).length, 1);
  const clr = runCli(['clear', '--workspace', localA.workspaceId, '--json'], { OCTRA_HOME: stateDir });
  assert.equal(clr.status, 0, clr.stderr);
  assert.equal(loadChatHistory(localA.workspaceId).length, 0);
});

test('M2: Codex Gate-4 regressions (H3 OCTRA_NETWORK/receive parity, H4 typo workspace fail-closed, M1 join lock order, M2 custom-RPC passwd)', async t => {
  const home = tmpDir(t, 'octra-m2-g4-');
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  });

  const pwA = 'm2-g4-alpha-password-123';
  const pwB = 'm2-g4-beta-password-456';
  const initA = runCli(['init', '--local', '--no-shell', '--json', '--name', 'Alpha', '--handle', 'alex'], {
    OCTRA_HOME: home,
    OCTRA_PASSWORD: pwA
  });
  assert.equal(initA.status, 0, initA.stderr);
  const wsA = JSON.parse(initA.stdout);
  t.after(() => {
    runCli(['lock'], { OCTRA_HOME: home, OCTRA_PASSWORD: pwA });
  });

  const envMismatch = runCli(['status', '--json'], { OCTRA_HOME: home, OCTRA_NETWORK: 'devnet' });
  assert.notEqual(envMismatch.status, 0, 'H3: OCTRA_NETWORK=devnet must reject mainnet daemon');
  assert.match(envMismatch.stderr, /different workspace or endpoint/i);
  const recvEnvMismatch = runCli(['receive', '--json'], { OCTRA_HOME: home, OCTRA_NETWORK: 'devnet' });
  assert.notEqual(recvEnvMismatch.status, 0, 'H3: receive with OCTRA_NETWORK=devnet must reject mainnet daemon');

  assert.equal(runCli(['lock'], { OCTRA_HOME: home, OCTRA_PASSWORD: pwA }).status, 0);
  const unlockDev = runCli(['unlock', '--devnet'], { OCTRA_HOME: home, OCTRA_PASSWORD: pwA });
  assert.equal(unlockDev.status, 0, unlockDev.stderr);
  const recvDev = runCli(['receive', '--json'], { OCTRA_HOME: home });
  assert.equal(recvDev.status, 0, recvDev.stderr);
  const recvDevJson = JSON.parse(recvDev.stdout);
  assert.equal(recvDevJson.network, 'devnet', 'H3: receive must match unlocked devnet daemon network');
  assert.match(recvDevJson.explorer, /devnet\.octrascan\.io/);

  const otherHome = tmpDir(t, 'octra-m2-g4-other-');
  const recBPath = path.join(home, 'beta.octra.json');
  const initB = runCli(
    ['init', '--local', '--no-unlock', '--no-shell', '--json', '--name', 'Beta', '--handle', 'bob', '--recovery-out', recBPath],
    { OCTRA_HOME: otherHome, OCTRA_PASSWORD: pwB }
  );
  assert.equal(initB.status, 0, initB.stderr);

  const joinWhileLocked = runCli(['join', '--recovery', recBPath, '--json'], { OCTRA_HOME: home, OCTRA_PASSWORD: pwB });
  assert.notEqual(joinWhileLocked.status, 0, 'M1: join --recovery while another workspace is unlocked must fail');
  const cfgAfterJoinFail = JSON.parse(fs.readFileSync(path.join(home, 'config.json'), 'utf8'));
  assert.equal(cfgAfterJoinFail.workspace_id, wsA.workspace_id, 'M1: failed join must NOT mutate active pointer');

  assert.equal(runCli(['lock'], { OCTRA_HOME: home, OCTRA_PASSWORD: pwA }).status, 0);
  const customRpc = 'http://127.0.0.1:18999/rpc';
  const unlockCustom = runCli(['unlock', '--rpc', customRpc], { OCTRA_HOME: home, OCTRA_PASSWORD: pwA });
  assert.equal(unlockCustom.status, 0, unlockCustom.stderr);
  const newPwA = 'm2-g4-alpha-rotated-789';
  const passwdRes = runCli(['passwd', '--json'], { OCTRA_HOME: home, OCTRA_PASSWORD: pwA, OCTRA_NEW_PASSWORD: newPwA });
  assert.equal(passwdRes.status, 0, passwdRes.stderr);
  const passwdJson = JSON.parse(passwdRes.stdout);
  assert.equal(passwdJson.session_locked, true, 'M2: passwd must lock custom-RPC local daemon');
  assert.equal(passwdJson.session_lock_warning, undefined);

  const cid = generateWallet().address;
  const owner = generateWallet().address;
  upsertWorkspace(
    { workspace_mode: 'circle', circle_id: cid, workspace_name: 'Accounting', handle: 'alex', owner, network: 'mainnet' },
    { stateDir: home }
  );
  fs.writeFileSync(
    path.join(home, 'config.json'),
    JSON.stringify({ workspace_mode: 'circle', workspace_id: cid, circle_id: cid, network: 'mainnet', owner }, null, 2)
  );
  const { saveChatHistory, loadChatHistory } = await import('../lib/session.js');
  saveChatHistory(cid, [{ kind: 'you', text: 'keep me', ts: new Date().toISOString() }]);
  const badClear = runCli(['clear', '--workspace', 'Accouting', '--json'], { OCTRA_HOME: home });
  assert.notEqual(badClear.status, 0, 'H4: misspelled --workspace must fail closed');
  assert.match(badClear.stderr, /not found/i);
  assert.equal(loadChatHistory(cid).length, 1, 'H4: active Circle chat history must NOT be deleted on typo');

  const oldC = generateWallet().address;
  const newC = generateWallet().address;
  const rollOwner = generateWallet();
  const rollHome = tmpDir(t, 'octra-m2-f2-');
  upsertWorkspace(
    {
      workspace_mode: 'circle',
      circle_id: oldC,
      workspace_name: 'Rolled',
      handle: 'alex',
      owner: rollOwner.address,
      network: 'mainnet'
    },
    { stateDir: rollHome }
  );
  fs.writeFileSync(
    path.join(rollHome, 'config.json'),
    JSON.stringify(
      { workspace_mode: 'circle', workspace_id: oldC, circle_id: oldC, network: 'mainnet', owner: rollOwner.address },
      null,
      2
    )
  );
  const rolledClient = {
    workspaceMode: 'circle',
    circleId: newC,
    shardChain: [oldC, newC],
    network: 'mainnet',
    rpcUrl: 'https://octra.network/rpc',
    handle: 'alex',
    keyEpoch: 1,
    signer: { address: rollOwner.address, privB64: rollOwner.private_key },
    async getStatus() {
      return { workspace_mode: 'circle', circle_id: newC, network: 'mainnet', address: rollOwner.address };
    }
  };
  const rollSock = path.join(rollHome, 'session.sock');
  const rollSrv = await startSessionServer(rolledClient, { sockPath: rollSock, ttlSec: 120 });
  t.after(() => rollSrv.close());
  const runCliAsync = (args, env = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, ...args], { env: { ...process.env, ...env } });
      let [stdout, stderr] = ['', ''];
      child.stdout.on('data', d => (stdout += d));
      child.stderr.on('data', d => (stderr += d));
      child.once('error', reject);
      child.once('close', status => resolve({ status, stdout, stderr }));
    });
  const stOldCfg = await runCliAsync(['status', '--json'], { OCTRA_HOME: rollHome, OCTRA_SOCK: rollSock });
  assert.equal(
    stOldCfg.status,
    0,
    'F2: stale config pointing to pre-rollover Circle must work with rolled daemon: ' + stOldCfg.stderr
  );
  assert.equal(JSON.parse(stOldCfg.stdout).circle_id, newC);
  const stOldPin = await runCliAsync(['status', '--json'], { OCTRA_HOME: rollHome, OCTRA_SOCK: rollSock, OCTRA_WORKSPACE: oldC });
  assert.equal(
    stOldPin.status,
    0,
    'F2: cron/env pinned to root pre-rollover Circle must work after rollover: ' + stOldPin.stderr
  );
  const mcpRolled = await executeTool('cloud_status', {}, { sockPath: rollSock, expectedWorkspaceId: oldC });
  assert.equal(mcpRolled.circle_id, newC, 'F2: MCP pinned to pre-rollover Circle must accept rolled daemon');
  const unrelatedC = generateWallet().address;
  await assert.rejects(
    executeTool('cloud_status', {}, { sockPath: rollSock, expectedWorkspaceId: unrelatedC }),
    /different workspace/i
  );

  const gradHome = tmpDir(t, 'octra-m2-f5-');
  const f5Rec = path.join(gradHome, 'f5-backup.octra.json');
  const f5Init = runCli(
    [
      'init',
      '--local',
      '--no-unlock',
      '--no-shell',
      '--json',
      '--name',
      'Graduated',
      '--handle',
      'alex',
      '--recovery-out',
      f5Rec
    ],
    { OCTRA_HOME: gradHome, OCTRA_PASSWORD: pwA }
  );
  assert.equal(f5Init.status, 0, f5Init.stderr);
  const f5Ws = JSON.parse(f5Init.stdout);
  const { markWorkspaceMigrated } = await import('../lib/workspace-registry.js');
  markWorkspaceMigrated(f5Ws.workspace_id, newC, { stateDir: gradHome });
  const f5NoSeq = runCli(['join', '--recovery', f5Rec, '--yes', '--no-unlock', '--json'], {
    OCTRA_HOME: gradHome,
    OCTRA_PASSWORD: pwA
  });
  assert.notEqual(f5NoSeq.status, 0, 'Kimi H1: --yes alone must refuse overwriting existing local store without --overwrite-seq');
  assert.match(f5NoSeq.stderr, /current write_seq 4.*backup write_seq 4/i);
  const f5ForceNoSeq = runCli(['join', '--recovery', f5Rec, '--force', '--no-unlock', '--json'], {
    OCTRA_HOME: gradHome,
    OCTRA_PASSWORD: pwA
  });
  assert.notEqual(
    f5ForceNoSeq.status,
    0,
    'Kimi H1: --force alone must refuse overwriting existing local store without --overwrite-seq'
  );
  const f5Join = runCli(['join', '--recovery', f5Rec, '--overwrite-seq', '4', '--no-unlock', '--json'], {
    OCTRA_HOME: gradHome,
    OCTRA_PASSWORD: pwA
  });
  assert.equal(f5Join.status, 0, f5Join.stderr);
  const f5Status = runCli(['status', '--json'], { OCTRA_HOME: gradHome, OCTRA_PASSWORD: pwA });
  assert.equal(f5Status.status, 0, 'F5: restored backup of graduated workspace must be openable: ' + f5Status.stderr);

  assert.throws(
    () => resolveEnvWorkspacePin({ OCTRA_WORKSPACE: oldC, OCTRA_CIRCLE: oldC, OCTRA_CLOUD_CIRCLE: newC }),
    AuthError,
    'conflicting OCTRA_CLOUD_CIRCLE must fail closed even when OCTRA_WORKSPACE === OCTRA_CIRCLE'
  );
  assert.throws(() => parseIntent('encrypt 5 usdc'), ValidationError);
  assert.throws(() => parseIntent('decrypt 5 eth'), ValidationError);

  const cronDir = tmpDir(t, 'octra-m2-cron-mig-');
  const fakeBin = path.join(cronDir, 'bin');
  const cronFile = path.join(cronDir, 'crontab.txt');
  fs.mkdirSync(fakeBin, { mode: 0o755 });
  fs.writeFileSync(
    path.join(fakeBin, 'crontab'),
    `#!/bin/sh
if [ "$1" = "-l" ]; then
  if [ -f "${cronFile}" ]; then cat "${cronFile}"; exit 0; fi
  echo "no crontab for test" >&2; exit 1
elif [ "$1" = "-" ]; then
  cat > "${cronFile}"; exit 0
fi
exit 1
`,
    { mode: 0o755 }
  );
  const routine = { id: 'digest-e33b', name: 'digest', schedule: '0 9 * * *', agent: 'codex', task: 'summarize', enabled: true };
  const otherWs = 'local:' + 'b'.repeat(32);
  const otherLine = formatCrontabLine(
    { id: 'other-1234', name: 'other', schedule: '0 * * * *', agent: 'codex', task: 'ping', enabled: true },
    { cliPath: CLI_PATH, workspaceId: otherWs }
  );
  const legacyLine = formatCrontabLine(routine, { cliPath: CLI_PATH, workspaceId: '' });
  fs.writeFileSync(cronFile, legacyLine + '\n' + otherLine + '\n');
  const prevPath = process.env.PATH;
  process.env.PATH = fakeBin + path.delimiter + prevPath;
  t.after(() => {
    process.env.PATH = prevPath;
  });
  const stBefore = checkLocalRunnerStatus([routine], { workspaceId: oldC });
  assert.equal(stBefore.state, 'local', 'M1/F1: legacy v0.8.2 crontab must be detected before reinstall');
  assert.deepEqual(stBefore.legacyIds, ['digest-e33b']);
  const inst = installLocalCrontab([routine], { cliPath: CLI_PATH, workspaceId: oldC });
  assert.equal(inst.migrated_legacy, 1);
  const linesAfter = fs.readFileSync(cronFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.equal(linesAfter.length, 2, 'M1/F1: reinstall must replace legacy line (1 for oldC + 1 for otherWs, 0 duplicates)');
  assert.equal(linesAfter.filter(l => l.includes('digest-e33b')).length, 1);
  assert.equal(linesAfter.filter(l => l.includes('other-1234')).length, 1);
  const uninst = installLocalCrontab([], { cliPath: CLI_PATH, workspaceId: oldC });
  assert.equal(uninst.installed, 0);
  const linesUninst = fs.readFileSync(cronFile, 'utf8').trim().split('\n').filter(Boolean);
  assert.deepEqual(
    linesUninst,
    [otherLine],
    'M1/F1: uninstall must remove all workspace entries without touching other workspaces'
  );

  const bundle = generateEpochBundle();
  bundle.raw.fill(0);
  assert.equal(
    bundle.encKey.every(b => b === 0) && bundle.slotKey.every(b => b === 0),
    true,
    'M4: generateEpochBundle encKey/slotKey must be subarray views zeroed by raw.fill(0)'
  );

  const isoHome = tmpDir(t, 'octra-m2-g6-iso-');
  const prevHome2 = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = isoHome;
  t.after(() => {
    if (prevHome2 === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome2;
  });
  const localC = (
    await LocalWorkspaceClient.create({
      workspaceName: 'SecretLocal',
      handle: 'secret',
      password: pwA,
      stateDir: isoHome,
      network: 'devnet'
    })
  ).client;
  saveWorkspaceConfig({
    workspace_mode: 'local',
    workspace_id: localC.workspaceId,
    workspace_name: 'SecretLocal',
    network: 'devnet',
    handle: 'secret',
    owner: localC.signer.address
  });
  await assert.rejects(
    executeIntent(localC, `view circle ${oldC} get_meta`),
    /requires an (?:encrypted )?onchain Circle/i,
    'H3: executeIntent circle_view must fail closed on LocalWorkspaceClient'
  );
  await localC.updateOwnProfile({ bio: 'x'.repeat(1100) });
  await assert.rejects(
    localC.updateOwnProfile({ extra: 'y'.repeat(1100) }),
    /too large/i,
    'M3: updateOwnProfile must enforce cap on merged profile'
  );
  const { resolveWorkspace } = await import('../cli/parse.js');
  const unreg = resolveWorkspace({ circle: oldC });
  assert.equal(unreg.network, 'mainnet', 'M7: unregistered --circle must not inherit active local devnet network');
  assert.equal(unreg.handle, '', 'M7: unregistered --circle must not inherit active local handle');
  const brief = await briefingContext(
    {
      circleId: oldC,
      network: 'mainnet',
      rpcUrl: 'https://octra.network/rpc',
      handle: 'bob',
      signer: { address: rollOwner.address },
      listContexts: async () => ({ contexts: [] }),
      getContext: async () => null,
      listHandoffs: async () => ({ handoffs: [] })
    },
    'claude',
    null,
    [],
    { cli: true, session: { workspace_mode: 'local', workspace_id: localC.workspaceId, circle_id: null } }
  );
  assert.equal(brief.workspaceMode, 'circle', 'H7: briefingContext must preserve Circle mode over foreign local session');
  assert.equal(brief.circleId, oldC);

  const isoSock = path.join(isoHome, 'session.sock');
  const isoSrv = await startSessionServer(localC, { sockPath: isoSock, ttlSec: 120 });
  t.after(() => isoSrv.close());
  const otherWsId = 'local:' + 'c'.repeat(32);
  const zero64 = '0'.repeat(64);
  const compRes = await runCliAsync(
    [
      'compute',
      oldC,
      'infer',
      '--propose',
      '--json',
      '--graph-root',
      zero64,
      '--model-root',
      zero64,
      '--program-root',
      zero64,
      '--executor-root',
      zero64,
      '--unit-price',
      '1',
      '--fee-cap',
      '10',
      '--fuel-limit',
      '10',
      '--guest-bytes',
      '65536',
      '--memory-bytes',
      '65536',
      '--validator-set-hash',
      zero64
    ],
    { OCTRA_HOME: isoHome, OCTRA_SOCK: isoSock, OCTRA_AGENT: 'kimi', OCTRA_WORKSPACE: otherWsId }
  );
  assert.notEqual(compRes.status, 0, 'H2: compute --propose with different OCTRA_WORKSPACE must fail closed');
  assert.match(compRes.stderr, /different workspace or endpoint/i);
});

test('M2: Gate-7 regressions (daemon PVAC cancel, OCTRA_PVAC_URL vs pvacEngine, cross-net privacy, ephemeral keys, M3/M4/M5/M8)', async t => {
  const home = tmpDir(t, 'octra-m2-g7-');
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  });

  const pw = 'gate7-regression-pass-123';
  const created = await LocalWorkspaceClient.create({
    workspaceName: 'Gate7',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    stateDir: home
  });
  const localC = created.client;
  await localC.putContext({ slot: 'notes/a', title: 'A', body: 'before' });

  const eph = await createEphemeralSession(localC, 60);
  await eph.close();
  const afterEph = await localC.putContext({ slot: 'notes/b', title: 'B', body: 'still unlocked' });
  assert.equal(afterEph.rev, 1, 'Codex M1: closing ephemeral session must NOT wipe parent client keys');

  await localC.setNetwork('mainnet');
  await assert.rejects(
    executePrivacyAction({
      rpc: localC.rpc,
      signer: localC.signer,
      prepared: { op: 'encrypt', chain: 'octra-devnet', from: localC.signer.address, amount: '1' }
    }),
    /does not match octra/i,
    'Codex H1: devnet-prepared privacy action must fail closed after switching to mainnet'
  );

  const prevUrl = process.env.OCTRA_PVAC_URL;
  process.env.OCTRA_PVAC_URL = 'http://127.0.0.1:9';
  t.after(() => {
    if (prevUrl === undefined) delete process.env.OCTRA_PVAC_URL;
    else process.env.OCTRA_PVAC_URL = prevUrl;
  });
  const stubRpc = {
    call: async method =>
      method === 'octra_encryptedBalance' ? { result: { cipher: 'c_stub', has_pvac_pubkey: false } } : { result: {} }
  };
  const stubEngine = {
    name: 'native-stub',
    decryptBalance: async () => ({ ok: true, raw: 1234567n, base_layers: 2, has_key_proof: true })
  };
  const encRes = await fetchOctraEncryptedBalance({
    rpc: stubRpc,
    address: localC.signer.address,
    privateKeyB64: localC.signer.privB64,
    pvacEngine: stubEngine
  });
  assert.equal(encRes.status, 'decrypted', 'Gemini H2: explicit pvacEngine must beat ambient OCTRA_PVAC_URL');
  assert.equal(encRes.encrypted_balance_raw, 1234567n);

  let daemonSawAbort = false;
  let broadcastRan = false;
  const mockPrivClient = {
    workspaceMode: 'local',
    workspaceId: localC.workspaceId,
    circleId: null,
    network: 'mainnet',
    rpcUrl: localC.rpcUrl,
    handle: 'alex',
    keyEpoch: 1,
    signer: localC.signer,
    preparePrivacyAction: async () => ({
      wallet: 'octra',
      chain: 'octra',
      address: localC.signer.address,
      prepared: { op: 'encrypt', chain: 'octra', from: localC.signer.address, amount: '1' }
    }),
    executePrivacyAction: async (_prep, { signal }) => {
      await new Promise((resolve, reject) => {
        signal.addEventListener(
          'abort',
          () => {
            daemonSawAbort = true;
            reject(Object.assign(new Error('cancelled'), { code: 'ERR_CANCELLED' }));
          },
          { once: true }
        );
        setTimeout(() => {
          broadcastRan = true;
          resolve({ ok: true, tx_hash: 'bad' });
        }, 5000).unref();
      });
    }
  };
  const cancelSock = path.join(home, 'cancel.sock');
  const cancelSrv = await startSessionServer(mockPrivClient, { sockPath: cancelSock, ttlSec: 120, wipeOnClose: false });
  t.after(() => cancelSrv.close());
  const ping = await sessionCall('ping', {}, cancelSock);
  const prop = await sessionCall(
    'wallet_propose_privacy',
    { session_id: ping.session_id, op: 'encrypt', amount: '1', callerScope: 'cloud' },
    cancelSock
  );
  const ac = new AbortController();
  const approveP = sessionCall(
    'wallet_approve',
    { session_id: ping.session_id, owner_token: cancelSrv.ownerToken, id: prop.proposal_id },
    cancelSock,
    10000,
    null,
    ac.signal
  );
  setTimeout(() => ac.abort(), 60);
  await assert.rejects(approveP, err => err?.code === 'ERR_CANCELLED');
  await new Promise(r => setTimeout(r, 120));
  assert.equal(daemonSawAbort, true, 'Gemini H1: client disconnect must abort in-flight daemon proving signal');
  assert.equal(broadcastRan, false, 'Gemini H1: aborted daemon proposal must not broadcast');
  const afterList = await sessionCall('wallet_proposals', { session_id: ping.session_id }, cancelSock);
  assert.equal(afterList.proposals[0].status, 'pending', 'Gemini H1: cancelled proposal resets to pending');

  const paths = localStorePaths(localC.workspaceId, home);
  const rawPrimary = JSON.parse(fs.readFileSync(paths.storePath, 'utf8'));
  rawPrimary.write_seq = Number.MAX_SAFE_INTEGER;
  rawPrimary.ciphertext = rawPrimary.ciphertext.slice(0, -4) + 'AAAA';
  fs.writeFileSync(paths.storePath, JSON.stringify(rawPrimary));
  const preview = await LocalWorkspaceClient.restoreBackup({
    workspaceId: localC.workspaceId,
    password: pw,
    stateDir: home,
    confirmRestore: false
  });
  assert.equal(preview.primary_write_seq, 'unavailable', 'Gemini M3: tampered primary outer write_seq must not be trusted');
  const restored = await LocalWorkspaceClient.restoreBackup({
    workspaceId: localC.workspaceId,
    password: pw,
    stateDir: home,
    confirmRestore: true
  });
  assert.equal(restored.ok, true, 'Gemini M3: restore-backup must succeed even if primary outer write_seq was MAX_SAFE_INTEGER');

  const devHome = tmpDir(t, 'octra-m2-g7-dev-');
  const devCircle = generateWallet().address;
  fs.writeFileSync(path.join(devHome, 'config.json'), JSON.stringify({ circle_id: devCircle, network: 'devnet' }));
  process.env.OCTRA_HOME = devHome;
  const { resolveWorkspace } = await import('../cli/parse.js');
  const resolvedDev = resolveWorkspace({});
  assert.equal(resolvedDev.network, 'devnet', 'Gemini M4: Circle config with network=devnet and no rpc_url stays devnet');
  assert.match(resolvedDev.rpcUrl, /devnet\.octrascan\.io/);
  process.env.OCTRA_HOME = home;

  const lockFile = path.join(home, 'oversize.lock');
  let releaseOuter;
  const outer = withFileLock(lockFile, () => new Promise(r => (releaseOuter = r)), { timeoutMs: 2000 });
  await new Promise(r => setTimeout(r, 30));
  fs.writeFileSync(lockFile, 'x'.repeat(20000));
  await assert.rejects(
    withFileLock(lockFile, async () => {}, { timeoutMs: 30 }),
    /exceeds 16384-byte/i,
    'Gemini M5: oversized lockfile timeout must reject promise cleanly instead of uncaught throw'
  );
  releaseOuter();
  await assert.rejects(outer, /exceeds 16384-byte/i);

  const base = new ClientBase({ rpcUrl: 'https://octra.network/rpc', network: 'mainnet', circleId: devCircle });
  const kBuf = Buffer.alloc(32, 7);
  const sBuf = Buffer.alloc(32, 9);
  base.keysByEpoch.set(1, kBuf);
  base.slotKey = sBuf;
  base.wipeKeys();
  assert.equal(
    kBuf.every(b => b === 0),
    true,
    'Gemini M8: ClientBase.wipeKeys must zero keysByEpoch'
  );
  assert.equal(
    sBuf.every(b => b === 0),
    true,
    'Gemini M8: ClientBase.wipeKeys must zero slotKey'
  );
});

test('M2: Gate-8 regressions (C1 root_circle_id leak, H1 local /records 1-based, H2 saveJoin rollover, M1/M2/M8/M9, Codex H1/H2/H3)', async t => {
  const home = tmpDir(t, 'octra-m2-g8-');
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  });

  const cA = generateWallet().address;
  const cB = generateWallet().address;
  const ownerA = generateWallet().address;
  const entryA = {
    workspace_mode: 'circle',
    workspace_id: cA,
    circle_id: cA,
    root_circle_id: cA,
    workspace_name: 'GradCircleA',
    handle: 'alex',
    owner: ownerA,
    signer_address: ownerA,
    network: 'devnet',
    rpc_url: 'https://devnet.octrascan.io/rpc',
    vault_v2: 'V2:circleAvault'
  };
  upsertWorkspace(entryA, { stateDir: home });
  commitGraduatedConfigAt(home, entryA, 'GradCircleA');
  saveWorkspaceConfig({
    workspace_mode: 'circle',
    workspace_id: cB,
    circle_id: cB,
    workspace_name: 'CircleB',
    handle: 'bob',
    owner: generateWallet().address,
    network: 'mainnet',
    rpc_url: 'https://octra.network/rpc',
    vault_v2: 'V2:circleBvault'
  });
  const afterAB = listWorkspaces({ stateDir: home });
  assert.equal(afterAB.length, 2, 'C1: saving Circle B after graduation must not overwrite Circle A');
  assert.equal(afterAB.find(w => w.circle_id === cA)?.vault_v2, 'V2:circleAvault', 'C1: Circle A vault_v2 preserved');
  assert.equal(afterAB.find(w => w.circle_id === cB)?.root_circle_id, cB, 'C1: Circle B has its own root_circle_id');

  const cRoot = generateWallet().address;
  const cChild = generateWallet().address;
  const wOwner = generateWallet().address;
  upsertWorkspace(
    {
      workspace_mode: 'circle',
      workspace_id: cRoot,
      circle_id: cRoot,
      root_circle_id: cRoot,
      workspace_name: 'Rolled',
      handle: 'alex',
      owner: wOwner,
      network: 'devnet'
    },
    { stateDir: home }
  );
  saveJoin(
    { id: 'devnet', rpc_url: 'https://devnet.octrascan.io/rpc' },
    {
      client: { circleId: cChild, shardChain: [cRoot, cChild], handle: 'alex', keyEpoch: 2, signer: { address: wOwner } },
      status: { info: { name: 'Rolled' }, meta: { owner: wOwner } },
      owner: wOwner
    }
  );
  const rolledEntries = listWorkspaces({ stateDir: home }).filter(w => w.workspace_name === 'Rolled');
  assert.equal(rolledEntries.length, 1, 'H2: saveJoin on rolled-over Circle must not duplicate registry entry');
  assert.equal(rolledEntries[0].root_circle_id, cRoot);
  assert.equal(rolledEntries[0].circle_id, cChild);
  for (let i = listWorkspaces({ stateDir: home }).length; i < MAX_WORKSPACES; i++) {
    upsertWorkspace(
      { workspace_mode: 'circle', circle_id: generateWallet().address, workspace_name: `Cap${i}`, handle: 'a', owner: wOwner },
      { stateDir: home }
    );
  }
  assert.equal(
    assertRegistryCapacity({ stateDir: home, reservedForId: cRoot }),
    true,
    'H2: assertRegistryCapacity must recognize root_circle_id at 64/64'
  );

  const mHome = tmpDir(t, 'octra-m2-g8-misc-');
  process.env.OCTRA_HOME = mHome;
  fs.writeFileSync(
    path.join(mHome, 'config.json'),
    JSON.stringify({ circle_id: cA, network: 'devnet', active_agents: { [cA]: 'codex' } })
  );
  const { resolveWorkspace } = await import('../cli/parse.js');
  assert.equal(
    resolveWorkspace({ rpc: 'https://octra.network/rpc' }).network,
    'mainnet',
    'M1: explicit mainnet --rpc must override stored devnet network'
  );
  assert.equal(
    resolveWorkspace({ rpc: 'http://127.0.0.1:8545' }).network,
    'custom',
    'M1: explicit custom --rpc must resolve to custom'
  );
  upsertWorkspace(
    { workspace_mode: 'circle', circle_id: cA, workspace_name: 'AgentCheck', handle: 'alex', owner: wOwner, network: 'devnet' },
    { stateDir: mHome }
  );
  saveActiveAgent(cA, '');
  assert.equal(loadActiveAgent(cA), '', 'M9: clearing active_agent must not resurrect legacy config.json.active_agents');

  const badUtf8 = path.join(mHome, 'bad-utf8.octra.json');
  fs.writeFileSync(badUtf8, Buffer.concat([Buffer.from('{"workspace_name":"x'), Buffer.from([0xff, 0xfe]), Buffer.from('"}')]));
  assert.throws(() => readRecoveryFile(badUtf8), CryptoError, 'M8: readRecoveryFile must reject malformed UTF-8 fatally');

  const pw = 'gate8-local-password-123';
  const locA = await LocalWorkspaceClient.create({ workspaceName: 'AlphaWs', handle: 'alice', password: pw, stateDir: mHome });
  const locB = await LocalWorkspaceClient.create({ workspaceName: 'BetaWs', handle: 'bob', password: pw, stateDir: mHome });
  saveWorkspaceConfig({
    workspace_mode: 'local',
    workspace_id: locA.workspace_id,
    workspace_name: 'AlphaWs',
    handle: 'alice',
    owner: locA.owner,
    network: 'mainnet'
  });
  saveWorkspaceConfig({
    workspace_mode: 'local',
    workspace_id: locB.workspace_id,
    workspace_name: 'BetaWs',
    handle: 'bob',
    owner: locB.owner,
    network: 'mainnet'
  });
  const pb = runCli(['playbook', 'show', '--workspace', locA.workspace_id, '--json'], { OCTRA_HOME: mHome });
  assert.equal(pb.status, 0, pb.stderr);
  const pbBody = JSON.parse(pb.stdout).body;
  assert.ok(pbBody.includes('AlphaWs') && pbBody.includes(locA.owner), 'M2: playbook must use targeted local workspace A');
  assert.equal(pbBody.includes('BetaWs') || pbBody.includes(locB.owner), false, 'M2: playbook must not leak active workspace B');

  await locA.client.createHandoff({ toAgent: 'codex', title: 'LocalRecordTest', summary: 's1' });
  const recs = await searchRecords(locA.client);
  const hfRec = recs.results.find(r => r.kind === 'handoff');
  assert.equal(hfRec.source, '1:1', 'H1: local workspaceHistory must use 1-based index');
  const md = await readHandoffMarkdown(locA.client, hfRec.source);
  assert.match(String(md?.markdown ?? md), /LocalRecordTest/, 'H1: readHandoffMarkdown must open local 1:1 source cleanly');

  const snap1 = await locA.client.exportLocalRecovery();
  await locA.client.putContext({ slot: 'n/1', title: 'T1', body: 'seq 2' });
  const bakPrev = await LocalWorkspaceClient.restoreBackup({
    workspaceId: locA.workspace_id,
    password: pw,
    stateDir: mHome,
    confirmRestore: false
  });
  await locA.client.putContext({ slot: 'n/2', title: 'T2', body: 'seq 3 concurrent wallet' });
  await assert.rejects(
    LocalWorkspaceClient.restoreLocalRecovery({
      record: snap1,
      password: pw,
      stateDir: mHome,
      confirmOverwrite: true,
      expectedExistingSeq: bakPrev.primary_write_seq
    }),
    /does not match current write_seq/i,
    'Codex H1: stale overwrite confirmation must fail closed after concurrent write'
  );
  await assert.rejects(
    LocalWorkspaceClient.restoreBackup({
      workspaceId: locA.workspace_id,
      password: pw,
      stateDir: mHome,
      confirmRestore: true,
      expectedPrimarySeq: bakPrev.primary_write_seq,
      expectedBackupSeq: bakPrev.backup_write_seq
    }),
    /changed during confirmation/i,
    'Codex H2: stale restore-backup confirmation must fail closed after concurrent write'
  );

  const swSock = path.join(mHome, 'switch.sock');
  const srvB = await startSessionServer(locB.client, { sockPath: swSock, ttlSec: 120, wipeOnClose: false });
  t.after(() => srvB.close());
  const customDir = path.join(mHome, 'custom-agent');
  fs.mkdirSync(customDir, { recursive: true });
  const customBin = path.join(customDir, 'stub.sh');
  fs.writeFileSync(customBin, '#!/bin/sh\necho hi\n', { mode: 0o755 });
  const { saveCustomAgent } = await import('../lib/custom-agents.js');
  saveCustomAgent({ id: 'stub', name: 'Stub', command: customBin, args: ['{prompt}'], type: 'cli', access: 'circle-only' });
  await assert.rejects(
    launchAgent('stub', {
      client: null,
      sessionSock: swSock,
      expectedSession: {
        session_id: 'old-session-a',
        workspace_mode: 'local',
        workspace_id: locA.workspace_id,
        circle_id: null,
        address: locA.owner,
        rpc_url: locA.client.rpcUrl
      },
      prompt: 'task A',
      printMode: true,
      allowUnrestricted: true
    }),
    SessionError,
    'Codex H3: launchAgent must fail closed if daemon workspace changed during provider check'
  );

  const badEnv = runCli(['playbook', 'show', '--workspace', locA.workspace_id, '--json'], {
    OCTRA_HOME: mHome,
    OCTRA_NETWORK: 'devnt'
  });
  assert.notEqual(badEnv.status, 0, 'Claude L5: invalid OCTRA_NETWORK must fail closed');
  assert.match(badEnv.stderr + badEnv.stdout, /invalid OCTRA_NETWORK/i);

  const legacyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-legacy-claude-'));
  t.after(() => fs.rmSync(legacyHome, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(legacyHome, 'config.json'),
    JSON.stringify({
      circle_id: cA,
      cloud_name: 'Legacy\tTeam\nName',
      handle: 'owner',
      owner: locA.owner,
      rpc_url: 'https://devnet.octrascan.io/rpc'
    }),
    { mode: 0o600 }
  );
  const legLs = runCli(['workspace', 'ls', '--json'], { OCTRA_HOME: legacyHome });
  assert.equal(legLs.status, 0, legLs.stderr);
  const legRows = JSON.parse(legLs.stdout).workspaces;
  assert.equal(legRows.length, 1);
  assert.equal(legRows[0].network, 'devnet', 'Claude L7: legacy devnet rpc_url without network must infer devnet');
  assert.equal(legRows[0].workspace_name, 'Legacy Team Name', 'Claude L2: control chars in legacy name sanitize cleanly');
});

test('M2: Gate-9 regressions (H2 unlocked-daemon octra run & cron run, matchesSession, dead-PID temp cleanup)', async t => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m2-g9-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const prevHome = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = home;
  t.after(() => {
    if (prevHome === undefined) delete process.env.OCTRA_HOME;
    else process.env.OCTRA_HOME = prevHome;
  });

  const pw = 'gate9-daemon-launch-pw-123';
  const loc = await LocalWorkspaceClient.create({ workspaceName: 'RunWs', handle: 'alex', password: pw, stateDir: home });
  t.after(() => loc.client.wipeKeys());
  saveWorkspaceConfig({
    workspace_mode: 'local',
    workspace_id: loc.workspace_id,
    workspace_name: 'RunWs',
    handle: 'alex',
    owner: loc.owner,
    network: 'mainnet',
    rpc_url: loc.client.rpcUrl
  });

  const sock = path.join(home, 'g9.sock');
  const srv = await startSessionServer(loc.client, { sockPath: sock, ttlSec: 120, wipeOnClose: false });
  t.after(() => srv.close());
  const ping = await pingSession(sock);
  assert.equal(matchesSession(ping, ping), true, 'matchesSession must accept identical local session ping');
  assert.equal(matchesSession(ping, { ...ping, session_id: 'other-sid' }), false);
  assert.equal(matchesSession(ping, { ...ping, rpc_url: 'https://devnet.octrascan.io/rpc' }), false);
  const circlePing = {
    session_id: 'c-sid',
    workspace_mode: 'circle',
    workspace_id: generateWallet().address,
    circle_id: '',
    address: loc.owner,
    rpc_url: 'https://octra.network/rpc'
  };
  circlePing.circle_id = circlePing.workspace_id;
  assert.equal(matchesSession(circlePing, { ...circlePing }), true, 'matchesSession must accept identical Circle session ping');

  const binDir = path.join(home, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const stubPath = path.join(binDir, 'stub.sh');
  fs.writeFileSync(stubPath, '#!/bin/sh\necho "STUB_RUN_OK ws=$OCTRA_WORKSPACE"\n', { mode: 0o755 });
  const { saveCustomAgent } = await import('../lib/custom-agents.js');
  saveCustomAgent({ id: 'stub', name: 'Stub', command: stubPath, args: ['{prompt}'], type: 'cli', access: 'circle-only' });

  const runAsync = (args, env = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [CLI_PATH, ...args], {
        env: { ...process.env, ...env },
        stdio: ['ignore', 'pipe', 'pipe']
      });
      let [stdout, stderr] = ['', ''];
      child.stdout.on('data', d => (stdout += d));
      child.stderr.on('data', d => (stderr += d));
      child.on('error', reject);
      child.on('close', status => resolve({ status, stdout, stderr }));
    });
  const runRes = await runAsync(['run', 'stub', '--print', '--allow-local-tools', 'hello'], {
    OCTRA_HOME: home,
    OCTRA_SOCK: sock
  });
  assert.equal(runRes.status, 0, `H2: unlocked-daemon octra run failed: ${runRes.stderr}`);
  assert.match(runRes.stdout, new RegExp(`STUB_RUN_OK ws=${loc.workspace_id}`));

  const addRes = await runAsync(
    ['cron', 'add', '--name', 'g9job', '--agent', 'stub', '--schedule', '*/5 * * * *', '--prompt', 'hello cron', '--json'],
    { OCTRA_HOME: home, OCTRA_SOCK: sock, OCTRA_OWNER_TOKEN: srv.ownerToken }
  );
  assert.equal(addRes.status, 0, addRes.stderr);
  const jobId = JSON.parse(addRes.stdout).routine.id;
  const cronRes = await runAsync(['cron', 'run', jobId, '--allow-local-tools', '--json'], { OCTRA_HOME: home, OCTRA_SOCK: sock });
  assert.equal(cronRes.status, 0, `H2: unlocked-daemon octra cron run failed: ${cronRes.stderr}`);
  assert.equal(JSON.parse(cronRes.stdout).ok, true);

  const brief = await briefingContext(
    { workspaceMode: 'local', workspaceId: loc.workspace_id, circleId: null, network: '', rpcUrl: 'https://rpc.custom.test' },
    'stub',
    null,
    [],
    {
      session: { workspace_mode: 'local', workspace_id: loc.workspace_id, network: 'devnet', rpc_url: 'https://rpc.custom.test' }
    }
  );
  assert.equal(brief.networkId, 'devnet', 'Gemini L1: briefingContext must fall back to session.network');

  const paths = localStorePaths(loc.workspace_id, home);
  const deadPid = 999999;
  fs.writeFileSync(
    paths.lockPath,
    JSON.stringify({ pid: deadPid, host: os.hostname(), nonce: 'n1', started_at: new Date().toISOString() }),
    { mode: 0o600 }
  );
  const orphanTmp = `${paths.storePath}.${deadPid}.deadbeef.tmp`;
  fs.writeFileSync(orphanTmp, 'partial', { mode: 0o600 });
  const rec = await recoverStaleLock(paths.lockPath);
  assert.equal(rec.removed, true);
  assert.equal(rec.cleaned_temps, 1, 'Codex L2: recoverStaleLock must clean dead-PID store.enc.json temp files');
  assert.equal(fs.existsSync(orphanTmp), false);

  const { resolveWorkspace, requestedNetwork } = await import('../cli/parse.js');
  const customRpc = 'http://127.0.0.1:43017/rpc';
  const customTarget = resolveWorkspace({ workspace: loc.workspace_id, rpc: customRpc });
  assert.equal(customTarget.network, 'custom', 'G10 H1: explicit custom --rpc without --mainnet/--devnet must resolve custom');
  assert.equal(customTarget.net.rpc_url, customRpc);
  assert.throws(() => requestedNetwork({ mainnet: true, devnet: true }), ValidationError, 'G10 M9: conflicting network flags');

  const storedCustom = await LocalWorkspaceClient.create({
    workspaceName: 'StoredCustom',
    handle: 'alex',
    password: pw,
    network: 'devnet',
    rpcUrl: customRpc,
    stateDir: home
  });
  t.after(() => storedCustom.client.wipeKeys());
  saveWorkspaceConfig({
    workspace_mode: 'local',
    workspace_id: storedCustom.workspace_id,
    workspace_name: 'StoredCustom',
    handle: 'alex',
    owner: storedCustom.owner,
    network: 'devnet',
    rpc_url: customRpc
  });
  const storedTarget = resolveWorkspace({ workspace: storedCustom.workspace_id });
  assert.equal(storedTarget.network, 'devnet');
  assert.equal(storedTarget.net.rpc_url, customRpc, 'G10 H1: stored custom RPC must populate net.rpc_url');

  const cfgGet = await runAsync(['config', 'get', 'default_network', '--json'], { OCTRA_HOME: home });
  assert.equal(cfgGet.status, 0, cfgGet.stderr);
  assert.equal(JSON.parse(cfgGet.stdout).effective, 'devnet', 'G10 M9: config get reflects active workspace network');

  const devLoc = await LocalWorkspaceClient.unlock({
    workspaceId: loc.workspace_id,
    password: pw,
    stateDir: home,
    network: 'devnet'
  });
  t.after(() => devLoc.wipeKeys());
  const devSock = path.join(home, 'dev-owner.sock');
  const devSrv = await startSessionServer(devLoc, { sockPath: devSock, ttlSec: 120, wipeOnClose: false });
  t.after(() => devSrv.close());
  saveWorkspaceConfig({
    workspace_mode: 'local',
    workspace_id: loc.workspace_id,
    workspace_name: 'RunWs',
    handle: 'alex',
    owner: loc.owner,
    network: 'mainnet',
    rpc_url: 'https://octra.network/rpc'
  });
  const { connectWorkspace } = await import('../cli/connection.js');
  const prevSockEnv = process.env.OCTRA_SOCK;
  process.env.OCTRA_SOCK = devSock;
  t.after(() => {
    if (prevSockEnv === undefined) delete process.env.OCTRA_SOCK;
    else process.env.OCTRA_SOCK = prevSockEnv;
  });
  const conn = await connectWorkspace({ cmd: 'secret', opts: {}, pos: ['secret', 'ls'] });
  assert.ok(conn.activeSock, 'G10 H3: active devnet daemon must be detected');
  process.env.OCTRA_PASSWORD = pw;
  t.after(() => delete process.env.OCTRA_PASSWORD);
  const directC = await conn.unlockDirect();
  t.after(() => directC.wipeKeys());
  assert.equal(directC.network, 'devnet', 'G10 H3: unlockDirect must inherit running devnet daemon network');
  assert.ok(ownerSessionToken(directC, conn.activeSock), 'G10 H3: ownerSessionToken must succeed against devnet daemon');

  const rotHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m2-rot-'));
  t.after(() => fs.rmSync(rotHome, { recursive: true, force: true }));
  const rotSock = path.join(rotHome, 'rot.sock');
  const rotInit = await runAsync(
    ['init', '--local', '--name', 'RotWs', '--handle', 'alex', '--password', pw, '--no-shell', '--no-unlock', '--json'],
    { OCTRA_HOME: rotHome, OCTRA_SOCK: rotSock }
  );
  assert.equal(rotInit.status, 0, rotInit.stderr);
  const rotUnlock = await runAsync(['unlock', '--password', pw, '--devnet', '--json'], {
    OCTRA_HOME: rotHome,
    OCTRA_SOCK: rotSock
  });
  assert.equal(rotUnlock.status, 0, rotUnlock.stderr);
  const rotPw = 'gate10-rotated-password-456';
  const rotRes = await runAsync(['rotate-key', '--password', pw, '--new-password', rotPw, '--yes', '--json'], {
    OCTRA_HOME: rotHome,
    OCTRA_SOCK: rotSock
  });
  assert.equal(rotRes.status, 0, `G10 M3: local rotate-key --new-password failed: ${rotRes.stderr}`);
  assert.equal(JSON.parse(rotRes.stdout).session_locked, true, 'G10 M3: local rotate-key --new-password must lock daemon');
  assert.equal(await pingSession(rotSock), null, 'G10 M3: daemon must be stopped after local rotate-key --new-password');

  const cronBinDir = path.join(home, 'mock-cron-bin');
  const cronStore = path.join(home, 'crontab.txt');
  fs.mkdirSync(cronBinDir, { recursive: true });
  fs.writeFileSync(cronStore, '* * * * * node /x cron run wsA-job-1 # octra-routine:wsA-job-1\n');
  const fakeCron = path.join(cronBinDir, 'crontab');
  fs.writeFileSync(fakeCron, `#!/bin/sh\nif [ "$1" = "-l" ]; then cat "${cronStore}"; else cat > "${cronStore}"; fi\n`, {
    mode: 0o755
  });
  const prevPath = process.env.PATH;
  process.env.PATH = `${cronBinDir}:${prevPath}`;
  t.after(() => (process.env.PATH = prevPath));
  const emptyStat = checkLocalRunnerStatus([], { workspaceId: storedCustom.workspace_id });
  assert.equal(emptyStat.state, 'none', 'G10 H2: empty Workspace B must not claim Workspace A legacy crontab');
  installLocalCrontab([{ id: 'wsB-job-1', name: 'B', schedule: '*/5 * * * *', agent: 'stub', task: 'hi', enabled: true }], {
    cliPath: CLI_PATH,
    workspaceId: storedCustom.workspace_id
  });
  const afterCron = fs.readFileSync(cronStore, 'utf8');
  assert.match(afterCron, /octra-routine:wsA-job-1/, 'G10 H2: installing Workspace B must preserve Workspace A legacy line');
  assert.match(afterCron, /wsB-job-1/);

  const symHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-sym-cfg-'));
  t.after(() => fs.rmSync(symHome, { recursive: true, force: true }));
  const realCfg = path.join(symHome, 'real.json');
  fs.writeFileSync(realCfg, '{}', { mode: 0o600 });
  fs.symlinkSync(realCfg, path.join(symHome, 'config.json'));
  const prevH2 = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = symHome;
  t.after(() => (process.env.OCTRA_HOME = prevH2));
  assert.throws(() => loadLocalConfig(), /symlink|refusing/i, 'G10 M7: loadLocalConfig must reject symlinked config.json');

  await assert.rejects(
    storedCustom.client.putContext({ slot: 'bad/surr', title: 'Bad', body: 'ok' + '\ud83d' + 'end' }),
    /surrogate/i,
    'G10 Claude M: unpaired UTF-16 surrogate must be rejected in preflightContextWrite'
  );

  const customExportHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m2-cust-rec-'));
  const customJoinHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m2-cust-join-'));
  t.after(() => {
    fs.rmSync(customExportHome, { recursive: true, force: true });
    fs.rmSync(customJoinHome, { recursive: true, force: true });
  });
  const initCust = await runAsync(
    ['init', '--local', '--name', 'CustRec', '--handle', 'alex', '--password', pw, '--no-shell', '--no-unlock', '--json'],
    { OCTRA_HOME: customExportHome, OCTRA_SOCK: '' }
  );
  assert.equal(initCust.status, 0, initCust.stderr);
  const custRecFile = path.join(customExportHome, 'cust-export.octra.json');
  const expCust = await runAsync(
    ['recovery', 'export', '--rpc', 'http://127.0.0.1:41417/rpc', '--password', pw, '--out', custRecFile, '--json'],
    { OCTRA_HOME: customExportHome, OCTRA_SOCK: '' }
  );
  assert.equal(expCust.status, 0, `G11 H2: custom-RPC recovery export failed: ${expCust.stderr}`);
  assert.equal(JSON.parse(expCust.stdout).network, 'mainnet', 'G11 H2: exported recovery must use resolvable canonical network');
  const verCust = await runAsync(['recovery', 'verify', custRecFile, '--password', pw, '--json'], {
    OCTRA_HOME: customExportHome,
    OCTRA_SOCK: ''
  });
  assert.equal(verCust.status, 0, `G11 H2: custom-RPC recovery verify failed: ${verCust.stderr}`);
  const joinCust = await runAsync(['join', '--recovery', custRecFile, '--password', pw, '--no-unlock', '--json'], {
    OCTRA_HOME: customJoinHome,
    OCTRA_SOCK: ''
  });
  assert.equal(joinCust.status, 0, `G11 H2: fresh-home join from custom-RPC recovery failed: ${joinCust.stderr}`);
  const badNetRec = JSON.parse(fs.readFileSync(custRecFile, 'utf8'));
  badNetRec.network = 'custom';
  const badNetFile = path.join(customExportHome, 'bad-net.octra.json');
  fs.writeFileSync(badNetFile, JSON.stringify(badNetRec), { mode: 0o600 });
  const badJoinHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m2-bad-join-'));
  t.after(() => fs.rmSync(badJoinHome, { recursive: true, force: true }));
  const badJoin = await runAsync(['join', '--recovery', badNetFile, '--password', pw, '--no-unlock', '--json'], {
    OCTRA_HOME: badJoinHome,
    OCTRA_SOCK: ''
  });
  assert.notEqual(badJoin.status, 0, 'G11 H2: recovery file with network="custom" must be rejected before committing bytes');

  const pendHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m2-pend-'));
  t.after(() => fs.rmSync(pendHome, { recursive: true, force: true }));
  const prevP = process.env.OCTRA_HOME;
  process.env.OCTRA_HOME = pendHome;
  t.after(() => (process.env.OCTRA_HOME = prevP));
  const pendCid = generateWallet().address;
  const pendOwner = generateWallet().address;
  fs.writeFileSync(
    path.join(pendHome, 'config.json'),
    JSON.stringify({
      circle_id: pendCid,
      cloud_name: 'PendingCircle',
      handle: 'owner',
      owner: pendOwner,
      network: 'devnet',
      rpc_url: 'https://devnet.octrascan.io/rpc',
      setup_complete: false,
      pending_setup_circle: pendCid,
      pending_setup_network: 'devnet'
    }),
    { mode: 0o600 }
  );
  const { findWorkspace: findWs, workspacePointerFromEntry: ptrFrom } = await import('../lib/workspace-registry.js');
  const { pendingSetup } = await import('../lib/ui-helpers.js');
  const pendEntry = findWs(pendCid, { stateDir: pendHome });
  assert.equal(pendEntry.setup_complete, false, 'G12 M1: registry migration must preserve pending setup_complete=false');
  saveWorkspaceConfig(ptrFrom(pendEntry));
  assert.equal(
    pendingSetup(loadLocalConfig(), pendCid, 'devnet'),
    true,
    'G12 M1: refreshing active pointer after skip must preserve pending starter-note recovery'
  );
  const { seedStarterContexts } = await import('../lib/wizard-finish.js');
  const mockSeedClient = {
    circleId: pendCid,
    rpcUrl: 'https://devnet.octrascan.io/rpc',
    signer: { address: pendOwner },
    getContext: async () => ({ slot: 'exists' }),
    putContext: async () => {}
  };
  await seedStarterContexts(mockSeedClient, { circleId: pendCid, networkId: 'devnet', handle: 'owner', owner: pendOwner });
  assert.equal(
    pendingSetup(loadLocalConfig(), pendCid, 'devnet'),
    false,
    'G12 M1: completing starter notes clears pending setup'
  );
  assert.equal(findWs(pendCid, { stateDir: pendHome }).setup_complete, undefined);

  const emptyCfgHome = fs.mkdtempSync(path.join(os.tmpdir(), 'octra-m2-empty-cfg-'));
  t.after(() => fs.rmSync(emptyCfgHome, { recursive: true, force: true }));
  const emptyList = await runAsync(['config', 'list', '--json'], { OCTRA_HOME: emptyCfgHome, OCTRA_SOCK: '' });
  assert.equal(emptyList.status, 0, `G12 Claude L1: config list on empty OCTRA_HOME failed: ${emptyList.stderr}`);
  assert.equal(JSON.parse(emptyList.stdout).effective.default_network, 'mainnet');
  const emptyGet = await runAsync(['config', 'get', 'default_network', '--json'], { OCTRA_HOME: emptyCfgHome, OCTRA_SOCK: '' });
  assert.equal(emptyGet.status, 0, `G12 Claude L1: config get on empty OCTRA_HOME failed: ${emptyGet.stderr}`);
  assert.equal(JSON.parse(emptyGet.stdout).effective, 'mainnet');
});
