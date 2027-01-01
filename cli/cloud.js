#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { AuthError, errorMessage, ProtocolError } from '../lib/errors.js';
import { readPackageVersion } from '../lib/fs-safe.js';
import { clean } from '../lib/terminal-input.js';
const cliPath = fileURLToPath(import.meta.url);
const groupedCommands = new Set(
  'deploy unlock join rollover do intent chat encrypt decrypt stealth claim withdraw secret sec wallet circle compute passwd upgrade'.split(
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
  const args = cli.parseArgs(argv);
  const { opts, pos } = args;
  const tty =
    [undefined, 'shell', 'setup', 'init', 'demo'].includes(pos[0]) ||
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
    return startInteractiveShell({ demo: true, showChat: Boolean(opts.chat), forceRepl, version: readVersion() });
  }
  if (cmd === 'shell') return shell(context);
  if (['setup', 'init'].includes(cmd)) return runWizardAndShell(opts, { forceRepl });
  const { dispatch } = await import('./cmd-core.js');
  return dispatch(context);
}
const loadAll = (...paths) => Promise.all(paths.map(p => import(p)));
async function launchTui(opts, { client, version, network, cfg, ownerToken, forceRepl }) {
  const mods = ['../lib/tui.js', '../lib/session-state.js', '../lib/local-model.js', '../lib/compute.js', '../lib/ui-helpers.js'];
  const [tui, ss, lm, comp, ui] = await loadAll(...mods);
  const c = cfg || ss.loadLocalConfig();
  const [computeModel, localModel] = [comp.parseComputeModelConfig(c.compute_model), lm.parseLocalModelConfig(c.local_model)];
  const workspace = c.circle_id === client.circleId ? c.cloud_name || '' : '';
  const session = { client, version, network: network || client.network, ownerToken, forceRepl, workspace };
  const extra = { cloudCliPath: cliPath, wasmPath: opts.wasm || ui.DEFAULT_WASM, privacyClass: ui.livePrivacy(client) };
  return tui.startInteractiveShell({ ...session, ...extra, computeModel, localModel });
}
async function runWizardAndShell(opts, { forceRepl, requireTty = true }) {
  const mods = ['./parse.js', '../lib/wizard.js', '../lib/session-state.js', './connection.js', '../lib/ui-helpers.js'];
  const [cli, wiz, ss, conn, ui, tui] = await loadAll(...mods, '../lib/tui.js');
  const version = readVersion();
  const ownerToken = !opts['no-shell'] && process.stdin.isTTY ? crypto.randomBytes(24).toString('hex') : '';
  const privacy = { privacyClass: opts.privacy || '', privacyExplicit: !!opts.privacy, ...cli.vaultOptions(opts) };
  const spawnDaemon = (c, ttl) => conn.spawnUnlockDaemon(c, ttl, ss.activeSocketPath(), ownerToken);
  const preset = { presetNetwork: cli.requestedNetwork(opts), presetRpc: cli.requestRpc(opts), noShell: !!opts['no-shell'] };
  const paths = { cloudCliPath: cliPath, wasmPath: opts.wasm || ui.DEFAULT_WASM };
  const client = await wiz.runSetupWizard({ ...paths, ...preset, ...privacy, forceRepl, spawnDaemon, version });
  if (!client) return tui.startInteractiveShell({ demo: true, forceRepl, version });
  if (!opts['no-shell'] && (!requireTty || process.stdin.isTTY))
    await launchTui(opts, { client, version, network: client.network, ownerToken, forceRepl });
}
export async function shell({ opts, forceRepl }) {
  const mods = ['./parse.js', '../lib/crypto-kdf.js', '../lib/terminal.js', '../lib/portal.js', '../lib/ui-helpers.js'];
  const more = ['../lib/wizard.js', '../lib/session.js', '../lib/rpc.js', './connection.js'];
  const [cli, kdf, term, portal, helpers, wiz, sessionApi, rpcMod, conn] = await loadAll(...mods, ...more);
  const [{ CIRCLE_RE }, { screenActive }, { verifyRpcNetwork, seedStarterContexts }] = [kdf, term, wiz];
  const [{ Rpc }, { spawnUnlockDaemon }] = [rpcMod, conn];
  const { portalSelect, promptUnlock, withSpinner } = portal;
  const { invalid, option, matchesWorkspace, pendingSetup, escapeTo } = helpers;
  const target = cli.resolveTarget(opts);
  const { cfg, network, rpcUrl, net, circleId } = target;
  const version = readVersion();
  if (!CIRCLE_RE.test(circleId)) return runWizardAndShell(opts, { forceRepl, requireTty: false });
  const [isInteractiveTty, page] = [Boolean(process.stdin.isTTY && process.stdout.isTTY), { version, network }];
  const fields = [['circle ID', circleId]];
  let client;
  if (isInteractiveTty && !opts.wallet) {
    const supplied = cli.suppliedPassword(opts) && (await cli.resolvePassword(opts));
    const workspace = cfg.circle_id === circleId ? cfg.cloud_name || cfg.handle || 'workspace' : opts.handle || 'workspace';
    while (!client) {
      const password = supplied || (await promptUnlock({ version, workspace, network, circleId, forceRepl }));
      try {
        const unlock = () => cli.getUnlockedClient(opts, undefined, target, password);
        client = await withSpinner('unlocking workspace', { ...page, title: workspace }, unlock);
      } catch (err) {
        if (supplied || !screenActive()) throw err;
        const choices = [option('retry', 'try again'), option('exit', 'exit')];
        const panel = { ...page, title: 'could not unlock workspace', body: [errorMessage(err)], choices };
        const action = await portalSelect({ ...panel, fields: [['workspace', workspace], ...fields], ...escapeTo('exit') });
        if (action === 'exit') return;
      }
    }
  } else client = await cli.getUnlockedClient(opts, undefined, target);
  if (circleId === client.circleId && pendingSetup(cfg, circleId, network)) {
    if (Boolean(cli.requestRpc(opts)) && rpcUrl !== (cfg.rpc_url || '')) await verifyRpcNetwork(new Rpc(rpcUrl), net);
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
  if (isInteractiveTty && typeof client.exportSessionState === 'function') {
    let active = null;
    try {
      active = await sessionApi.pingSession();
    } catch (err) {
      if (!(err instanceof ProtocolError)) throw err;
    }
    if (active && !matchesWorkspace(active, client)) invalid('lock the other workspace first with octra lock', AuthError);
    if (active?.session_protocol === 3) ownerToken = sessionApi.ownerSessionToken(client, active);
    else {
      ownerToken = crypto.randomBytes(24).toString('hex');
      const spawn = () => spawnUnlockDaemon(client, Number(opts.ttl || 1800), sessionApi.activeSocketPath(), ownerToken);
      await withSpinner('opening local session', page, spawn, screenActive());
    }
  }
  await launchTui(opts, { client, version, network, cfg, ownerToken, forceRepl });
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
