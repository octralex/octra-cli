#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AuthError, errorMessage, ProtocolError } from '../lib/errors.js';
import { defaultStateDir, readPackageVersion } from '../lib/fs-safe.js';
import { clean } from '../lib/terminal-input.js';
const cliPath = fileURLToPath(import.meta.url);
const groupedCommands = new Set(
  'deploy unlock join rollover do intent chat encrypt decrypt stealth claim withdraw secret sec wallet circle compute passwd upgrade workspace backup upgrade-to-circle'.split(
    ' '
  )
);
const readVersion = readPackageVersion;
async function main() {
  const argv = process.argv.slice(2);
  const agent = Boolean(process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT);
  if (argv.length === 1) {
    if (['version', '-v', '--version'].includes(argv[0])) return console.log('octra ' + readVersion());
    if (argv[0] === 'mcp-server') return (await import('../lib/mcp.js')).startMcpServer();
    if (!agent && argv[0] === '_daemon') return (await import('../lib/session.js')).runSessionDaemonFromStdin();
  }
  const [cli, term] = await Promise.all([import('./parse.js'), import('../lib/terminal.js')]);
  const wsRoot = path.join(defaultStateDir(), 'workspaces');
  if (
    fs.existsSync(wsRoot) &&
    fs.readdirSync(wsRoot).some(d => !d.startsWith('.') && fs.existsSync(path.join(wsRoot, d, 'graduation.json')))
  ) {
    const { reconcilePendingGraduationCutover } = await import('../lib/local-graduate.js');
    await reconcilePendingGraduationCutover().catch(err =>
      process.stderr.write('graduation cutover warning: ' + errorMessage(err) + '\n')
    );
  }
  const args = cli.parseArgs(argv);
  const { opts, pos } = args;
  const headlessInit = pos[0] === 'init' && Boolean(opts['no-shell'] || opts.json || opts.raw);
  const tty =
    (!headlessInit && [undefined, 'shell', 'setup', 'init', 'demo'].includes(pos[0])) ||
    (opts.demo && !['security', 'version'].includes(pos[0])) ||
    (!opts.json && !opts.raw && (opts.h || opts.help || ['help', 'privacy', 'security'].includes(pos[0])));
  if (opts.repl || opts['no-tui'] || opts.version || opts.v || !term.canDraw()) return command(args, cli);
  if (!opts.json && !opts.raw)
    cli.beginPrompts(groupedCommands.has(pos[0]) || (pos[0] === 'cron' && pos[1] === 'install'), readVersion());
  if (!tty) return command(args, cli).finally(cli.finishPrompts);
  const release = term.holdScreen();
  try {
    await command(args, cli);
  } catch (err) {
    const reason = errorMessage(err);
    if (['cancelled', 'setup cancelled', '__back__'].includes(reason)) return;
    const paused = reason.startsWith('setup paused');
    const [portal, ui] = await Promise.all([import('../lib/portal.js'), import('../lib/ui-helpers.js')]);
    const body = [reason];
    if (err?.tx_hash && !reason.includes(err.tx_hash)) body.push('tx_hash: ' + err.tx_hash + ' (verify before retrying)');
    const panel = { version: readVersion(), title: paused ? 'setup paused' : 'unable to continue', body };
    await portal.portalSelect({ ...panel, choices: [ui.option('exit', 'exit')] }).catch(e => {
      if (e.message !== 'setup cancelled') throw e;
    });
    if (!paused) process.exitCode = 1;
  } finally {
    release();
  }
}
async function command(args, cli) {
  const { opts, pos } = args;
  const context = { ...args, ...cli.validateCommand(args) };
  const { cmd, forceRepl } = context;
  if (cmd === 'help' || opts.help || opts.h) {
    const { openHelp, showHelp } = await import('../lib/cli-output.js');
    return (cli.prompts ? openHelp : showHelp)(cmd === 'help' ? pos[1] : cmd, readVersion());
  }
  if (cmd === 'version' || opts.version || opts.v)
    return console.log(opts.json ? JSON.stringify({ version: readVersion() }) : 'octra ' + readVersion());
  if (cmd === 'demo' || (opts.demo && !['security', 'version'].includes(cmd))) {
    const { startInteractiveShell } = await import('../lib/tui.js');
    const demoRes = await startInteractiveShell({ demo: true, showChat: Boolean(opts.chat), forceRepl, version: readVersion() });
    if (demoRes?.mainScreen) return shell({ opts: cleanSwitchOpts(opts), forceRepl, showLauncher: true });
    return demoRes;
  }
  if (cmd === 'shell') return shell(context);
  if (['setup', 'init'].includes(cmd)) return runWizardAndShell(opts, { forceRepl });
  const { dispatch } = await import('./cmd-core.js');
  return dispatch(context);
}
const loadAll = (...paths) => Promise.all(paths.map(p => import(p)));
async function launchTui(opts, { client, version, network, cfg, ownerToken, forceRepl }) {
  const mods = ['../lib/tui.js', '../lib/session-state.js', '../lib/local-model.js', '../lib/compute.js', '../lib/ui-helpers.js'];
  const [tui, ss, lm, comp, ui, stMod] = await loadAll(...mods, '../lib/settings.js');
  const [c, settings] = [cfg || ss.loadLocalConfig(), stMod.getEffectiveSettings({ cli: { ttl: opts.ttl } })];
  const [computeModel, localModel] = [
    comp.parseComputeModelConfig(settings.compute_model),
    lm.parseLocalModelConfig(settings.local_model)
  ];
  const sameWs = client.workspaceMode === 'local' ? c.workspace_id === client.workspaceId : c.circle_id === client.circleId;
  const workspace = sameWs ? c.workspace_name || c.cloud_name || '' : '';
  const session = { client, version, network: network || client.network, ownerToken, forceRepl, workspace };
  const respawnSession = async c => {
    const conn = await import('./connection.js');
    const ttl = stMod.getEffectiveSettings({ cli: { ttl: opts.ttl } }).session_ttl_sec;
    return conn.spawnUnlockDaemon(c, ttl, ss.activeSocketPath(), ownerToken);
  };
  const extra = { cloudCliPath: cliPath, wasmPath: opts.wasm || ui.DEFAULT_WASM, privacyClass: ui.livePrivacy(client) };
  return tui.startInteractiveShell({ ...session, ...extra, computeModel, localModel, settings, respawnSession });
}
const DROP_ON_SWITCH =
  'devnet mainnet network rpc password wallet handle circle local workspace vault owner no-password name recovery recovery-out privacy local-vault with-member-key demo'.split(
    ' '
  );
