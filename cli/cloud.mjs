#!/usr/bin/env node
import crypto from 'node:crypto';
import { createInterface } from 'node:readline/promises';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { NETWORKS, resolveNetwork } from '../lib/networks.mjs';
import { addSecretEnvironment, childEnvironment } from '../lib/process-env.mjs';

const __file = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__file), '..');
const DEFAULT_WASM = path.join(ROOT, 'dist', 'agent-cloud.wasm');
const mods = Object.create(null);
const load = (name) => (mods[name] ??= import(`../lib/${name}.mjs`));
const readVersion = () => {
  try { return fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); } catch { return ''; }
};

const BOOL_FLAGS = new Set([
  'devnet', 'mainnet', 'json', 'raw', 'pin', 'all', 'archive', 'claim', 'print', 'private', 'allow-insecure',
  'allow-local-tools', 'original', 'expand-once', 'history', 'retry-unknown',
  'login', 'skip-login', 'unlock', 'no-password', 'watch-only', 'force', 'as-agent', 'local-vault', 'with-member-key',
  'legacy-recovery', 'help', 'h', 'version', 'v', 'repl', 'no-tui', 'no-shell', 'demo', 'chat', 'yes', 'propose'
]);

function parseArgs(argv) {
  const opts = {};
  const pos = [];
  let passthrough = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '-h' || a === '-v') { opts[a[1]] = true; continue; }
    if (a === '--') {
      passthrough = argv.slice(i + 1);
      break;
    }
    if (a.startsWith('--')) {
      const eq = a.indexOf('=');
      if (eq > 2) {
        opts[a.slice(2, eq)] = a.slice(eq + 1);
        continue;
      }
      const k = a.slice(2);
      if (BOOL_FLAGS.has(k)) {
        opts[k] = true;
        continue;
      }
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) opts[k] = true;
      else { opts[k] = next; i++; }
    } else {
      pos.push(a);
    }
  }
  return { opts, pos, passthrough };
}

let prompts;

function finishPrompts() {
  prompts?.spinner?.stop();
  prompts?.release?.();
  if (prompts) prompts.spinner = prompts.release = null;
}

async function commandInput(options) {
  const { portalInput, startInlineSpinner } = await load('portal');
  const { holdScreen } = await load('terminal');
  if (prompts.grouped && !prompts.release) prompts.release = holdScreen();
  prompts.spinner?.stop();
  try {
    const answer = await portalInput({ version: readVersion(), ...options });
    if (prompts.release && (!options.review || answer.trim())) {
      prompts.spinner = startInlineSpinner('working', { version: readVersion(), title: options.title });
    }
    return answer;
  } catch (err) {
    if (err.message === 'setup cancelled') throw new Error('cancelled');
    throw err;
  }
}

async function commandSecret(label) {
  if (!prompts) return (await load('portal')).promptPassword(label);
  const title = label.trimEnd().replace(/:$/, '');
  return commandInput({ title, label: 'hidden input', mask: true, exact: true });
}

async function requestAnswer({ title, body = [], fields = [], action, word = 'YES', request }) {
  const prompt = 'type ' + word + ' to ' + action;
  if (prompts) {
    let details;
    if (request) {
      const [{ reviewFields }, { fieldRows }] = await Promise.all([load('workspace'), load('view-parts')]);
      const rows = reviewFields(request);
      details = (t, w, breaks) => fieldRows(t, rows, w, breaks);
    }
    return commandInput({ title, subtitle: prompt + ' or leave blank to cancel.', body, fields, details, label: 'type ' + word,
      optional: true, exact: true, review: true });
  }
  if (request) (await load('cli-output')).printReview(request);
  else {
    const { clean } = await load('terminal');
    console.error('  ' + clean(title));
    for (const line of body) console.error('  ' + clean(line));
    for (const [k, v] of fields) console.error('  ' + clean(k) + '  ' + clean(v));
  }
  if (!process.stdin.isTTY) throw new Error('non-interactive approval requires an explicit --yes');
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  try { return await rl.question('  ' + prompt + ' or enter to cancel > '); }
  finally { rl.close(); }
}

async function confirmReview(request) {
  const action = request.kind === 'sign' ? 'sign this message' : request.kind === 'compute' ? 'sign compute quote and run' : 'sign and send';
  const title = request.kind === 'sign' ? 'review signature' : request.kind === 'compute' ? 'review compute quote' : 'review transaction';
  try { return (await requestAnswer({ title, action, request })).trim().toUpperCase() === 'YES'; }
  catch (err) {
    if (err.message === 'cancelled') return false;
    throw err;
  }
}

async function resolvePassword(opts, promptLabel = 'workspace password: ') {
  if (typeof opts.password === 'string' && opts.password) return opts.password;
  if (process.env.OCTRA_PASSWORD) {
    const pw = process.env.OCTRA_PASSWORD;
    delete process.env.OCTRA_PASSWORD;
    delete process.env.OCTRA_CLOUD_PASSWORD;
    return pw;
  }
  if (process.env.OCTRA_CLOUD_PASSWORD) {
    const pw = process.env.OCTRA_CLOUD_PASSWORD;
    delete process.env.OCTRA_CLOUD_PASSWORD;
    return pw;
  }
  return commandSecret(promptLabel);
}

function loadWalletOpt(opts) {
  if (!opts.wallet) return null;
  let raw = JSON.parse(fs.readFileSync(opts.wallet, 'utf8'));
  if (opts.account) {
    if (opts.account === '__proto__' || opts.account === 'constructor' || opts.account === 'prototype') {
      throw new Error(`invalid account name: ${opts.account}`);
    }
    if (!Object.hasOwn(raw, opts.account)) throw new Error(`account "${opts.account}" not found in wallet file`);
    raw = raw[opts.account];
  }
  return raw;
}

async function resolveTarget(opts) {
  const { loadLocalConfig } = await load('session');
  const cfg = loadLocalConfig();
  let netName = opts.mainnet ? 'mainnet' : (opts.devnet ? 'devnet' : (opts.network || ''));
  let rpcUrl = opts.rpc || process.env.OCTRA_RPC || process.env.OCTRA_CLOUD_RPC || '';
  if (!rpcUrl && netName) {
    rpcUrl = resolveNetwork({ network: netName }).rpc_url;
  }
  if (!rpcUrl) {
    rpcUrl = cfg.rpc_url || NETWORKS.devnet.rpc_url;
  }
  if (!netName) {
    netName = (rpcUrl === cfg.rpc_url && cfg.network) || resolveNetwork({ rpcUrl }).id;
  }
  const net = resolveNetwork({ network: netName, rpcUrl });
  const circleId = opts.circle || process.env.OCTRA_CIRCLE || process.env.OCTRA_CLOUD_CIRCLE || cfg.circle_id || '';
  const handle = opts.handle || cfg.handle || '';
  return { cfg, network: netName, rpcUrl, net, circleId, handle };
}

async function getUnlockedClient(opts, promptLabel) {
  const [{ CIRCLE_RE }, { AgentCloudClient }] = await Promise.all([load('crypto'), load('client')]);
  const { cfg, rpcUrl, network, circleId, handle } = await resolveTarget(opts);
  if (!CIRCLE_RE.test(circleId)) {
    throw new Error('no circle configured (run "octra init" or "octra join --circle <oct...>")');
  }
  const wallet = loadWalletOpt(opts);
  const vaultV2 = opts.vault || (cfg.circle_id === circleId ? cfg.vault_v2 || '' : '');
  const password = wallet && opts['no-password'] ? '' : await resolvePassword(opts, promptLabel);
  const ownerAddress = opts.owner || (cfg.circle_id === circleId ? cfg.owner : '') || '';
  return AgentCloudClient.unlock({ rpcUrl, network, circleId, password, wallet, vaultV2, handle, ownerAddress });
}

async function spawnUnlockDaemon(client, ttlSec = 1800, sockPath = '', ownerToken = '') {
  const { getDefaultSock, ownerSessionToken, pingSession, sessionCall } = await load('session');
  const sock = sockPath || getDefaultSock();
  const existing = await pingSession(sock);
  if (existing) {
    const auth = existing.session_protocol >= 2 ? { owner_token: ownerSessionToken(client, existing), session_id: existing.session_id } : {};
    await sessionCall('lock', auth, sock, 3000);
    await new Promise((r) => setTimeout(r, 150));
  }
  const daemonEnv = childEnvironment();
  if (process.env.ETHERSCAN_API_KEY) daemonEnv.ETHERSCAN_API_KEY = process.env.ETHERSCAN_API_KEY;
  const child = spawn(process.execPath, [__file, '_daemon'], {
    detached: true, env: daemonEnv,
    stdio: ['pipe', 'ignore', 'ignore']
  });
  const payload = JSON.stringify({
    sockPath: sock,
    ttlSec: Number(ttlSec || 1800),
    ownerToken: String(ownerToken || ''),
    session: client.exportSessionState()
  });
  child.stdin.end(payload);
  child.unref();

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const p = await pingSession(sock);
    if (p?.session_protocol === 3 && p.session_id !== existing?.session_id && p.circle_id === client.circleId &&
        p.address === client.signer.address && p.rpc_url === client.rpcUrl) return p;
  }
  throw new Error('failed to start local unlock session daemon');
}

async function launchTui(opts, { client, version, network, workspace = '', privacyClass = '', cfg = null, ownerToken = '', forceRepl = false }) {
  const [{ startInteractiveShell }, { parseComputeModelConfig }, { parseLocalModelConfig }] = await Promise.all([
    load('tui'), load('compute'), load('local-model')
  ]);
  const c = cfg || (await load('session')).loadLocalConfig();
  return startInteractiveShell({
    client,
    cloudCliPath: __file,
    wasmPath: opts.wasm || DEFAULT_WASM,
    version,
    network: network || client.network,
    workspace: workspace || (c.circle_id === client.circleId ? c.cloud_name : '') || '',
    privacyClass: privacyClass || client.privacyClass || (c.circle_id === client.circleId ? c.privacy_class || '' : ''),
    computeModel: parseComputeModelConfig(c.compute_model),
    localModel: parseLocalModelConfig(c.local_model),
    ownerToken,
    forceRepl
  });
}

async function runWizardAndShell(opts, { forceRepl, requireTty = true }) {
  const v = readVersion();
  const presetNet = opts.mainnet ? 'mainnet' : (opts.devnet ? 'devnet' : (opts.network || ''));
  const ownerToken = (!opts['no-shell'] && process.stdin.isTTY) ? crypto.randomBytes(24).toString('hex') : '';
  const [{ runSetupWizard }, { getDefaultSock }] = await Promise.all([load('wizard'), load('session')]);
  const client = await runSetupWizard({
    cloudCliPath: __file,
    wasmPath: opts.wasm || DEFAULT_WASM,
    presetNetwork: presetNet,
    noShell: Boolean(opts['no-shell']),
    privacyClass: opts.privacy || '',
    privacyExplicit: Boolean(opts.privacy),
    localVault: Boolean(opts['local-vault']),
    includeOwnerWrap: Boolean(opts['with-member-key']),
    forceRepl,
    presetRpc: opts.rpc || process.env.OCTRA_RPC || process.env.OCTRA_CLOUD_RPC || '',
    spawnDaemon: (c, ttl) => spawnUnlockDaemon(c, ttl, getDefaultSock(), ownerToken),
    version: v
  });
  if (!client) {
    const { startInteractiveShell } = await load('tui');
    return startInteractiveShell({ demo: true, forceRepl, version: v });
  }
  if (!opts['no-shell'] && (!requireTty || process.stdin.isTTY)) {
    await launchTui(opts, { client, version: v, network: client.network, ownerToken, forceRepl });
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const { opts, pos } = args;
  const tty = [undefined, 'shell', 'setup', 'init', 'demo'].includes(pos[0]) || opts.demo ||
    (!opts.json && !opts.raw && (opts.h || opts.help || ['help', 'privacy', 'security'].includes(pos[0])));
  if (opts.repl || opts['no-tui'] || opts.version || opts.v) return command(args);
  const { canDraw, holdScreen } = await load('terminal');
  if (!canDraw()) return command(args);
  if (!opts.json && !opts.raw) {
    const grouped = ['deploy', 'unlock', 'join', 'approve', 'do', 'intent', 'chat', 'encrypt', 'decrypt',
      'stealth', 'claim', 'withdraw', 'secret', 'sec', 'wallet', 'circle', 'compute', 'passwd', 'upgrade'].includes(pos[0])
      || (pos[0] === 'cron' && pos[1] === 'install');
    prompts = { grouped };
  }
  if (!tty) {
    try { return await command(args); }
    finally { finishPrompts(); }
  }
  const release = holdScreen();
  try {
    await command(args);
  } catch (err) {
    const reason = String(err?.message || err);
    if (['cancelled', 'setup cancelled', '__back__'].includes(reason)) return;
    const paused = reason.startsWith('setup paused');
    const { portalSelect } = await load('portal');
    await portalSelect({
      version: readVersion(), title: paused ? 'setup paused' : 'unable to continue',
      body: [reason], choices: [{ label: 'exit', value: 'exit' }]
    }).catch(() => {});
    if (!paused) process.exitCode = 1;
  } finally {
    release();
  }
}

async function command({ opts, pos, passthrough }) {
  const cmd = pos[0];
  if (opts.yes !== undefined && opts.yes !== true) throw new Error('use --yes without a value to confirm');
  const earlyAgent = Boolean(process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT || opts['as-agent']);
  if (earlyAgent) {
    const sub = String(pos[1] || '').trim().toLowerCase();
    const blockedCmd = new Set([
      'connect', 'disconnect', 'lock', 'init', 'deploy', 'join', 'unlock', 'recovery',
      'exec', 'passwd', 'rotate-key', 'upgrade', 'set-read-only', 'rollover', 'reset-devices', 'chat'
    ]);
    const blockedSub =
      (cmd === 'docs' && ((sub === 'circle' && Boolean(pos[2])) || ((sub === 'sync' || sub === 'refresh') && Boolean(opts.circle || opts.rpc)))) ||
      (cmd === 'agent' && ['add', 'rm', 'remove', 'delete'].includes(sub)) ||
      ((cmd === 'local' || cmd === 'model') && ['set', 'clear', 'unset', 'rm'].includes(sub)) ||
      (cmd === 'cron' && ['add', 'rm', 'remove', 'delete', 'install'].includes(sub));
    if (blockedCmd.has(cmd) || blockedSub) {
      throw new Error(`command "${cmd}${sub ? ' ' + sub : ''}" requires the owner terminal`);
    }
  }
  const spending = cmd === 'withdraw' || (cmd === 'circle' && pos[1] === 'call') ||
    (cmd === 'cron' && pos[1] === 'install') ||
    (cmd === 'wallet' && (pos[1] === 'approve' || (['send', 'sign'].includes(pos[1]) && !opts.propose)));
  if (spending && !opts.yes && !process.stdin.isTTY) throw new Error('non-interactive approval requires an explicit --yes');
  const forceRepl = Boolean(opts.repl || opts['no-tui']);

  if (cmd === '_daemon') {
    const { runSessionDaemonFromStdin } = await load('session');
    await runSessionDaemonFromStdin();
    return;
  }
  if (cmd === 'mcp-server') {
    const { startMcpServer } = await load('mcp');
    startMcpServer();
    return;
  }
  if (cmd === 'help' || opts.help || opts.h) {
    const { openHelp, showHelp } = await load('cli-output');
    if (prompts) return openHelp(cmd === 'help' ? pos[1] : cmd, readVersion());
    showHelp(cmd === 'help' ? pos[1] : cmd, readVersion());
    return;
  }
  if (cmd === 'version' || opts.version || opts.v) {
    console.log(`octra ${readVersion()}`);
    return;
  }
  if (cmd === 'security') {
    const version = readVersion();
    const steps = [
      'Review the network, wallet, recipient, amount and data before approving a request.',
      'Run octra lock on each device to close its local session and clear pending approvals.',
      'Keep your recovery file separate from your password. Never share passwords or private keys in chat.',
      'Verify the Circle owner address independently before joining with --owner <address>.',
      'New solo Circles use symmetric-only encryption (AES-256-GCM + bucket padding + scrypt KDF) with no onchain P-256 key wrap. Pass --local-vault to keep even the encrypted wallet backup offchain.',
      'Updating the CLI leaves deployed Circle programs and historical records unchanged.',
      'Only the original owner can request a legacy entry in a private terminal with octra secret get <name-or-id> --legacy-recovery.'
    ];
    if (prompts) return (await load('portal')).portalSelect({ version, title: 'security and recovery',
      reader: true, body: steps.map((line, i) => (i + 1) + '. ' + line) });
    if (opts.json) console.log(JSON.stringify({ version, session_protocol: 3, steps }, null, 2));
    else console.log(['octra ' + version + ' / security and recovery', '', ...steps.map((line, i) => (i + 1) + '. ' + line)].join('\n'));
    return;
  }
  if (cmd === 'demo' || opts.demo) {
    const { startInteractiveShell } = await load('tui');
    await startInteractiveShell({ demo: true, showChat: Boolean(opts.chat), forceRepl, version: readVersion() });
    return;
  }
  if (cmd === 'privacy') {
    const { printPrivacyBriefing, privacyGuide } = await load('wizard');
    if (prompts) return (await load('portal')).portalSelect({ version: readVersion(),
      title: 'privacy and access', reader: true, fields: privacyGuide });
    printPrivacyBriefing({ version: readVersion() });
    return;
  }
  if (cmd === 'init' || cmd === 'setup') {
    await runWizardAndShell(opts, { forceRepl, requireTty: true });
    return;
  }

  const { agentRows, outputFor, showTable } = await load('cli-output');
  const output = outputFor(cmd, opts);
  const printOut = (...args) => { finishPrompts(); return output(...args); };
  const prepared = (['handoff', 'hf'].includes(cmd) && ['preview', 'import'].includes(pos[1]))
    ? (await load('records-command')).markdownCommand(pos, opts)
    : null;
  if (prepared?.preview) return;

  if (cmd === 'docs') {
    const [{ getDocsCacheStatus, listCachedDocs, queryDocsCache, syncOctraDocs }, { buildOctraDocsReference, OCTRA_BRIDGE_CONTRACTS, OCTRA_DOCS_URLS }, { loadLocalConfig, saveLocalConfig }, { CIRCLE_RE }] = await Promise.all([
      load('docs-sync'), load('octra-docs'), load('session'), load('crypto')
    ]);
    const sub = String(pos[1] || '').trim().toLowerCase();
    const netId = opts.mainnet ? 'mainnet' : (opts.devnet ? 'devnet' : (opts.network || 'mainnet'));
    if (sub === 'sync' || sub === 'refresh') {
      const res = await syncOctraDocs({
        docsCircleId: opts.circle || '',
        rpcUrl: opts.rpc || (netId === 'devnet' ? 'https://devnet.octrascan.io/rpc' : 'https://octra.network/rpc'),
        force: Boolean(opts.force),
        minIntervalMs: 0
      });
      if (opts.json) {
        printOut(res, true);
      } else if (!res.ok) {
        throw new Error(`docs sync failed (${res.error || 'offline'})`);
      } else {
        console.log(`docs synced via ${res.source}${res.circle_id ? ` (${res.circle_id})` : ''}: ${res.total_pages} pages (${res.fetched} updated, ${res.unchanged} unchanged, ${res.removed} removed)${res.commit ? ` · commit ${res.commit.slice(0, 12)}` : ''}`);
      }
      return;
    }
    if (sub === 'status') {
      const st = getDocsCacheStatus();
      if (opts.json) printOut(st, true);
      else console.log(`${st.synced ? 'synced' : 'bundled'} · source=${st.source}${st.circle_id ? ` (${st.circle_id})` : ''} · pages=${st.total_pages}${st.commit ? ` · commit=${st.commit.slice(0, 12)}` : ''}${st.configured_docs_circle ? ` · docs_circle=${st.configured_docs_circle}` : ''}`);
      return;
    }
    if (sub === 'ls' || sub === 'list') {
      const list = listCachedDocs({ networkId: netId });
      if (opts.json) printOut(list, true);
      else {
        console.log(`source: ${list.source}${list.commit ? ` (${list.commit.slice(0, 12)})` : ''} · ${list.pages.length} pages`);
        for (const p of list.pages) console.log(`  ${p.route.padEnd(44)} ${p.title}`);
      }
      return;
    }
    if (sub === 'search' || sub === 'find') {
      const q = pos.slice(2).join(' ').trim() || String(opts.query || '').trim();
      if (!q) throw new Error('usage: octra docs search <query> [--limit N] [--json]');
      const res = queryDocsCache({ action: 'search', query: q, limit: Number(opts.limit || 6), networkId: netId });
      if (opts.json) printOut(res, true);
      else {
        console.log(`matches for "${q}" (${res.source}):`);
        for (const m of res.matches) console.log(`  ${m.route}  ${m.title}\n    ${m.snippet}`);
        if (!res.matches.length) console.log('  no matches');
      }
      return;
    }
    if (sub === 'get' || sub === 'read') {
      const target = pos.slice(2).join(' ').trim() || String(opts.page || '').trim();
      if (!target) throw new Error('usage: octra docs get <route|slug|title> [--json]');
      const res = queryDocsCache({ action: 'get', page: target, networkId: netId });
      if (opts.json) printOut(res, true);
      else console.log(res.body);
      return;
    }
    if (sub === 'circle') {
      const target = String(pos[2] || '').trim();
      const cfg = loadLocalConfig();
      if (!target) {
        const cur = cfg.docs_circle_id || null;
        if (opts.json) printOut({ docs_circle_id: cur }, true);
        else console.log(cur || '(not configured, using https://docs.octra.org)');
        return;
      }
      if (target.toLowerCase() === 'clear' || target.toLowerCase() === 'none') {
        delete cfg.docs_circle_id;
        saveLocalConfig(cfg);
        if (opts.json) printOut({ ok: true, docs_circle_id: null }, true);
        else console.log('cleared docs_circle_id, docs sync will use https://docs.octra.org');
        return;
      }
      if (!CIRCLE_RE.test(target)) throw new Error('invalid circle ID (expected 47-character oct... address or "clear")');
      cfg.docs_circle_id = target;
      saveLocalConfig(cfg);
      if (opts.json) printOut({ ok: true, docs_circle_id: target }, true);
      else console.log(`saved docs_circle_id: ${target}`);
      return;
    }
    if (sub) throw new Error(`unknown docs subcommand: ${sub} (use sync, status, ls, search, get, or circle)`);
    const st = getDocsCacheStatus();
    const text = buildOctraDocsReference({ networkId: netId, rpcUrl: opts.rpc || '', cacheStatus: st });
    if (opts.json) printOut({ network: netId, cache: st, bridge: OCTRA_BRIDGE_CONTRACTS, urls: OCTRA_DOCS_URLS, reference: text }, true);
    else console.log(text);
    return;
  }
  if (cmd === 'wallet-new') {
    const { generateWallet } = await load('crypto');
    const w = generateWallet();
    if (opts.out) {
      fs.mkdirSync(path.dirname(path.resolve(opts.out)), { recursive: true, mode: 0o700 });
      fs.writeFileSync(opts.out, JSON.stringify(w, null, 2) + '\n', { mode: 0o600 });
      printOut({ ok: true, address: w.address, path: path.resolve(opts.out) }, true);
    } else {
      printOut(w, true);
    }
    return;
  }
  if (cmd === 'subs') {
    const { inspectAllAgentsAsync } = await load('agents');
    const subs = await inspectAllAgentsAsync();
    if (opts.json || opts.raw || !process.stdout.isTTY) { printOut(subs, true); return; }
    showTable('agents', agentRows(subs));
    return;
  }
  if (cmd === 'connect') {
    const { AGENT_IDS, agentDisplayName, connectAgent, resolveAgentId } = await load('agents');
    const targets = (!pos[1] || pos[1] === 'all') ? AGENT_IDS : [resolveAgentId(pos[1])];
    const results = [];
    for (const id of targets) {
      results.push(await connectAgent(id, {
        forceLogin: Boolean(opts.login),
        skipLogin: Boolean(opts['skip-login']),
        cloudCliPath: __file
      }));
    }
    if (opts.json || opts.raw || !process.stdout.isTTY) printOut(results, true);
    else showTable('agents', results.map(r => [agentDisplayName(r.id), r.ok ? r.wired.detail : r.error]));
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  if (cmd === 'disconnect') {
    const { AGENT_IDS, resolveAgentId, unwireAgentIntegration } = await load('agents');
    const targets = (!pos[1] || pos[1] === 'all') ? AGENT_IDS : [resolveAgentId(pos[1])];
    const results = targets.map((id) => unwireAgentIntegration(id));
    printOut(results, true);
    return;
  }
  if (cmd === 'local') {
    const [{ parseLocalModelConfig, probeLocalRuntimes, validateLocalModelConfig }, { loadLocalConfig, saveLocalConfig }] = await Promise.all([
      load('local-model'), load('session')
    ]);
    const sub = pos[1] || 'show';
    if (sub === 'detect' || sub === 'probe') {
      const found = await probeLocalRuntimes();
      printOut({ detected: found.length, runtimes: found }, true);
      return;
    }
    if (sub === 'show' || sub === 'get') {
      const localModel = parseLocalModelConfig(loadLocalConfig().local_model);
      printOut({ configured: Boolean(localModel), local_model: localModel }, true);
      return;
    }
    if (sub === 'clear' || sub === 'rm') {
      const cfg = loadLocalConfig();
      delete cfg.local_model;
      saveLocalConfig(cfg);
      printOut({ ok: true, cleared: true }, true);
      return;
    }
    if (sub === 'set') {
      const spec = validateLocalModelConfig({
        url: opts.url || 'http://127.0.0.1:11434/v1',
        model: opts.model || pos[2] || '',
        label: opts.label || opts.name || '',
        token_secret: opts['token-secret'] || '',
        max_tool_rounds: opts['max-rounds'],
        allow_insecure: Boolean(opts['allow-insecure'])
      });
      const cfg = loadLocalConfig();
      saveLocalConfig({ ...cfg, local_model: spec });
      printOut({ ok: true, configured: true, local_model: spec }, true);
      return;
    }
    throw new Error('usage: octra local <detect|show|set|clear> [--url http://127.0.0.1:11434/v1] [--model <name>] [--token-secret <secret>]');
  }
  if (cmd === 'agent') {
    const { buildCustomAgentInitPrompt, inspectCustomAgent, loadCustomAgents, removeCustomAgent, saveCustomAgent } = await load('custom-agents');
    const sub = pos[1] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const custom = loadCustomAgents().map(inspectCustomAgent);
      printOut({ agents: custom, count: custom.length }, true);
      return;
    }
    if (sub === 'init') {
      const text = buildCustomAgentInitPrompt({ cliPath: __file });
      if (opts.json) printOut({ prompt: text }, true);
      else console.log(text);
      return;
    }
    if (sub === 'add') {
      const id = pos[2] || opts.id || '';
      const type = opts.type || (opts.url ? 'openai' : 'cli');
      const manifest = {
        id,
        name: opts.name || id,
        type,
        command: opts.command || opts.cmd || '',
        url: opts.url || '',
        args: opts.args ? String(opts.args).split(/\s+/).filter(Boolean) : ['-p', '{{prompt}}'],
        model_flag: opts['model-flag'] || '',
        default_model: opts.model || '',
        context_window: opts['context-window'] ? Number(opts['context-window']) : 128000
      };
      const saved = saveCustomAgent(manifest);
      printOut({ ok: true, ...saved }, true);
      return;
    }
    if (sub === 'rm' || sub === 'remove') {
      const id = pos[2] || opts.id || '';
      if (!id) throw new Error('usage: octra agent rm <id>');
      const removed = removeCustomAgent(id);
      printOut({ ok: removed, id, removed }, true);
      return;
    }
    throw new Error('usage: octra agent <ls|add|rm|init>');
  }
  if (cmd === 'model') {
    const [{ AGENT_IDS, resolveAgentId }, { loadCustomAgents }, { getAgentModel, PROVIDER_MODELS, saveAgentModel }, { buildModelPromptParams, parseComputeModelConfig, validateComputeSpec }, { parseLocalModelConfig }, { CIRCLE_RE }, { loadLocalConfig, saveLocalConfig }] = await Promise.all([
      load('agents'), load('custom-agents'), load('models'), load('compute'), load('local-model'), load('crypto'), load('session')
    ]);
    const sub = pos[1] || 'show';
    const customList = loadCustomAgents();
    if (sub === 'show' || sub === 'get') {
      const cfg = loadLocalConfig();
      const model = parseComputeModelConfig(cfg.compute_model);
      const localModel = parseLocalModelConfig(cfg.local_model);
      const agentModels = Object.fromEntries([
        ['local', localModel?.model || null],
        ...AGENT_IDS.map(id => [id, getAgentModel(id)]),
        ...customList.map(c => [c.id, getAgentModel(c.id, { customAgents: customList })]),
        ['onchain', model ? `${model.label || model.circle_id} (devnet preview)` : 'coming soon']
      ]);
      printOut({ configured: Boolean(model), model, agent_models: agentModels }, true);
      return;
    }
    if (sub === 'clear' || sub === 'rm') {
      const target = pos[2] ? pos[2].toLowerCase() : '';
      if (target && target !== 'onchain' && target !== 'compute') {
        const isCustom = customList.some(c => c.id === target);
        const id = isCustom ? target : resolveAgentId(target, false);
        if (!PROVIDER_MODELS[id] && !isCustom) throw new Error('unknown provider: ' + target);
        saveAgentModel(id, '');
        printOut({ ok: true, cleared: true, agent: id, default_model: getAgentModel(id, { customAgents: customList }) }, true);
        return;
      }
      const cfg = loadLocalConfig();
      delete cfg.compute_model;
      saveLocalConfig(cfg);
      printOut({ ok: true, cleared: true }, true);
      return;
    }
    if (sub === 'set') {
      const first = (pos[2] || '').toLowerCase();
      const isComputeFlags = Boolean(opts.circle || opts['graph-root'] || opts['model-root'] || CIRCLE_RE.test(pos[2] || ''));
      if (!isComputeFlags && first && pos[3]) {
        const isCustom = customList.some(c => c.id === first);
        const id = isCustom ? first : resolveAgentId(first, false);
        if (!PROVIDER_MODELS[id] && !isCustom) throw new Error('unknown provider: ' + first);
        const modelId = pos.slice(3).join(' ').trim();
        saveAgentModel(id, modelId);
        printOut({ ok: true, agent: id, model: modelId }, true);
        return;
      }
      const spec = validateComputeSpec({
        label: opts.label || opts.name || '',
        circle_id: opts.circle || pos[2] || '',
        method_name: opts.method || pos[3] || 'infer',
        graph_root: opts['graph-root'] || '',
        model_root: opts['model-root'] || '',
        program_root: opts['program-root'] || '',
        executor_root: opts['executor-root'] || '',
        unit_price: opts['unit-price'],
        fee_cap: opts['fee-cap'],
        fuel_limit: opts['fuel-limit'],
        guest_bytes: opts['guest-bytes'],
        memory_bytes: opts['memory-bytes'],
        max_output_bytes: opts['max-output'],
        expected_validator_set_hash: opts['validator-set-hash'] || ''
      });
      const template = typeof opts.template === 'string' ? opts.template : '';
      if (template) buildModelPromptParams('test', template);
      const saved = { ...spec, params_template: template };
      const cfg = loadLocalConfig();
      saveLocalConfig({ ...cfg, compute_model: saved });
      printOut({ ok: true, configured: true, model: saved }, true);
      return;
    }
    throw new Error(`unknown model subcommand: ${sub} (use show, set, or clear)`);
  }

  const {
    activeSocketPath, ownerSessionToken, clearChatHistory, syncChatReset, getDefaultSock,
    legacySocketPath, loadHandoffReviews, loadLocalConfig, pingSession, saveLocalConfig,
    saveWorkspaceConfig, sessionCall, updateWorkspaceVault
  } = await load('session');
  const { CIRCLE_RE } = await load('crypto');
  const { normalizePrivacyClass, resolvePrivacyForNetwork, Rpc, Signer } = await load('rpc');

  if (cmd === 'lock') {
    const sock = activeSocketPath();
    const legacy = legacySocketPath();
    if (legacy && legacy !== sock) {
      try { await sessionCall('lock', {}, legacy, 3000); } catch {}
    }
    const p = await pingSession(sock);
    if (!p) { printOut({ ok: true, locked: true, note: 'already locked' }, true); return; }
    const auth = p.session_protocol >= 2 ? {
      owner_token: process.env.OCTRA_OWNER_TOKEN || ownerSessionToken(await getUnlockedClient(opts), p), session_id: p.session_id
    } : {};
    const res = await sessionCall('lock', auth, sock, 5000);
    printOut(res, true);
    return;
  }

  if (cmd === 'deploy') {
    const [{ AgentCloudClient }, { seedStarterContexts, verifyRpcNetwork }, { buildRecoveryRecord, writeRecoveryFile }] = await Promise.all([
      load('client'), load('wizard'), load('recovery')
    ]);
    const wallet = loadWalletOpt(opts);
    if (!wallet) throw new Error('--wallet <file.json> required to deploy (or run "octra init" for guided setup)');
    const { network, rpcUrl, net } = await resolveTarget(opts);
    const privacyClass = resolvePrivacyForNetwork(opts.privacy || '', network, { explicit: Boolean(opts.privacy) });
    await verifyRpcNetwork(new Rpc(rpcUrl), net);
    const wasmPath = opts.wasm || DEFAULT_WASM;
    const presetPassword = Boolean((typeof opts.password === 'string' && opts.password) || process.env.OCTRA_PASSWORD || process.env.OCTRA_CLOUD_PASSWORD);
    const password = await resolvePassword(opts, 'set new workspace password (12+ chars): ');
    if (!presetPassword && process.stdin.isTTY) {
      const confirm = await commandSecret('confirm workspace password: ');
      if (confirm !== password) throw new Error('passwords do not match');
    }
    const cloudName = opts.name || 'octra workspace';
    const deployed = await AgentCloudClient.deployNew({
      rpcUrl, network,
      wallet,
      wasmPath,
      password,
      privacyClass,
      localVault: Boolean(opts['local-vault']),
      includeOwnerWrap: Boolean(opts['with-member-key']),
      name: cloudName,
      description: opts.desc || 'encrypted octra circle for intents, shared memory, handoffs, secrets, and multi-chain wallets',
      handle: opts.handle || 'owner',
      ownerLabel: opts.label || 'owner'
    });
    saveWorkspaceConfig({
      network,
      rpc_url: rpcUrl,
      circle_id: deployed.circle_id,
      privacy_class: deployed.privacy_class || privacyClass,
      ...(deployed.vault_v2 ? { vault_v2: deployed.vault_v2 } : {}),
      cloud_name: cloudName,
      handle: deployed.handle,
      owner: deployed.owner,
      deployed_at: new Date().toISOString(),
      setup_complete: false,
      pending_setup_circle: deployed.circle_id,
      pending_setup_network: network
    });
    await seedStarterContexts(deployed.client, {
      cloudName,
      handle: deployed.handle,
      networkId: network,
      rpcUrl,
      circleId: deployed.circle_id,
      owner: deployed.owner,
      privacyClass: deployed.privacy_class || privacyClass
    });
    let recoveryFile = '';
    if (opts['recovery-out']) {
      const rec = buildRecoveryRecord({
        network,
        circleId: deployed.circle_id,
        handle: deployed.handle,
        owner: deployed.owner,
        privacyClass: deployed.privacy_class || privacyClass,
        vaultV2: deployed.vault_v2 || ''
      });
      recoveryFile = writeRecoveryFile(opts['recovery-out'], rec);
    }
    if (opts.unlock) {
      await spawnUnlockDaemon(deployed.client, Number(opts.ttl || 1800));
    }
    printOut({
      ok: true,
      network,
      circle_id: deployed.circle_id,
      privacy_class: deployed.privacy_class || privacyClass,
      rpc_url: rpcUrl,
      owner: deployed.owner,
      handle: deployed.handle,
      ...(recoveryFile ? { recovery_file: recoveryFile } : {}),
      txs: deployed.txs
    }, true);
    return;
  }

  if (cmd === 'join') {
    const [{ AgentCloudClient }, { verifyRpcNetwork }, { readRecoveryFile, verifyRecoveryRestore }] = await Promise.all([
      load('client'), load('wizard'), load('recovery')
    ]);
    if (opts.recovery) {
      const recovery = readRecoveryFile(opts.recovery);
      const requestedNet = opts.mainnet ? 'mainnet' : (opts.devnet ? 'devnet' : (opts.network || ''));
      if (requestedNet && requestedNet !== recovery.network) {
        throw new Error(`recovery file is for ${recovery.network}, not ${requestedNet}`);
      }
      const net = resolveNetwork({ network: recovery.network, rpcUrl: opts.rpc || '' });
      await verifyRpcNetwork(new Rpc(net.rpc_url), net);
      const password = await resolvePassword(opts, 'workspace password: ');
      const verified = await verifyRecoveryRestore({ recovery, password, rpcUrl: net.rpc_url });
      const client = verified.client;
      saveWorkspaceConfig({
        network: net.id,
        rpc_url: net.rpc_url,
        circle_id: client.circleId,
        ...(client.privacyClass ? { privacy_class: client.privacyClass } : (recovery.privacy_class ? { privacy_class: recovery.privacy_class } : {})),
        ...(recovery.vault_v2 ? { vault_v2: recovery.vault_v2 } : {}),
        cloud_name: verified.status?.info?.name || '',
        handle: client.handle || recovery.handle,
        owner: verified.owner,
        joined_at: new Date().toISOString(),
        setup_complete: true
      });
      if (opts.unlock !== false) {
        await spawnUnlockDaemon(client, Number(opts.ttl || 1800));
      }
      printOut({
        ok: true,
        restored: true,
        network: net.id,
        circle_id: client.circleId,
        rpc_url: net.rpc_url,
        address: client.signer.address,
        handle: client.handle,
        cloud_name: verified.status?.info?.name || '',
        key_epoch: client.keyEpoch
      }, true);
      return;
    }
    const circleId = opts.circle || pos[1];
    if (!CIRCLE_RE.test(circleId || '')) throw new Error('valid --circle <oct...> or --recovery <file.octra.json> required');
    const { network, rpcUrl, net } = await resolveTarget(opts);
    await verifyRpcNetwork(new Rpc(rpcUrl), net);
    const handle = opts.handle || '';
    const wallet = loadWalletOpt(opts);
    const vaultV2 = opts.vault || '';
    const password = wallet && opts['no-password'] ? '' : await resolvePassword(opts, 'workspace password: ');
    const client = await AgentCloudClient.unlock({ rpcUrl, network, circleId, password, wallet, vaultV2, handle, ownerAddress: opts.owner || '' });
    const st = await client.getStatus();
    saveWorkspaceConfig({
      network,
      rpc_url: rpcUrl,
      circle_id: client.circleId,
      ...(client.privacyClass ? { privacy_class: client.privacyClass } : {}),
      ...(vaultV2 ? { vault_v2: vaultV2 } : {}),
      cloud_name: st.info?.name || '',
      handle: client.handle || handle,
      owner: st.meta.owner,
      joined_at: new Date().toISOString(),
      setup_complete: true
    });
    if (opts.unlock !== false) {
      await spawnUnlockDaemon(client, Number(opts.ttl || 1800));
    }
    printOut({
      ok: true,
      network,
      circle_id: client.circleId,
      rpc_url: rpcUrl,
      address: client.signer.address,
      handle: client.handle,
      cloud_name: st.info?.name || '',
      key_epoch: client.keyEpoch
    }, true);
    return;
  }

  if (cmd === 'recovery') {
    const [{ buildRecoveryRecord, defaultRecoveryPath, readRecoveryFile, verifyRecoveryRestore, writeRecoveryFile }, { verifyRpcNetwork }] = await Promise.all([
      load('recovery'), load('wizard')
    ]);
    const sub = pos[1] || 'export';
    if (sub === 'verify') {
      const filePath = pos[2] || opts.file || opts.recovery || '';
      if (!filePath) throw new Error('usage: octra recovery verify <file.octra.json>');
      const recovery = readRecoveryFile(filePath);
      const net = resolveNetwork({ network: recovery.network, rpcUrl: opts.rpc || '' });
      await verifyRpcNetwork(new Rpc(net.rpc_url), net);
      const password = await resolvePassword(opts, 'workspace password: ');
      const verified = await verifyRecoveryRestore({ recovery, password, rpcUrl: net.rpc_url });
      printOut({
        ok: true,
        verified: true,
        network: verified.network,
        circle_id: verified.circle_id,
        owner: verified.owner,
        handle: verified.handle,
        privacy_class: verified.privacy_class,
        key_epoch: verified.key_epoch
      }, true);
      return;
    }
    if (sub === 'export') {
      const { cfg, network, circleId, handle } = await resolveTarget(opts);
      const client = await getUnlockedClient(opts);
      let vaultV2 = (cfg.circle_id === client.circleId && cfg.vault_v2) ? cfg.vault_v2 : '';
      if (!vaultV2) {
        try {
          const v = await client.rpc.viewJson(client.circleId, 'get_vault', [client.handle || handle || 'owner'], client.signer);
          if (v?.exists && v.vault) vaultV2 = v.vault;
        } catch {}
      }
      if (!vaultV2 && client.password && client.signer?.privB64) {
        const { createVaultV2 } = await load('crypto');
        vaultV2 = createVaultV2({ address: client.signer.address, public_key: client.signer.pubB64, private_key: client.signer.privB64 }, client.password);
      }
      const priv = client.privacyClass || (cfg.circle_id === client.circleId ? cfg.privacy_class || '' : '') || (network === 'mainnet' ? 'public' : 'scoped');
      const rec = buildRecoveryRecord({
        network,
        circleId: client.circleId || circleId,
        handle: client.handle || handle || 'owner',
        owner: client.signer.address,
        privacyClass: priv,
        vaultV2
      });
      const outPath = writeRecoveryFile(opts.out || defaultRecoveryPath(network, rec.circle_id), rec);
      printOut({
        ok: true,
        file: outPath,
        network: rec.network,
        circle_id: rec.circle_id,
        handle: rec.handle,
        owner: rec.owner,
        privacy_class: rec.privacy_class,
        contains_password: false
      }, true);
      return;
    }
    throw new Error('usage: octra recovery <export [--out <path>] | verify <file.octra.json>>');
  }

  if (cmd === 'unlock') {
    const client = await getUnlockedClient(opts);
    const info = await spawnUnlockDaemon(client, Number(opts.ttl || 1800), activeSocketPath());
    printOut(info, true);
    return;
  }

  if (!cmd || cmd === 'shell') {
    const { cfg, network, rpcUrl, net, circleId } = await resolveTarget(opts);
    const cliVer = readVersion();
    if (!CIRCLE_RE.test(circleId)) {
      await runWizardAndShell(opts, { forceRepl, requireTty: false });
      return;
    }
    const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    let client;
    if (isInteractiveTty && !opts.wallet) {
      const [{ AgentCloudClient }, { promptUnlock, portalSelect, startInlineSpinner }, { screenActive }] =
        await Promise.all([load('client'), load('portal'), load('terminal')]);
      const supplied = (typeof opts.password === 'string' && opts.password) || process.env.OCTRA_PASSWORD || process.env.OCTRA_CLOUD_PASSWORD;
      const vaultV2 = opts.vault || (cfg.circle_id === circleId ? cfg.vault_v2 || '' : '');
      const workspace = cfg.circle_id === circleId ? cfg.cloud_name || cfg.handle || 'workspace' : opts.handle || 'workspace';
      while (!client) {
        const password = supplied || await promptUnlock({ version: cliVer, workspace, network, circleId, forceRepl });
        const spin = startInlineSpinner('unlocking workspace', { version: cliVer, network, title: workspace });
        try {
          client = await AgentCloudClient.unlock({ rpcUrl, network, circleId, password, vaultV2, handle: opts.handle || cfg.handle || '',
            ownerAddress: opts.owner || (circleId === cfg.circle_id ? cfg.owner : '') || '' });
        } catch (err) {
          spin.stop();
          if (supplied || !screenActive()) throw err;
          const action = await portalSelect({
            version: cliVer, network, title: 'could not unlock workspace', body: [err.message || 'check your password and connection.'],
            fields: [['workspace', workspace], ['circle ID', circleId]], escapeValue: 'exit', escapeLabel: 'exit',
            choices: [{ label: 'try again', value: 'retry' }, { label: 'exit', value: 'exit' }]
          });
          if (action === 'exit') return;
        } finally { spin.stop(); }
      }
    } else {
      client = await getUnlockedClient(opts);
    }
    const pendingCircle = cfg.pending_setup_circle || cfg.circle_id || '';
    const pendingNet = cfg.pending_setup_network || cfg.network || '';
    const matchesPending = cfg.setup_complete === false
      && pendingCircle === circleId
      && pendingCircle === client.circleId
      && (!pendingNet || pendingNet === network);
    if (matchesPending) {
      const { seedStarterContexts, verifyRpcNetwork } = await load('wizard');
      const rpcChanged = Boolean(opts.rpc || process.env.OCTRA_RPC || process.env.OCTRA_CLOUD_RPC) && rpcUrl !== (cfg.rpc_url || '');
      if (rpcChanged) {
        await verifyRpcNetwork(new Rpc(rpcUrl), net);
      }
      const { screenActive } = await load('terminal');
      const { portalSelect, startInlineSpinner } = await load('portal');
      const seed = screenActive() ? await portalSelect({
        title: 'resume starter notes?', version: cliVer, network,
        subtitle: 'your workspace is usable. saving missing notes may cost OCT.',
        body: ['up to 3 circle writes for the charter, decision log and agent playbook.'],
        fields: [['circle ID', circleId]], escapeValue: 'skip', escapeLabel: 'skip',
        choices: [{ value: 'skip', label: 'skip for now' }, { value: 'seed', label: 'save missing notes', review: true }]
      }) : 'seed';
      if (seed === 'seed') {
        const spin = screenActive() && startInlineSpinner('checking starter notes', { version: cliVer, network });
        try {
          await seedStarterContexts(client, {
            cloudName: cfg.cloud_name || 'my octra workspace',
            handle: cfg.handle || client.handle || 'owner',
            networkId: network,
            rpcUrl,
            circleId: client.circleId,
            owner: cfg.owner || client.signer?.address || '',
            privacyClass: cfg.privacy_class || client.privacyClass || '',
            onProgress: ({ index, total, slot }) => { if (spin) spin.update('[' + index + '/' + total + '] ' + slot); }
          });
        } finally { if (spin) spin.stop(); }
      }
    }
    let ownerToken = '';
    if (process.stdin.isTTY && process.stdout.isTTY && typeof client.exportSessionState === 'function') {
      const active = await pingSession();
      const sameWorkspace = Boolean(active && active.circle_id === client.circleId && active.address === client.signer.address && active.rpc_url === client.rpcUrl);
      if (active && !sameWorkspace) throw new Error('lock the other workspace first with octra lock');
      if (active?.session_protocol === 3) ownerToken = ownerSessionToken(client, active);
      else {
        ownerToken = crypto.randomBytes(24).toString('hex');
        const { screenActive } = await load('terminal');
        const spin = screenActive() && (await load('portal')).startInlineSpinner('opening local session', { version: cliVer, network });
        try { await spawnUnlockDaemon(client, Number(opts.ttl || 1800), getDefaultSock(), ownerToken); }
        finally { if (spin) spin.stop(); }
      }
    }
    await launchTui(opts, { client, version: cliVer, network, cfg, ownerToken, forceRepl });
    return;
  }

  const externalRpc = cmd === 'chain' || cmd === 'wallet' && ['new', 'import', 'add'].includes(pos[1]);
  const clientOpts = { ...opts, ...(externalRpc ? { rpc: undefined } : {}), ...(cmd === 'chain' ? { wallet: undefined } : {}) };
  const useDirect = Boolean(clientOpts.wallet || opts.password || process.env.OCTRA_PASSWORD || process.env.OCTRA_CLOUD_PASSWORD);
  const queueOperation = cmd === 'wallet' && ['proposals', 'approve', 'reject'].includes(pos[1]) ||
    cmd === 'do' && /^(?:approve|reject)\b/i.test(String(pos[1] || '').trim()) || Boolean(opts.propose);
  const activeSock = !useDirect || queueOperation ? await pingSession() : null;

  if (activeSock && cmd !== 'circle') {
    const { circleId, rpcUrl } = await resolveTarget(clientOpts);
    const endpointSelected = clientOpts.rpc || opts.mainnet || opts.devnet || opts.network || process.env.OCTRA_RPC || process.env.OCTRA_CLOUD_RPC;
    const circleSelected = cmd !== 'compute' && (opts.circle || process.env.OCTRA_CIRCLE || process.env.OCTRA_CLOUD_CIRCLE);
    if ((circleSelected && activeSock.circle_id !== circleId) || (endpointSelected && activeSock.rpc_url !== rpcUrl)) {
      throw new Error('agent session is open on a different circle or endpoint. run octra unlock for the intended workspace.');
    }
  }
  const isAgentSubprocess = Boolean(process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT || opts['as-agent']);
  if (activeSock && activeSock.session_protocol !== 3) throw new Error('an older session is running. run octra lock and reopen octra');
  let ownerToken = isAgentSubprocess ? '' : process.env.OCTRA_OWNER_TOKEN || '';
  const sharedOps = new Set([
    'ctx_list', 'ctx_get', 'ctx_put',
    'handoff_list', 'handoff_get', 'handoff_create', 'handoff_claim', 'handoff_note', 'handoff_status',
    'intent_run'
  ]);
  const ownerOps = new Set(['lock', 'circle_view', 'circle_info', 'workspace_record', 'ctx_raw',
    'member_list', 'member_add',
    'profile_update', 'sync_keys', 'secret_list', 'secret_get', 'secret_put', 'wallet_create', 'wallet_import',
    'cron_record_run', 'wallet_add_watch', 'wallet_approve', 'wallet_reject', 'compute_propose', 'withdraw', 'chat_clear', 'stealth_scan', 'encrypted_balance']);
  let direct;
  let directPending;
  const unlockDirect = promptLabel => (directPending ||= getUnlockedClient(clientOpts, promptLabel));
  const session = async (op, params = {}, onProgress) => {
    const wantsPrivateWrite = !isAgentSubprocess && !params.callerScope && process.stdin.isTTY && (
      (op === 'ctx_put' && (
        (Array.isArray(params.tags) ? params.tags : String(params.tags || '').split(',')).some(t => String(t || '').trim().toLowerCase() === 'local-only') ||
        (await load('client')).isReservedSystemSlot(params.slot)
      )) ||
      (op === 'handoff_create' && (Boolean(params.private) || String(params.toAgent || '').toLowerCase() === 'local'))
    );
    const attachOwner = !isAgentSubprocess && !params.callerScope && (
      ownerOps.has(op) || (op === 'chain_call' && params.rpcUrl) || wantsPrivateWrite || (sharedOps.has(op) && Boolean(ownerToken))
    );
    if (attachOwner && !ownerToken) {
      if (!process.stdin.isTTY && !useDirect) throw new Error('owner unlock required. use the interactive octra workspace');
      const promptLabel = op === 'wallet_reject' ? 'workspace password to dismiss request #' + params.id + ': ' : undefined;
      direct ||= await unlockDirect(promptLabel);
      ownerToken = ownerSessionToken(direct, activeSock);
    }
    try {
      return await sessionCall(op, {
        ...params,
        session_id: activeSock?.session_id,
        ...(isAgentSubprocess ? { callerScope: 'cloud' } : {}),
        ...(attachOwner ? { owner_token: ownerToken } : {})
      }, undefined, undefined, onProgress);
    } catch (err) {
      if (!attachOwner && !ownerToken && !isAgentSubprocess && !params.callerScope && process.stdin.isTTY &&
          (op === 'ctx_get' || op === 'handoff_get') && /marked local-only/i.test(String(err?.message || ''))) {
        direct ||= await unlockDirect();
        ownerToken = ownerSessionToken(direct, activeSock);
        return sessionCall(op, {
          ...params,
          session_id: activeSock?.session_id,
          owner_token: ownerToken
        }, undefined, undefined, onProgress);
      }
      throw err;
    }
  };
  const queued = async id => {
    const list = await session('wallet_proposals', { status: 'pending' });
    const p = list.proposals.find(p => p.id === id);
    if (!p) throw new Error('pending request not found. run octra wallet proposals.');
    return p;
  };
  const reviewQueued = async (id, { created = false } = {}) => {
    if (!opts.yes && !await confirmReview(await queued(id))) {
      if (created) {
        try { await session('wallet_reject', { id, reason: 'cancelled in CLI' }); }
        catch { throw new Error('not approved. could not dismiss request #' + id + '. check approvals (tab 7).'); }
      }
      throw new Error('cancelled');
    }
    return (await session('wallet_approve', { id })).proposal;
  };
  const callOp = async (op, params, fallbackFn) => {
    if (activeSock) return session(op, params);
    direct ||= await unlockDirect();
    return fallbackFn(direct);
  };

  if (prepared || ['records', 'checkout', 'push', 'capacity'].includes(cmd) || (['handoff', 'hf'].includes(cmd) && pos[1] === 'export')) {
    const [{ runRecordCommand }, { withSaveProgress }, { workspaceOperation }] = await Promise.all([
      load('records-command'), load('terminal'), load('workspace-ops')
    ]);
    const runWorkspace = async req => {
      if (isAgentSubprocess || opts['as-agent']) throw new Error('workspace files require a personal octra session');
      if (req.options?.expandOnce && activeSock) throw new Error('lock the current session before authorizing a paid expansion');
      if (!activeSock) direct ||= await unlockDirect();
      return withSaveProgress(report => activeSock ? session('workspace_record', req, report)
        : workspaceOperation(direct, req, report), Boolean(req.options?.confirm) && !opts.json);
    };
    if (await runRecordCommand(pos, opts, runWorkspace, prepared)) return;
  }

  const sessionWorkspace = async (scope = '') => {
    const call = (op, params) => session(op, scope ? { ...params, callerScope: scope } : params);
    const { network } = await resolveTarget(clientOpts);
    return {
      circleId: activeSock.circle_id,
      rpcUrl: activeSock.rpc_url,
      network,
      handle: activeSock.handle,
      signer: { address: activeSock.address },
      getContext: slot => call('ctx_get', { slot }),
      listContexts: params => call('ctx_list', params),
      putContext: params => call('ctx_put', params),
      getHandoff: hid => call('handoff_get', { hid, includeNotes: true }),
      listHandoffs: params => call('handoff_list', params),
      claimHandoff: (hid, params) => call('handoff_claim', { hid, ...params })
    };
  };
  const endpointTurn = async (custom, task, fallback = null) => {
    const [{ getAgentModel }, { parseLocalModelConfig, runLocalModelTurn }] = await Promise.all([load('models'), load('local-model')]);
    const config = custom ? {
      url: custom.url,
      model: getAgentModel(custom.id, { customAgents: [custom] }),
      label: custom.name,
      max_tool_rounds: 8
    } : parseLocalModelConfig(loadLocalConfig().local_model);
    if (!config) throw new Error('no local model configured (run "octra local set --model <name>" or "octra local detect")');
    const useSession = activeSock && !config.token_secret;
    const client = useSession ? await sessionWorkspace(custom ? 'cloud' : '') : fallback || await getUnlockedClient(opts);
    return runLocalModelTurn({
      config, client, promptLocalOnly: !custom && task.handoffId == null, ...task,
      ...(custom ? { agentId: custom.id, callerScope: 'cloud' } : {}),
      sessionSock: activeSock ? activeSocketPath() : null
    });
  };

  if (cmd === 'do' || cmd === 'intent') {
    const { executeIntent, signatureReview, tryParseIntent } = await load('intents');
    const text = (typeof opts.intent === 'string' && opts.intent) ? opts.intent : pos.slice(1).join(' ').trim();
    if (!text) {
      throw new Error('usage: octra do "<intent>" (e.g. octra do "send 2 oct to oct...", octra do "check balances", octra do "handoff to codex: ...")');
    }
    const agent = opts.agent || process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT || 'cli';
    const parsed = tryParseIntent(text);
    if (parsed?.action === 'approve_proposal' || parsed?.action === 'reject_proposal') {
      if (!activeSock || opts.propose) throw new Error('open approvals in an unlocked workspace to review requests');
      const proposal = parsed.action === 'approve_proposal' ? await reviewQueued(parsed.id) :
        (await session('wallet_reject', { id: parsed.id, reason: parsed.reason })).proposal;
      printOut({ ok: true, intent: parsed, proposal }, true);
      return;
    }
    if (opts.propose) {
      if (!activeSock) throw new Error('session daemon is locked (run "octra unlock" first to queue proposals)');
      const res = await session('intent_run', { intent: text, agent });
      printOut(res, true);
      return;
    }
    if (activeSock) {
      const res = await session('intent_run', { intent: text, agent });
      if (!res.requires_approval) {
        printOut(res, true);
        return;
      }
      const proposal = await reviewQueued(res.result.proposal_id, { created: true });
      printOut({ ok: true, intent: res.intent, proposal }, true);
      return;
    }
    const client = await getUnlockedClient(opts);
    const res = await executeIntent(client, text, { agent });
    if (!res.requires_approval) {
      printOut(res, true);
      return;
    }
    if (res.prepared) {
      if (!opts.yes && !await confirmReview({ kind: 'tx', ...res.prepared })) throw new Error('cancelled');
      const sent = await client.executePreparedWalletTx(res.prepared.wallet, res.prepared.prepared);
      printOut({ ok: true, intent: res.intent, result: sent }, true);
      return;
    }
    if (res.prepared_sign) {
      if (!opts.yes && !await confirmReview(await signatureReview(client, res.prepared_sign.name, res.prepared_sign.message))) throw new Error('cancelled');
      const sig = await client.signWalletMessage(res.prepared_sign.name, res.prepared_sign.message);
      printOut({ ok: true, intent: res.intent, result: sig }, true);
      return;
    }
    printOut(res, true);
    return;
  }

  if (cmd === 'status') {
    const { inspectAllAgentsAsync } = await load('agents');
    const st = await callOp('status', {}, (c) => c.getStatus());
    const subs = await inspectAllAgentsAsync();
    printOut({ ...st, session_daemon: Boolean(activeSock), subscriptions: subs }, true);
    return;
  }

  if (cmd === 'receive' || cmd === 'fund') {
    if (pos.length > 2) throw new Error('usage: octra receive [wallet]');
    if (pos[1]) {
      const [{ findWallet }, { explorerAddressUrl, normalizeChain }] = await Promise.all([load('intents'), load('wallets')]);
      const { primary_wallet, wallets } = await callOp('wallet_list', {}, c => c.listWallets());
      const w = findWallet([primary_wallet, ...wallets].filter(Boolean), pos[1]);
      if (!w || w.locked || !w.address) throw new Error('wallet "' + pos[1] + '" not found or unavailable');
      if (!w.is_primary) {
        const ch = normalizeChain(w.chain);
        printOut({ wallet: w.name, network: ch.id, unit: ch.unit, address: w.address, explorer: explorerAddressUrl(ch.id, w.address) }, true);
        return;
      }
    }
    const { network, net } = await resolveTarget(opts);
    const st = await callOp('status', {}, (c) => c.getStatus());
    const explorer = `${net.explorer_url}/address.html?addr=${st.address}`;
    printOut({
      network,
      address: st.address,
      balance: st.balance,
      circle_id: st.circle_id,
      explorer,
      ...(network === 'mainnet' ? { docs: NETWORKS.mainnet.docs } : { rpc_url: net.rpc_url })
    }, true);
    return;
  }

  if (cmd === 'clear') {
    const { markCliLocalClear } = await load('chat-sync');
    const { cfg, network, circleId } = await resolveTarget(opts);
    const owner = activeSock?.address || (cfg.circle_id === circleId ? cfg.owner || '' : '');
    if (circleId) {
      clearChatHistory(circleId);
      markCliLocalClear({ network, circleId, owner });
    }
    printOut({ ok: true, scope: 'device-local', cost_oct: '0', circle_id: circleId || null, note: 'local chat cleared (0 OCT). use "octra reset-devices" to write a cross-device circle reset marker.' }, true);
    return;
  }

  if (cmd === 'chat') {
    const { clearChatSyncLocalFiles, createChatSyncEngine, DEFAULT_CHAT_SYNC_CAP_OU, loadChatSyncPolicy, saveChatSyncPolicy } = await load('chat-sync');
    const sub = pos[1] || 'sync';
    if (sub !== 'sync') throw new Error('usage: octra chat sync [status|enable|pause|resume|off|memory-only|cap <oct>|now]');
    const action = (pos[2] || 'status').toLowerCase();
    const { cfg, network, circleId } = await resolveTarget(opts);
    if (!CIRCLE_RE.test(circleId)) {
      throw new Error('no circle configured (run "octra init" or "octra join --circle <oct...>")');
    }
    const owner = activeSock?.address || (cfg.circle_id === circleId ? cfg.owner || '' : '');
    const scope = { network, circleId, owner };
    let pol = loadChatSyncPolicy(scope);
    const parseCapOu = (val) => {
      const oct = Number(val);
      if (!Number.isFinite(oct) || oct < 0.001) throw new Error('cap must be at least 0.001 OCT');
      return Math.round(oct * 1000000);
    };

    if (action === 'status') {
      printOut({
        chat_sync: true,
        network,
        circle_id: circleId,
        mode: pol.mode,
        paused: pol.paused,
        pause_reason: pol.pause_reason || '',
        max_budget_ou: pol.max_budget_ou,
        spent_ou: pol.spent_ou,
        remaining_budget_ou: Math.max(0, pol.max_budget_ou - pol.spent_ou),
        consented_at: pol.consented_at
      }, true);
      return;
    }

    if (action === 'enable' || action === 'on') {
      const capOu = opts.cap != null ? parseCapOu(opts.cap) : (pol.max_budget_ou || DEFAULT_CHAT_SYNC_CAP_OU);
      if (!opts.yes) {
        if (!process.stdin.isTTY) {
          throw new Error('pass --yes to confirm encrypted onchain chat sync and spending cap');
        }
        const ans = (await requestAnswer({
          title: 'encrypted circle chat sync', word: 'yes', action: 'enable sync',
          body: [
            'future eligible messages are encrypted on this device before each onchain write. circle key holders can read synced messages.',
            'wallet and circle addresses, timing, fees and sizes stay public. providers see the messages sent to them.',
            '@local, local-only and /dir file turns stay on this device. keep credentials out of chat.',
            'old chat stays here. turn sync off to read it. each device has its own spending cap.'
          ],
          fields: [['per device', (capOu / 1e6).toFixed(6).replace(/\.?0+$/, '') + ' OCT (' + capOu + ' OU)']]
        })).trim().toLowerCase();
        if (ans !== 'y' && ans !== 'yes') {
          printOut({ ok: false, cancelled: true, mode: pol.mode }, true);
          return;
        }
      }
      pol.mode = 'sync';
      pol.consented_at = pol.consented_at || new Date().toISOString();
      pol.max_budget_ou = capOu;
      pol.paused = false;
      pol.pause_reason = '';
      pol = saveChatSyncPolicy(scope, pol);
      printOut({
        chat_sync: true,
        ok: true,
        mode: pol.mode,
        max_budget_ou: pol.max_budget_ou,
        spent_ou: pol.spent_ou,
        remaining_budget_ou: Math.max(0, pol.max_budget_ou - pol.spent_ou),
        note: 'sync enabled for new eligible turns. previous device chat stays local.'
      }, true);
      return;
    }

    if (action === 'pause') {
      pol.paused = true;
      pol.pause_reason = 'paused by user';
      pol = saveChatSyncPolicy(scope, pol);
      printOut({ chat_sync: true, ok: true, mode: pol.mode, paused: true }, true);
      return;
    }

    if (action === 'resume') {
      pol.paused = false;
      pol.pause_reason = '';
      pol = saveChatSyncPolicy(scope, pol);
      printOut({ chat_sync: true, ok: true, mode: pol.mode, paused: false, retry_unknown: Boolean(opts['retry-unknown']) }, true);
      return;
    }

    if (action === 'off' || action === 'device') {
      pol.mode = 'device';
      pol.paused = false;
      pol.pause_reason = '';
      pol = saveChatSyncPolicy(scope, pol);
      printOut({ chat_sync: true, ok: true, mode: pol.mode, note: 'chat stays on this device only (0 OCT).' }, true);
      return;
    }

    if (action === 'memory-only') {
      pol.mode = 'memory-only';
      pol.paused = false;
      pol.pause_reason = '';
      pol = saveChatSyncPolicy(scope, pol);
      clearChatHistory(circleId);
      clearChatSyncLocalFiles(scope);
      printOut({ chat_sync: true, ok: true, mode: pol.mode, note: 'memory-only chat enabled, local chat files removed.' }, true);
      return;
    }

    if (action === 'cap') {
      const val = pos[3] ?? opts.cap;
      if (!val) throw new Error('usage: octra chat sync cap <oct>');
      pol.max_budget_ou = parseCapOu(val);
      pol = saveChatSyncPolicy(scope, pol);
      printOut({
        chat_sync: true,
        ok: true,
        mode: pol.mode,
        max_budget_ou: pol.max_budget_ou,
        spent_ou: pol.spent_ou,
        remaining_budget_ou: Math.max(0, pol.max_budget_ou - pol.spent_ou)
      }, true);
      return;
    }

    if (action === 'now') {
      const client = await getUnlockedClient(opts);
      const engine = createChatSyncEngine({ client, network });
      try {
        if (opts['retry-unknown']) engine.resume({ retryUnknown: true });
        await engine.pull();
        const status = await engine.flush();
        printOut({ chat_sync: true, ok: true, ...status }, true);
      } finally {
        engine.stop();
      }
      return;
    }

    throw new Error(`unknown chat sync subcommand: ${action}`);
  }

  if (cmd === 'reset-devices') {
    const res = await callOp('chat_clear', { agent: opts.agent || 'owner' }, (c) => syncChatReset(c, { agent: opts.agent || 'owner' }));
    const circleId = activeSock?.circle_id || (await resolveTarget(opts)).circleId;
    if (circleId && !res?.checked) clearChatHistory(circleId);
    printOut(res, true);
    return;
  }

  if (cmd === 'resume') {
    const [{ resumeSummaryFields, summarizeResumeWork }, { inspectCustomAgent, loadCustomAgents }] = await Promise.all([
      load('resume'), load('custom-agents')
    ]);
    const readNote = slot => callOp('ctx_get', { slot }, c => c.getContext(slot));
    const query = { status: 'all', page: 1, limit: Number.MAX_SAFE_INTEGER };
    const [charter, decisions, hfRes] = await Promise.all([
      readNote('memory/charter'), readNote('memory/decisions'),
      callOp('handoff_list', query, c => c.listHandoffs(query))
    ]);
    const memory = [charter, decisions].filter(Boolean);
    const handoffs = hfRes?.handoffs || [];
    const details = new Map();
    const circleId = activeSock?.circle_id || (await resolveTarget(opts)).circleId;
    const reviews = circleId ? loadHandoffReviews(circleId) : {};
    const top = summarizeResumeWork({ handoffs, handoffReviews: reviews }).primaryJob?.raw;
    if (top && (top.notes || top.status === 'done')) {
      try {
        const full = await callOp('handoff_get', { hid: top.hid, includeNotes: true }, c => c.getHandoff(top.hid, true));
        if (full) details.set(top.hid, full);
      } catch {}
    }
    let approvals = [];
    if (activeSock) {
      try { approvals = (await session('wallet_proposals', { status: 'pending' })).proposals || []; } catch {}
    }
    const summary = summarizeResumeWork({
      memory,
      handoffs,
      details,
      approvals,
      handoffReviews: reviews,
      customAgents: loadCustomAgents().map(inspectCustomAgent)
    });
    if (opts.json || !process.stdout.isTTY) {
      printOut({
        charter: summary.charter,
        last_decision: summary.lastDecision,
        primary_job: summary.primaryJob ? { ...summary.primaryJob, raw: undefined } : null,
        open_jobs_count: summary.jobs.length,
        pending_approvals: summary.pendingApprovals.length
      }, true);
      return;
    }
    showTable('resume work', resumeSummaryFields(summary));
    return;
  }

  if (['encrypt', 'decrypt', 'stealth', 'claim'].includes(cmd)) {
    const { pvacRequirementMessage } = await load('octra-privacy');
    if (cmd === 'claim') {
      const res = await callOp('stealth_scan', { from_epoch: Number(opts['from-epoch'] || 0), limit: Number(opts.limit || 100) }, (c) => c.scanStealthOutputs({ fromEpoch: Number(opts['from-epoch'] || 0), limit: Number(opts.limit || 100) }));
      printOut({ ...res, note: res.claimable?.length ? pvacRequirementMessage('claim') : 'no unclaimed stealth outputs found' }, true);
      return;
    }
    const enc = await callOp('encrypted_balance', {}, (c) => c.getEncryptedBalance());
    const st = await callOp('status', {}, (c) => c.getStatus());
    printOut({
      op: cmd,
      address: st.address,
      public_balance: st.balance,
      ...enc,
      note: pvacRequirementMessage(cmd)
    }, true);
    return;
  }

  if (cmd === 'cron') {
    const [{ buildCloudRoutineGuide, checkLocalRunnerStatus, createRoutineRecord, formatCrontabLine, installLocalCrontab, loadRoutines, recordRoutineResult, ROUTINE_TEMPLATES, saveRoutines }, { defaultStateDir, writeAtomic }] = await Promise.all([
      load('routines'), load('rpc')
    ]);
    const cronStateFile = path.join(defaultStateDir(), 'cron-state.json');
    const readLocalCronState = () => {
      try {
        const d = JSON.parse(fs.readFileSync(cronStateFile, 'utf8'));
        return d && typeof d === 'object' && !Array.isArray(d) ? d : {};
      } catch { return {}; }
    };
    const saveLocalCronRun = (cid, jobId, status) => {
      const state = readLocalCronState();
      state[`${cid}:${jobId}`] = { last_run: new Date().toISOString(), last_status: status };
      writeAtomic(cronStateFile, JSON.stringify(state, null, 2));
    };
    const sub = pos[1] || 'ls';
    const client = activeSock ? await sessionWorkspace() : await getUnlockedClient(opts);
    const { routines, rev } = await loadRoutines(client);
    const localCron = readLocalCronState();
    const mergedRoutines = routines.map(r => {
      const loc = localCron[`${client.circleId}:${r.id}`];
      if (!loc?.last_run) return r;
      if (!r.last_run || loc.last_run > r.last_run) return { ...r, last_run: loc.last_run, last_status: loc.last_status };
      return r;
    });
    if (sub === 'ls' || sub === 'list') {
      const runnerStatus = checkLocalRunnerStatus(mergedRoutines);
      printOut({
        count: mergedRoutines.length,
        runner_status: runnerStatus,
        routines: mergedRoutines,
        templates: ROUTINE_TEMPLATES.map(t => ({ id: t.id, name: t.name, schedule: t.schedule }))
      }, true);
      return;
    }
    if (sub === 'add') {
      const tpl = opts.template ? ROUTINE_TEMPLATES.find(t => t.id === opts.template) : null;
      const rec = createRoutineRecord({
        name: opts.name || tpl?.name || pos[2] || '',
        schedule: opts.schedule || tpl?.schedule || '*/15 * * * *',
        agent: opts.agent || 'codex',
        task: opts.task || opts.prompt || tpl?.task || pos.slice(3).join(' ')
      });
      const next = [...routines, rec];
      const saved = await saveRoutines(client, next, rev, opts.handle || client.handle || 'owner');
      printOut({ ok: true, routine: rec, tx_hash: saved.tx_hash }, true);
      return;
    }
    if (sub === 'rm' || sub === 'remove' || sub === 'delete') {
      const id = pos[2];
      if (!id) throw new Error('usage: octra cron rm <routine_id>');
      const next = routines.filter(r => r.id !== id);
      if (next.length === routines.length) throw new Error(`routine "${id}" not found`);
      const saved = await saveRoutines(client, next, rev, opts.handle || client.handle || 'owner');
      printOut({ ok: true, removed: id, tx_hash: saved.tx_hash }, true);
      return;
    }
    if (sub === 'install') {
      const active = routines.filter(r => r.enabled);
      const previewLines = active.map(r => formatCrontabLine(r, { cliPath: __file }));
      if (!opts.yes) {
        if (!process.stdin.isTTY) throw new Error('non-interactive crontab install requires an explicit --yes');
        const answer = await requestAnswer({
          title: 'review scheduled routines', action: 'install crontab',
          body: previewLines.length ? previewLines : ['this removes all existing octra routine entries.']
        });
        if (answer.trim().toUpperCase() !== 'YES') throw new Error('cancelled');
      }
      const res = installLocalCrontab(routines, { cliPath: __file });
      printOut({ ok: true, ...res }, true);
      return;
    }
    if (sub === 'export' || sub === 'guide') {
      const id = pos[2];
      const target = id ? routines.find(r => r.id === id) : routines[0];
      if (!target) throw new Error(id ? `routine "${id}" not found` : 'no routines configured yet');
      const text = buildCloudRoutineGuide(target, { circleId: client.circleId, network: client.network });
      if (opts.json) printOut({ routine: target, guide: text }, true);
      else console.log(text);
      return;
    }
    if (sub === 'run') {
      const [{ loadCustomAgents }, { launchAgent }, { normalizeFolderGrant }] = await Promise.all([
        load('custom-agents'), load('agents'), load('access')
      ]);
      const id = pos[2];
      const job = id ? routines.find(r => r.id === id) : routines[0];
      if (!job) throw new Error(id ? `routine "${id}" not found` : 'no routines configured yet');
      if (!job.enabled) {
        printOut({ ok: true, routine: job.id, skipped: 'paused' }, true);
        return;
      }
      const prompt = '[routine: ' + job.name + '] ' + job.task;
      const custom = loadCustomAgents().find(c => c.id === job.agent && c.type === 'openai');
      let res, warning;
      const folderGrant = opts.dir ? normalizeFolderGrant({ path: opts.dir, mode: opts['dir-mode'] || 'read', turns: 1, agent: job.agent }) : null;
      try {
        res = job.agent === 'local' || custom
          ? await endpointTurn(custom, { prompt, promptLocalOnly: false }, activeSock ? null : client)
          : await launchAgent(job.agent, { client: activeSock ? null : client, sessionSock: activeSock ? activeSocketPath() : null,
              prompt, printMode: true, folderGrant, allowUnrestricted: Boolean(opts['allow-local-tools']), cloudCliPath: __file });
      } finally {
        try {
          const runStatus = res && !res.code ? 'ok' : 'error';
          if (activeSock) {
            if (ownerToken) {
              await session('cron_record_run', { job, status: runStatus, agent: client.handle || 'owner' });
            } else {
              saveLocalCronRun(client.circleId, job.id, runStatus);
            }
          } else {
            await recordRoutineResult(client, job, runStatus, client.handle || 'owner');
          }
        } catch (err) {
          warning = 'run status was not saved. ' + err.message;
          if (!opts.json || !res) console.error(warning);
        }
      }
      if (opts.json) printOut({ ok: !res.code, routine: job.id, ...res, warning }, true);
      else console.log(res.stdout || res.stderr || '');
      if (res.code) process.exitCode = res.code;
      return;
    }
    throw new Error('usage: octra cron <ls|add|run|rm|install|export>');
  }

  if (cmd === 'balance') {
    const bal = await callOp('balance', {}, (c) => c.signer.balance());
    printOut(bal, true);
    return;
  }

  if (cmd === 'withdraw') {
    const to = pos[1];
    if (!to || (!opts.amount && !opts['amount-raw'])) {
      throw new Error('usage: octra withdraw <oct_addr> --amount <oct>');
    }
    const isRaw = opts['amount-raw'] !== undefined;
    const amt = isRaw ? opts['amount-raw'] : opts.amount;
    if (!opts.yes) {
      const primary = (await callOp('wallet_list', {}, c => c.listWallets())).primary_wallet;
      if (!await confirmReview({ kind: 'tx', wallet: 'octra', chain: primary.chain, address: primary.address,
        prepared: { to, amount: String(amt), unit: isRaw ? 'raw OCT units' : 'OCT', family: 'octra' } })) throw new Error('cancelled');
    }
    const res = await callOp('withdraw', { to, amount: amt, isRaw }, (c) => c.withdrawOct(to, amt, isRaw));
    printOut(res, true);
    return;
  }

  if (cmd === 'playbook') {
    const { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } = await load('playbook');
    const sub = pos[1] || 'show';
    const { cfg, network, rpcUrl, circleId, handle } = await resolveTarget(opts);
    const sameCircle = cfg.circle_id === circleId;
    let privacyClass = sameCircle ? (cfg.privacy_class || '') : '';
    if (!privacyClass && CIRCLE_RE.test(circleId || '')) {
      try {
        const info = activeSock && activeSock.rpc_url === rpcUrl
          ? await session('circle_info', { circleId })
          : await new Rpc(rpcUrl).circleInfo(circleId);
        if (info?.privacy_class) privacyClass = normalizePrivacyClass(info.privacy_class);
      } catch {}
    }
    const buildBody = (mode) => buildAgentsPlaybook({
      cloudName: (sameCircle ? cfg.cloud_name : '') || 'my octra workspace',
      networkId: network,
      rpcUrl,
      circleId,
      handle: handle || 'owner',
      owner: sameCircle ? cfg.owner || '' : '',
      privacyClass: mode
    });
    if (sub === 'show' || sub === 'print') {
      const body = buildBody(privacyClass);
      if (opts.json) printOut({ slot: AGENTS_PLAYBOOK_SLOT, body }, true);
      else console.log(body);
      return;
    }
    if (sub === 'sync' || sub === 'install' || sub === 'init') {
      const makeParams = (mode) => ({
        slot: AGENTS_PLAYBOOK_SLOT,
        title: 'agents.md workspace playbook',
        summary: 'shared octra, circle, explorer, handoff, approval, and terminal chat guide for all agents',
        body: buildBody(mode),
        tags: ['agents', 'playbook', 'pinned'],
        agent: opts.agent || handle || 'owner',
        pin: true
      });
      const res = await callOp(
        'ctx_put',
        makeParams(privacyClass),
        (c) => c.putContext(makeParams(privacyClass || c.privacyClass || ''))
      );
      printOut(res, true);
      return;
    }
    throw new Error(`unknown playbook subcommand: ${sub} (use show or sync)`);
  }

  if (cmd === 'ctx') {
    const { isChatSyncSlot, LOCAL_ONLY_TAG } = await load('client');
    const sub = pos[1] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const res = await callOp('ctx_list', { page: Number(opts.page || 1), limit: Number(opts.limit || 25), includeArchived: Boolean(opts.all) }, (c) =>
        c.listContexts({ page: Number(opts.page || 1), limit: Number(opts.limit || 25), includeArchived: Boolean(opts.all) })
      );
      printOut(res, true);
      return;
    }
    if (sub === 'get' || sub === 'show') {
      const slot = pos[2];
      if (!slot) throw new Error('usage: octra ctx get <slot|cid>');
      if (isChatSyncSlot(slot)) throw new Error('chat sync slots are managed by /chat sync');
      const res = await callOp('ctx_get', { slot }, (c) => c.getContext(slot));
      if (!res) { printOut(null, true); process.exitCode = 1; return; }
      if (isChatSyncSlot(res.slot)) throw new Error('chat sync slots are managed by /chat sync');
      if (opts.raw) { process.stdout.write(res.body + '\n'); return; }
      printOut(res, true);
      return;
    }
    if (sub === 'put') {
      const slot = pos[2];
      if (!slot) throw new Error('usage: octra ctx put <slot> (--body "..." | --file <path>)');
      if (isChatSyncSlot(slot)) throw new Error('chat sync slots are managed by /chat sync');
      const body = opts.file ? fs.readFileSync(opts.file, 'utf8') : (opts.body ?? '');
      if (!body) throw new Error('provide --body "..." or --file <path>');
      const rawTags = opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [];
      if (opts.private && !rawTags.includes(LOCAL_ONLY_TAG)) rawTags.push(LOCAL_ONLY_TAG);
      const params = {
        slot,
        title: opts.title || '',
        summary: opts.summary || '',
        body,
        tags: rawTags,
        agent: opts.agent || process.env.OCTRA_CLOUD_AGENT || 'cli',
        expectedRev: opts.rev !== undefined ? Number(opts.rev) : null,
        pin: Boolean(opts.pin),
        archive: Boolean(opts.archive)
      };
      const res = await callOp('ctx_put', params, (c) => c.putContext(params));
      printOut(res, true);
      return;
    }
    if (sub === 'rm' || sub === 'archive') {
      const slot = pos[2];
      if (isChatSyncSlot(slot)) throw new Error('chat sync slots are managed by /chat sync');
      const cur = await callOp('ctx_get', { slot }, (c) => c.getContext(slot));
      if (!cur) throw new Error(`context "${slot}" not found`);
      if (isChatSyncSlot(cur.slot)) throw new Error('chat sync slots are managed by /chat sync');
      const params = { slot: cur.slot, title: cur.title, body: cur.body, archive: true, expectedRev: cur.rev, agent: opts.agent || 'cli' };
      const res = await callOp('ctx_put', params, (c) => c.putContext(params));
      printOut(res, true);
      return;
    }
    throw new Error(`unknown ctx subcommand: ${sub}`);
  }

  if (cmd === 'handoff' || cmd === 'hf') {
    const sub = pos[1] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const params = { status: opts.status || pos[2] || 'all', toAgent: opts.to || '', page: Number(opts.page || 1), limit: Number(opts.limit || 25) };
      const res = await callOp('handoff_list', params, (c) => c.listHandoffs(params));
      printOut(res, true);
      return;
    }
    if (sub === 'show' || sub === 'get') {
      const hid = Number(pos[2]);
      if (!hid) throw new Error('usage: octra handoff show <hid>');
      const res = await callOp('handoff_get', { hid, includeNotes: true }, (c) => c.getHandoff(hid, true));
      printOut(res, true);
      return;
    }
    if (sub === 'new' || sub === 'create') {
      const params = {
        fromAgent: opts.from || process.env.OCTRA_CLOUD_AGENT || 'cli',
        toAgent: opts.to || 'any',
        title: opts.title || pos.slice(2).join(' '),
        summary: opts.summary || '',
        body: opts.file ? fs.readFileSync(opts.file, 'utf8') : (opts.body || ''),
        nextSteps: opts.next ? String(opts.next).split('|').map((s) => s.trim()).filter(Boolean) : [],
        refs: opts.refs ? String(opts.refs).split(',').map((s) => s.trim()).filter(Boolean) : [],
        ctxSlot: opts.ctx || '',
        priority: opts.priority || 'normal',
        isPrivate: Boolean(opts.private)
      };
      const res = await callOp('handoff_create', params, (c) => c.createHandoff(params));
      printOut(res, true);
      return;
    }
    if (sub === 'claim') {
      const hid = Number(pos[2]);
      const params = { hid, lease: Number(opts.lease || 300), agent: opts.agent || process.env.OCTRA_CLOUD_AGENT || 'cli', note: opts.note || '' };
      const res = await callOp('handoff_claim', params, (c) => c.claimHandoff(hid, params));
      printOut(res, true);
      return;
    }
    if (sub === 'note') {
      const hid = Number(pos[2]);
      const params = { hid, agent: opts.agent || process.env.OCTRA_CLOUD_AGENT || 'cli', body: opts.body || pos.slice(3).join(' '), refs: opts.refs ? String(opts.refs).split(',') : [] };
      const res = await callOp('handoff_note', params, (c) => c.addHandoffNote(hid, params));
      printOut(res, true);
      return;
    }
    if (sub === 'done' || sub === 'release' || sub === 'cancel') {
      const hid = Number(pos[2]);
      const statusName = sub === 'cancel' ? 'cancelled' : sub;
      const params = {
        hid,
        status: statusName,
        agent: opts.agent || process.env.OCTRA_CLOUD_AGENT || 'cli',
        summary: opts.summary || pos.slice(3).join(' '),
        body: opts.body || '',
        refs: opts.refs ? String(opts.refs).split(',') : []
      };
      const res = await callOp('handoff_status', params, (c) => c.updateHandoffStatus(hid, statusName, params));
      printOut(res, true);
      return;
    }
    throw new Error(`unknown handoff subcommand: ${sub}`);
  }

  if (cmd === 'secret' || cmd === 'sec') {
    const sub = pos[1] || 'ls';
    if (sub === 'ls' || sub === 'list') {
      const params = { kind: opts.kind || 'all', includeArchived: Boolean(opts.all), page: Number(opts.page || 1), limit: Number(opts.limit || 30) };
      const res = await callOp('secret_list', params, (c) => c.listSecrets(params));
      printOut(res, true);
      return;
    }
    if (sub === 'set' || sub === 'put') {
      const name = pos[2];
      if (!name) throw new Error('usage: octra secret set <name> [--kind secret|env|ssh_key] [--policy owner-only|env-only|agent-readable] [--value "..." | --file <path>]');
      let value = '';
      let envObj = null;
      if (opts.file) {
        value = fs.readFileSync(opts.file, 'utf8');
      } else if (opts.value !== undefined) {
        value = String(opts.value);
      } else {
        value = await commandSecret(`secret value for "${name}": `);
      }
      if (opts.kind === 'env') envObj = (await load('workspace')).parseEnvValues(value);
      const params = {
        name,
        kind: opts.kind || 'secret',
        policy: opts.policy || 'owner-only',
        value,
        env: envObj,
        description: opts.desc || '',
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [],
        expectedRev: opts.rev !== undefined ? Number(opts.rev) : null
      };
      const res = await callOp('secret_put', params, (c) => c.putSecret(params));
      printOut(res, true);
      return;
    }
    if (sub === 'get' || sub === 'show') {
      const name = pos[2];
      if (!name) throw new Error('usage: octra secret get <name>');
      if (opts['legacy-recovery']) {
        if (isAgentSubprocess || !process.stdin.isTTY || !process.stdout.isTTY || opts.raw || opts.json) {
          throw new Error('legacy recovery requires an interactive owner terminal');
        }
        const cli = await getUnlockedClient(opts);
        const answer = await requestAnswer({
          title: 'recover a legacy entry', action: 'reveal this record here', word: 'RECOVER',
          body: ['use a private terminal. inspect this entry and save it again in the owner vault format.'],
          fields: [['record', name]]
        });
        if (answer !== 'RECOVER') throw new Error('cancelled');
        const legacy = await cli.recoverLegacySecret(name);
        if (!legacy) throw new Error('unavailable record. check its name or numeric ID');
        if (prompts) {
          prompts.spinner?.stop();
          const { portalSelect } = await load('portal');
          await portalSelect({ title: 'legacy entry', version: readVersion(), body: [JSON.stringify(legacy, null, 2)],
            choices: [{ label: 'hide and exit', value: 'exit' }], escapeLabel: 'hide', escapeValue: 'exit' });
        } else console.log(JSON.stringify(legacy, null, 2));
        return;
      }
      const callerRole = isAgentSubprocess ? 'agent' : 'owner';
      const res = await callOp('secret_get', { name, callerRole }, (c) => c.getSecret(name, { callerRole }));
      if (!res) { printOut(null, true); process.exitCode = 1; return; }
      if (opts.raw) { process.stdout.write(res.value + '\n'); return; }
      printOut(res, true);
      return;
    }
    if (sub === 'rm' || sub === 'archive') {
      const name = pos[2];
      const cur = await callOp('secret_get', { name, callerRole: 'owner' }, (c) => c.getSecret(name, { callerRole: 'owner' }));
      if (!cur) throw new Error(`secret "${name}" not found`);
      const params = {
        name: cur.name,
        kind: cur.kind,
        policy: cur.policy,
        value: '',
        chain: cur.chain,
        address: cur.address,
        rpcUrl: cur.rpc_url,
        archive: true,
        expectedRev: cur.rev
      };
      const res = await callOp('secret_put', params, (c) => c.putSecret(params));
      printOut(res, true);
      return;
    }
    throw new Error(`unknown secret subcommand: ${sub}`);
  }

  if (cmd === 'exec') {
    const names = String(opts.secret || '').split(',').map((s) => s.trim()).filter(Boolean);
    const execArgs = passthrough.length ? passthrough : pos.slice(1);
    if (!names.length || !execArgs.length) {
      throw new Error('usage: octra exec --secret <name1,name2> -- <command...>');
    }
    if (isAgentSubprocess) throw new Error('exec requires the owner');
    const injected = childEnvironment();
    for (const name of names) {
      const sec = await callOp('secret_get', { name, callerRole: 'env' }, c => c.getSecret(name, { callerRole: 'env' }));
      addSecretEnvironment(injected, sec);
    }
    const code = await new Promise((resolve, reject) => {
      const child = spawn(execArgs[0], execArgs.slice(1), { stdio: 'inherit', env: injected });
      child.on('error', reject);
      child.on('exit', (c) => resolve(c ?? 0));
    });
    if (code !== 0) process.exitCode = code;
    return;
  }

  if (cmd === 'wallet') {
    const sub = pos[1] || 'ls';
    const walletMeta = (chain) => ({
      rpcUrl: opts.rpc || '',
      description: opts.desc || '',
      tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [chain],
      overwrite: Boolean(opts.force)
    });
    if (sub === 'ls' || sub === 'list') {
      const res = await callOp('wallet_list', {}, (c) => c.listWallets());
      printOut(res, true);
      return;
    }
    if (sub === 'new') {
      const name = pos[2];
      const chain = opts.chain || 'octra';
      if (!name) throw new Error('usage: octra wallet new <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet> [--desc "..."] [--force]');
      const params = { name, chain, ...walletMeta(chain) };
      const res = await callOp('wallet_create', params, (c) => c.createWallet(params));
      printOut(res, true);
      return;
    }
    if (sub === 'import') {
      const name = pos[2];
      if (!name || !opts.chain) {
        throw new Error('usage: octra wallet import <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet> [--key "..." | --file <path>] [--rpc <url>] [--force]');
      }
      let secretInput = '';
      if (opts.file) secretInput = fs.readFileSync(opts.file, 'utf8').trim();
      else if (opts.key !== undefined && opts.key !== true) secretInput = String(opts.key);
      else secretInput = await commandSecret(`private key / keypair for ${opts.chain} wallet "${name}": `);
      const params = { name, chain: opts.chain, secretInput, ...walletMeta(opts.chain) };
      const res = await callOp('wallet_import', params, (c) => c.importWallet(params));
      printOut(res, true);
      return;
    }
    if (sub === 'add') {
      const name = pos[2];
      if (!name || !opts.chain || !opts.address) {
        throw new Error('usage: octra wallet add <name> --chain <evm|base|arbitrum|sepolia|solana|btc|octra> --address <addr> [--rpc <url>] [--force]');
      }
      if (opts.key !== undefined && opts.key !== true && !opts['watch-only']) {
        const params = { name, chain: opts.chain, secretInput: String(opts.key), ...walletMeta(opts.chain) };
        const res = await callOp('wallet_import', params, (c) => c.importWallet(params));
        printOut(res, true);
        return;
      }
      const params = { name, chain: opts.chain, address: opts.address, ...walletMeta(opts.chain) };
      const res = await callOp('wallet_add_watch', params, (c) => c.addWatchWallet(params));
      printOut(res, true);
      return;
    }
    if (sub === 'balance' || sub === 'bal') {
      const name = pos[2];
      if (!name) throw new Error('usage: octra wallet balance <octra|name>');
      const res = await callOp('wallet_balance', { name }, (c) => c.getWalletBalance(name));
      printOut(res, true);
      return;
    }
    if (sub === 'tokens') {
      const name = pos[2];
      if (!name) throw new Error('usage: octra wallet tokens <name> [--tokens 0x...,0x...]');
      const tokens = opts.tokens ? String(opts.tokens).split(',').map((s) => s.trim()).filter(Boolean) : [];
      const res = await callOp('wallet_tokens', { name, tokens }, (c) => c.getWalletTokens(name, tokens));
      printOut(res, true);
      return;
    }
    if (sub === 'history' || sub === 'txs') {
      const name = pos[2] || 'octra';
      const limit = Number(opts.limit || 10);
      const res = await callOp('wallet_history', { name, limit }, (c) => c.getWalletHistory(name, { limit }));
      printOut(res, true);
      return;
    }
    if (sub === 'proposals' || sub === 'approvals') {
      if (!activeSock) throw new Error('session daemon is locked (proposals live in the unlocked RAM daemon)');
      const res = await session('wallet_proposals', { status: opts.status || 'all' });
      printOut(res, true);
      return;
    }
    if (sub === 'approve') {
      const id = Number(pos[2]);
      if (!id) throw new Error('usage: octra wallet approve <proposal_id>');
      if (!activeSock) throw new Error('session daemon is locked (run "octra unlock" first)');
      if (!opts.yes && !await confirmReview(await queued(id))) throw new Error('cancelled');
      const res = await session('wallet_approve', { id });
      printOut(res, true);
      return;
    }
    if (sub === 'reject') {
      const id = Number(pos[2]);
      if (!id) throw new Error('usage: octra wallet reject <proposal_id> [--reason "..."]');
      if (!activeSock) throw new Error('session daemon is locked (run "octra unlock" first)');
      const res = await session('wallet_reject', { id, reason: opts.reason || 'rejected by owner' });
      printOut(res, true);
      return;
    }
    if (sub === 'send') {
      const name = pos[2];
      if (!name || (!opts['tx-b64'] && !opts.method && (!opts.to || !opts.amount)) || (opts.method && !opts.to)) {
        throw new Error('usage: octra wallet send <name|octra> --to <addr|name> [--amount <amt>] [--method <m> --params \'[...]\'] [--data 0x...] [--yes]');
      }
      const callParams = opts.params ? JSON.parse(opts.params) : [];
      const request = {
        name,
        to: opts.to || '',
        amount: opts.amount || '',
        data: opts.data || '0x',
        txB64: opts['tx-b64'] || '',
        method: opts.method || '',
        params: Array.isArray(callParams) ? callParams : [callParams]
      };
      if (activeSock) {
        const pending = await session('wallet_propose_tx', { ...request, agent: 'cli' });
        if (opts.propose) return printOut(pending, true);
        const proposal = await reviewQueued(pending.proposal_id, { created: true });
        return printOut(proposal.result, true);
      }
      if (opts.propose) throw new Error('run octra unlock before queuing a request');
      const client = await getUnlockedClient(opts);
      const prep = await client.prepareWalletTx(request);
      if (!opts.yes && !await confirmReview({ kind: 'tx', ...prep })) throw new Error('cancelled');
      const res = await client.executePreparedWalletTx(prep.wallet, prep.prepared);
      printOut(res, true);
      return;
    }
    if (sub === 'sign') {
      const name = pos[2];
      const message = opts.message || pos.slice(3).join(' ');
      if (!name || !message) throw new Error('usage: octra wallet sign <octra|name> --message "..."');
      if (activeSock && (process.stdin.isTTY || opts.propose || opts.yes)) {
        const pending = await session('wallet_propose_sign', { name, message, agent: 'cli' });
        if (opts.propose) return printOut(pending, true);
        const proposal = await reviewQueued(pending.proposal_id, { created: true });
        return printOut(proposal.result, true);
      }
      if (opts.propose) throw new Error('run octra unlock before queuing a request');
      const client = await getUnlockedClient(opts);
      const { signatureReview } = await load('intents');
      if (!opts.yes && !await confirmReview(await signatureReview(client, name, message))) throw new Error('cancelled');
      const res = await client.signWalletMessage(name, message);
      printOut(res, true);
      return;
    }
    throw new Error(`unknown wallet subcommand: ${sub}`);
  }

  if (cmd === 'circle') {
    const sub = pos[1];
    const targetCircle = pos[2] || opts.circle || '';
    if (!CIRCLE_RE.test(targetCircle)) {
      throw new Error('usage: octra circle <info|view|call> <circle_id> [method] [--params \'[...]\']');
    }
    const { cfg, rpcUrl } = await resolveTarget(opts);
    const circleRead = async (sessionOp, sessionParams, rpcCall) => {
      const rpc = new Rpc(rpcUrl);
      try {
        return await rpcCall(rpc, null);
      } catch (plainErr) {
        if (activeSock && activeSock.rpc_url === rpcUrl) return session(sessionOp, sessionParams);
        const wallet = loadWalletOpt(opts);
        if (wallet) return rpcCall(rpc, new Signer(rpc, wallet));
        const hasCred = Boolean(
          opts.password || process.env.OCTRA_PASSWORD || process.env.OCTRA_CLOUD_PASSWORD ||
          (cfg.circle_id && (cfg.circle_id === targetCircle || opts.vault))
        );
        if (hasCred) {
          const client = await getUnlockedClient({ ...opts, circle: opts.circle || cfg.circle_id || targetCircle });
          return rpcCall(client.rpc, client.signer);
        }
        throw new Error(`${plainErr.message} (for private scoped circles, run "octra unlock" or pass --wallet / workspace password)`);
      }
    };
    if (sub === 'info') {
      const res = await circleRead('circle_info', { circleId: targetCircle }, (rpc, signer) => rpc.circleInfo(targetCircle, signer));
      printOut(res, true);
      return;
    }
    if (sub === 'view') {
      const method = pos[3] || opts.method;
      if (!method) throw new Error('usage: octra circle view <circle_id> <method> [--params \'[...]\']');
      const params = opts.params ? JSON.parse(opts.params) : [];
      const args = Array.isArray(params) ? params : [params];
      const res = await circleRead('circle_view', { circleId: targetCircle, method, params: args }, (rpc, signer) => rpc.viewJson(targetCircle, method, args, signer));
      printOut(res, true);
      return;
    }
    if (sub === 'call') {
      const method = pos[3] || opts.method;
      if (!method) throw new Error('usage: octra circle call <circle_id> <method> [--params \'[...]\']');
      const params = opts.params ? JSON.parse(opts.params) : [];
      const client = await getUnlockedClient(opts);
      const args = Array.isArray(params) ? params : [params];
      if (!opts.yes) {
        const prep = await client.prepareWalletTx({ name: 'octra', to: targetCircle, method, params: args });
        if (!await confirmReview({ kind: 'tx', ...prep })) throw new Error('cancelled');
      }
      const res = await client.signer.circleCall(targetCircle, method, args);
      printOut(res, true);
      return;
    }
    throw new Error(`unknown circle subcommand: ${sub}`);
  }

  if (cmd === 'compute') {
    const [{ buildModelPromptParams, parseComputeModelConfig, validateComputeSpec }, { startInlineSpinner }] = await Promise.all([
      load('compute'), load('portal')
    ]);
    const savedModel = parseComputeModelConfig(loadLocalConfig().compute_model);
    const firstArg = pos[1] || '';
    const hasCirclePos = CIRCLE_RE.test(firstArg);
    const circleId = opts.circle || (hasCirclePos ? firstArg : savedModel?.circle_id || '');
    const methodName = opts.method || (hasCirclePos ? pos[2] : '') || savedModel?.method_name || '';
    const promptText = typeof opts.prompt === 'string'
      ? opts.prompt
      : (!hasCirclePos && pos.length > 1 ? pos.slice(1).join(' ') : '');
    let paramsJson;
    if (typeof opts.params === 'string') {
      JSON.parse(opts.params);
      paramsJson = opts.params;
    } else if (promptText) {
      paramsJson = buildModelPromptParams(promptText, savedModel?.params_template || '');
    } else {
      paramsJson = '[]';
    }
    if (!circleId || !methodName) {
      throw new Error(
        'usage: octra compute <circle_id> <method> --graph-root <hex> --model-root <hex> --program-root <hex> --executor-root <hex> [--params \'[...]\'] [--unit-price 1] [--fee-cap 2000000000] [--yes] (or configure a default via "octra model set ...")'
      );
    }
    const spec = validateComputeSpec({
      circle_id: circleId,
      method_name: methodName,
      params_json: paramsJson,
      graph_root: opts['graph-root'] || savedModel?.graph_root || '',
      model_root: opts['model-root'] || savedModel?.model_root || '',
      program_root: opts['program-root'] || savedModel?.program_root || '',
      executor_root: opts['executor-root'] || savedModel?.executor_root || '',
      unit_price: opts['unit-price'] ?? savedModel?.unit_price,
      fee_cap: opts['fee-cap'] ?? savedModel?.fee_cap,
      fuel_limit: opts['fuel-limit'] ?? savedModel?.fuel_limit,
      guest_bytes: opts['guest-bytes'] ?? savedModel?.guest_bytes,
      memory_bytes: opts['memory-bytes'] ?? savedModel?.memory_bytes,
      max_output_bytes: opts['max-output'] ?? savedModel?.max_output_bytes,
      expected_validator_set_hash: opts['validator-set-hash'] || savedModel?.expected_validator_set_hash || ''
    });
    if (activeSock) {
      const pending = await session('compute_propose', {
        ...spec,
        agent: opts.agent || 'cli',
        reason: opts.reason || (promptText ? `compute prompt: ${promptText.slice(0, 80)}` : `compute ${spec.method_name}`)
      });
      if (opts.propose) return printOut(pending, true);
      const proposal = await reviewQueued(pending.proposal_id, { created: true });
      return printOut(proposal.result, true);
    }
    if (opts.propose) throw new Error('run octra unlock before queuing a request');
    const client = await getUnlockedClient(opts);
    const pm = client.primaryOctraWalletMeta();
    if (!opts.yes && !await confirmReview({ kind: 'compute', wallet: 'octra', chain: pm.chain, address: pm.address, prepared: spec })) {
      throw new Error('cancelled');
    }
    const spin = process.stderr.isTTY ? startInlineSpinner('running resource compute') : null;
    try {
      const res = await client.executeResourceCompute(spec, {
        onStatus: s => {
          if (spin && s?.detail) spin.update?.(s.detail);
        }
      });
      spin?.stop();
      printOut(res, true);
    } catch (err) {
      spin?.stop();
      throw err;
    }
    return;
  }

  if (cmd === 'chain') {
    const sub = pos[1];
    if (sub === 'call') {
      const method = opts.method || pos[2];
      if (!method) throw new Error('usage: octra chain call --chain <id> --method <rpc_method> [--params \'[...]\'] [--wallet <name>]');
      const params = opts.params ? JSON.parse(opts.params) : [];
      const req = { chain: opts.chain || '', wallet: opts.wallet || '', rpcUrl: opts.rpc || '', method, params };
      const res = await callOp('chain_call', req, (c) => c.callChain(req));
      printOut(res, true);
      return;
    }
    throw new Error(`unknown chain subcommand: ${sub}`);
  }

  if (cmd === 'run') {
    const [{ loadCustomAgents }, { AGENT_IDS, launchAgent, resolveAgentId }, { localTaskOptions }, { normalizeFolderGrant }] = await Promise.all([
      load('custom-agents'), load('agents'), load('local-model'), load('access')
    ]);
    const customList = loadCustomAgents();
    const rawTarget = String(pos[1] || '').toLowerCase();
    const customHit = customList.find(c => c.id === rawTarget);
    const agentId = customHit ? customHit.id : resolveAgentId(pos[1], false);
    if (agentId === 'local' || customHit?.type === 'openai') {
      const res = await endpointTurn(customHit, localTaskOptions(opts, pos.slice(2)));
      if (opts.json) printOut(res, true);
      else console.log(res.stdout);
      if (res.code) process.exitCode = res.code;
      return;
    }
    if (!AGENT_IDS.includes(agentId) && !customHit) throw new Error('usage: octra run <local|claude|codex|kimi|antigravity|custom-id> [options]');
    const client = activeSock ? null : await getUnlockedClient(opts);
    const folderGrant = opts.dir ? normalizeFolderGrant({ path: opts.dir, mode: opts['dir-mode'] || 'read', turns: 1, agent: agentId }) : null;
    const res = await launchAgent(agentId, {
      client,
      sessionSock: activeSock ? activeSocketPath() : null,
      handoffId: opts.handoff ? Number(opts.handoff) : null,
      ctxSlots: opts.ctx ? String(opts.ctx).split(',').map((s) => s.trim()).filter(Boolean) : [],
      prompt: opts.prompt || pos.slice(2).join(' '),
      printMode: Boolean(opts.print),
      claim: Boolean(opts.claim),
      cwd: opts.cwd || process.cwd(),
      folderGrant,
      allowUnrestricted: Boolean(opts['allow-local-tools']),
      cloudCliPath: __file
    });
    if (opts.print) {
      if (opts.json) printOut(res, true);
      else {
        if (res.stdout) console.log(res.stdout);
        if (res.stderr) console.error(res.stderr);
      }
    }
    if (res.code !== 0) process.exitCode = res.code;
    return;
  }

  if (cmd === 'members') {
    const res = await callOp('member_list', {}, (c) => c.listMembers());
    printOut(res, true);
    return;
  }

  if (cmd === 'member') {
    const sub = pos[1];
    if (sub === 'add') {
      const params = { addr: pos[2], role: Number(opts.role || 0), encPubkey: opts.pubkey || '', label: opts.label || '' };
      const res = await callOp('member_add', params, (c) => c.addMember(params));
      printOut(res, true);
      return;
    }
    throw new Error('usage: octra member add <oct...> [--role 0|1] [--pubkey <b64>] [--label "..."]');
  }

  if (cmd === 'passwd') {
    const client = await getUnlockedClient(opts);
    const envNewPw = process.env.OCTRA_NEW_PASSWORD || process.env.OCTRA_CLOUD_NEW_PASSWORD || '';
    delete process.env.OCTRA_NEW_PASSWORD;
    delete process.env.OCTRA_CLOUD_NEW_PASSWORD;
    const nextPw = opts['new-password'] || envNewPw || await commandSecret('new workspace password (12+ chars): ');
    const res = await client.changePassword(nextPw);
    if (res?.vault_v2) updateWorkspaceVault(client.circleId, res.vault_v2);
    printOut(res, true);
    return;
  }

  if (cmd === 'rotate-key') {
    const client = await getUnlockedClient(opts);
    const envNewPw = process.env.OCTRA_NEW_PASSWORD || process.env.OCTRA_CLOUD_NEW_PASSWORD || '';
    delete process.env.OCTRA_NEW_PASSWORD;
    delete process.env.OCTRA_CLOUD_NEW_PASSWORD;
    if (Object.hasOwn(opts, 'new-password') && (typeof opts['new-password'] !== 'string' || opts['new-password'].length < 12)) {
      throw new Error('--new-password requires a value of at least 12 characters');
    }
    const newPassword = (typeof opts['new-password'] === 'string' && opts['new-password']) || envNewPw || '';
    const res = await client.rotateKeyEpoch({ revokeAddr: opts.revoke || pos[1] || '', newPassword });
    if (res?.vault_v2) updateWorkspaceVault(client.circleId, res.vault_v2);
    printOut(res, true);
    return;
  }

  if (cmd === 'upgrade') {
    const [{ isOutdatedCircleVersion }, { readWasmUpgradePayload }] = await Promise.all([load('client'), load('rpc')]);
    const client = await getUnlockedClient(opts);
    const status = await client.getStatus();
    const metaOwner = status?.meta?.owner || '';
    if (metaOwner && metaOwner !== client.signer.address) {
      throw new Error('only the circle owner can upgrade the circle program');
    }
    const curVersion = String(status?.meta?.version || '').trim();
    const wasmPath = opts.wasm || DEFAULT_WASM;
    const wasmPayload = readWasmUpgradePayload(wasmPath);
    if (!wasmPayload.version) throw new Error(`candidate WASM has no octracloud-wasm version tag (${wasmPath})`);
    if (!opts.force && curVersion && !isOutdatedCircleVersion(curVersion) && wasmPayload.version === curVersion) {
      throw new Error(`circle is already running ${curVersion} (pass --force to re-upload)`);
    }
    if (!opts.yes) {
      if (!process.stdin.isTTY) throw new Error('non-interactive upgrade requires --yes');
      const answer = await requestAnswer({
        title: 'review circle upgrade', action: 'upgrade circle program',
        fields: [['network', client.network], ['circle', client.circleId], ['current', curVersion || 'unknown'],
          ['target', wasmPayload.version], ['sha256', wasmPayload.sha256]]
      });
      if (answer.trim().toUpperCase() !== 'YES') throw new Error('cancelled');
    }
    const res = await client.upgradeProgram(wasmPayload);
    printOut(res, true);
    return;
  }

  if (cmd === 'set-read-only') {
    const mode = String(pos[1] || '').toLowerCase();
    if (!['on', 'off', 'true', 'false', '1', '0'].includes(mode)) {
      throw new Error('usage: octra set-read-only on|off [--circle <oct...>]');
    }
    const flag = mode === 'on' || mode === 'true' || mode === '1';
    const client = await getUnlockedClient(opts);
    const res = await client.setReadOnly(flag);
    printOut(res, true);
    return;
  }

  if (cmd === 'rollover') {
    const client = await getUnlockedClient(opts);
    const res = await client.rollover(opts.wasm || DEFAULT_WASM);
    const cfg = loadLocalConfig();
    if (!cfg.circle_id || cfg.circle_id === res.prev_circle) {
      saveLocalConfig({ ...cfg, circle_id: res.next_circle, privacy_class: 'public' });
    }
    printOut(res, true);
    return;
  }

  throw new Error(`unknown command: ${cmd} (run "octra help")`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__file)) {
  main().catch(async (err) => {
    const { clean } = await load('terminal');
    console.error('  ' + clean(err.message || err));
    process.exit(1);
  });
}