function cleanSwitchOpts(opts, extra = {}) {
  const next = { ...opts };
  for (const k of DROP_ON_SWITCH) delete next[k];
  return { ...next, ...extra };
}
async function runWizardAndShell(opts, { forceRepl, requireTty = true, presetMode = '', returnOnBack = false }) {
  const mods = ['./parse.js', '../lib/wizard.js', '../lib/session-state.js', './connection.js', '../lib/ui-helpers.js'];
  const [cli, wiz, ss, conn, ui, tui] = await loadAll(...mods, '../lib/tui.js');
  const version = readVersion();
  const isLocal = presetMode ? presetMode === 'local' : Boolean(opts.local);
  const ownerToken = !opts['no-shell'] && process.stdin.isTTY ? crypto.randomBytes(24).toString('hex') : '';
  const privacy = { privacyClass: opts.privacy || '', privacyExplicit: !!opts.privacy, ...cli.vaultOptions(opts) };
  const spawnDaemon = opts['no-unlock'] ? null : (c, ttl) => conn.spawnUnlockDaemon(c, ttl, ss.activeSocketPath(), ownerToken);
  const localOpts = {
    localMode: isLocal,
    presetMode,
    returnOnBack,
    presetName: opts.name || '',
    presetHandle: opts.handle || '',
    presetPassword: cli.suppliedPassword(opts) || '',
    recoveryOut: opts['recovery-out'] || '',
    ttl: opts.ttl
  };
  const preset = {
    presetNetwork: cli.requestedNetwork(opts) || cli.envNetwork(),
    presetRpc: cli.requestRpc(opts),
    noShell: !!opts['no-shell']
  };
  const paths = { cloudCliPath: cliPath, wasmPath: opts.wasm || ui.DEFAULT_WASM };
  const client = await wiz.runSetupWizard({ ...paths, ...preset, ...privacy, ...localOpts, forceRepl, spawnDaemon, version });
  if (client?.backToLauncher) return shell({ opts: cleanSwitchOpts(opts), forceRepl, showLauncher: true });
  if (client?.switchTo) return shell({ opts: cleanSwitchOpts(opts, { workspace: client.switchTo }), forceRepl });
  if (!client) {
    const demoRes = await tui.startInteractiveShell({ demo: true, forceRepl, version });
    if (demoRes?.mainScreen) return shell({ opts: cleanSwitchOpts(opts), forceRepl, showLauncher: true });
    return demoRes;
  }
  const createdLocal = isLocal || client?.workspaceMode === 'local';
  if (createdLocal && (opts['no-shell'] || !process.stdin.isTTY || opts.json)) {
    const out = {
      ok: true,
      workspace_mode: 'local',
      workspace_id: client.workspaceId,
      owner: client.signer.address,
      handle: client.handle,
      network: client.network,
      recovery_file: client._localRecoveryPath || undefined
    };
    client.wipeKeys?.();
    console.log(opts.json ? JSON.stringify(out, null, 2) : `local workspace ready: ${out.workspace_id} (${out.owner})`);
    return;
  }
  if (!opts['no-shell'] && !opts.json && (!requireTty || process.stdin.isTTY)) {
    const res = await launchTui(opts, { client, version, network: client.network, ownerToken, forceRepl });
    client.wipeKeys?.();
    if (res?.mainScreen) return shell({ opts: cleanSwitchOpts(opts), forceRepl, showLauncher: true });
    if (res?.switchTo) return shell({ opts: cleanSwitchOpts(opts, { workspace: res.switchTo }), forceRepl });
  } else client.wipeKeys?.();
}
export async function shell({ opts: initialOpts, forceRepl, showLauncher: initialLauncher = false }) {
  const mods = ['./parse.js', '../lib/crypto-kdf.js', '../lib/terminal.js', '../lib/portal.js', '../lib/ui-helpers.js'];
  const more = ['../lib/wizard.js', '../lib/session.js', '../lib/rpc.js', './connection.js', '../lib/settings.js'];
  const regMods = ['../lib/workspace-registry.js', '../lib/workspace-launcher.js'];
  const [cli, kdf, term, portal, helpers, wiz, sessionApi, rpcMod, conn, stMod, regMod, launcher] = await loadAll(
    ...mods,
    ...more,
    ...regMods
  );
  const [{ CIRCLE_RE }, { screenActive }, { verifyRpcNetwork, seedStarterContexts }] = [kdf, term, wiz];
  const [{ Rpc }, { spawnUnlockDaemon }] = [rpcMod, conn];
  const { portalSelect, promptUnlock, withSpinner } = portal;
  const { invalid, option, matchesWorkspace, pendingSetup, escapeTo } = helpers;
  const version = readVersion();
  const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
  let [opts, showLauncher, allowBackNav] = [initialOpts, initialLauncher, false];
  for (;;) {
    const envPin = allowBackNav ? '' : sessionApi.resolveEnvWorkspacePin(process.env);
    const hasExplicit = Boolean(opts.workspace || opts.circle || opts.wallet || cli.suppliedPassword(opts) || envPin);
    let activeOpts = opts;
    let selectedEntry = null;
    const canLaunch = isInteractiveTty && !forceRepl && !opts.wallet && (!hasExplicit || showLauncher);
    const canBack = canLaunch || (allowBackNav && isInteractiveTty && !forceRepl && !opts.wallet);
    if (canLaunch && (showLauncher || regMod.listWorkspaces().length > 0)) {
      const pick = await launcher.runWorkspaceLauncher({ version });
      if (pick.action === 'exit') return;
      if (pick.action === 'demo') {
        const demoRes = await (await import('../lib/tui.js')).startInteractiveShell({ demo: true, forceRepl, version });
        if (demoRes?.mainScreen) {
          [opts, showLauncher, allowBackNav] = [cleanSwitchOpts(opts), true, true];
          continue;
        }
        return demoRes;
      }
      if (pick.action === 'setup') return runWizardAndShell(opts, { forceRepl, requireTty: false });
      if (pick.action === 'wizard')
        return runWizardAndShell(opts, { forceRepl, requireTty: false, presetMode: pick.mode, returnOnBack: true });
      selectedEntry = pick.entry;
      const { circle: _c, local: _l, ...pickedOpts } = opts;
      activeOpts = { ...pickedOpts, workspace: pick.entry.workspace_id };
    }
    const target = cli.resolveWorkspace(activeOpts);
    const { cfg, workspaceMode, workspaceId, workspaceName, network, rpcUrl, net, circleId } = target;
    const isLocal = workspaceMode === 'local';
    const configured = isLocal ? Boolean(workspaceId) : CIRCLE_RE.test(circleId);
    if (!configured) return runWizardAndShell(opts, { forceRepl, requireTty: false });
    const page = { version, network };
    const fields = [[isLocal ? 'workspace ID' : 'circle ID', isLocal ? workspaceId : circleId]];
    let client;
    let backToList = false;
    if (isInteractiveTty && !opts.wallet) {
      const supplied = cli.suppliedPassword(activeOpts) && (await cli.resolvePassword(activeOpts));
      const workspace = workspaceName || cfg.handle || opts.handle || 'workspace';
      while (!client) {
        let password;
        try {
          password =
            supplied ||
            (await promptUnlock({
              version,
              workspace,
              network,
              circleId: isLocal ? workspaceId : circleId,
              forceRepl,
              allowBack: canBack
            }));
        } catch (err) {
          if (err?.code === 'ERR_CANCELLED' && canBack) {
            backToList = true;
            break;
          }
          throw err;
        }
        try {
          const unlock = () => cli.getUnlockedClient(activeOpts, undefined, target, password);
          client = await withSpinner('unlocking workspace', { ...page, title: workspace }, unlock);
        } catch (err) {
          if (supplied || !screenActive()) throw err;
          const choices = [
            option('retry', 'try again'),
            canBack && option('workspaces', 'back to workspaces'),
            option('exit', 'exit')
          ].filter(Boolean);
          const panel = { ...page, title: 'could not unlock workspace', body: [errorMessage(err)], choices };
          const action = await portalSelect({ ...panel, fields: [['workspace', workspace], ...fields], ...escapeTo('exit') });
          if (action === 'workspaces') {
            backToList = true;
            break;
          }
          if (action === 'exit') return;
        }
      }
      if (backToList) {
        [opts, showLauncher, allowBackNav] = [cleanSwitchOpts(opts), true, true];
        continue;
      }
    } else client = await cli.getUnlockedClient(activeOpts, undefined, target);
    let res = null;
    try {
      if (!isLocal && Array.isArray(client.shardChain) && client.shardChain.length > 1)
        regMod.updateRegistryRollover(client.shardChain, client.circleId);
      if (!isLocal && circleId === client.circleId && pendingSetup(cfg, circleId, network)) {
        if (Boolean(cli.requestRpc(activeOpts)) && rpcUrl !== (cfg.rpc_url || '')) await verifyRpcNetwork(new Rpc(rpcUrl), net);
        const choices = [option('skip', 'skip for now'), { value: 'seed', label: 'save missing notes', review: true }];
        const body = ['up to 3 circle writes for the charter, decision log and agent playbook.'];
        const subtitle = 'your workspace is usable. saving missing notes may cost OCT.';
        const panel = { ...page, title: 'resume starter notes?', subtitle, body, fields, choices, ...escapeTo('skip') };
        const seed = spin => {
          const onProgress = ({ index, total, slot }) => spin?.update('[' + index + '/' + total + '] ' + slot);
          const owner = cfg.owner || client.signer?.address || '';
          const identity = { cloudName: cfg.cloud_name || 'my octra workspace', handle: cfg.handle || client.handle || 'owner' };
          return seedStarterContexts(client, { ...identity, owner, networkId: network, rpcUrl, circleId, onProgress });
        };
        if (!screenActive() || (await portalSelect(panel)) === 'seed')
          await withSpinner('checking starter notes', page, seed, screenActive());
      }
      let ownerToken = '';
      const ttlSec = stMod.getEffectiveSettings({ cli: { ttl: opts.ttl } }).session_ttl_sec;
      if (isInteractiveTty && typeof client.exportSessionState === 'function') {
        let active = null;
        try {
          active = await sessionApi.pingSession();
        } catch (err) {
          if (err instanceof ProtocolError) invalid('a legacy workspace daemon is running. run "octra lock" first', AuthError);
          throw err;
        }
        if (active && !matchesWorkspace(active, client)) invalid('lock the other workspace first with octra lock', AuthError);
        if (selectedEntry) {
          const latest = (!isLocal && regMod.findWorkspace(client.circleId)) || selectedEntry;
          sessionApi.saveWorkspaceConfig(regMod.workspacePointerFromEntry(latest));
        }
        if (active?.session_protocol === sessionApi.SESSION_PROTOCOL) ownerToken = sessionApi.ownerSessionToken(client, active);
        else {
          ownerToken = crypto.randomBytes(24).toString('hex');
          const spawn = () => spawnUnlockDaemon(client, ttlSec, sessionApi.activeSocketPath(), ownerToken);
          await withSpinner('opening local session', page, spawn, screenActive());
        }
      }
      res = await launchTui(activeOpts, { client, version, network, cfg: sessionApi.loadLocalConfig(), ownerToken, forceRepl });
    } finally {
      client.wipeKeys?.();
    }
    if (res?.mainScreen) {
      [opts, showLauncher, allowBackNav] = [cleanSwitchOpts(opts), true, true];
      continue;
    }
    if (res?.switchTo) {
      [opts, showLauncher, allowBackNav] = [cleanSwitchOpts(opts, { workspace: res.switchTo }), false, true];
      continue;
    }
    return;
  }
}
export function runCli() {
  return main().catch(err => {
    const msg = errorMessage(err);
    console.error('  ' + clean(msg));
    if (err?.tx_hash && !msg.includes(err.tx_hash))
      console.error('  tx_hash: ' + clean(err.tx_hash) + ' (verify before retrying)');
    process.exit(1);
  });
}
if (process.argv[1] && fs.existsSync(process.argv[1]) && fs.realpathSync(process.argv[1]) === fs.realpathSync(cliPath)) runCli();
