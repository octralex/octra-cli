#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_IDS, agentDisplayName, connectAgent, inspectAllAgents, launchAgent, resolveAgentId, unwireAgentIntegration } from '../lib/agents.mjs';
import { AgentCloudClient } from '../lib/client.mjs';
import { CIRCLE_RE, generateWallet } from '../lib/crypto.mjs';
import { executeIntent } from '../lib/intents.mjs';
import { startMcpServer } from '../lib/mcp.mjs';
import { NETWORKS, resolveNetwork } from '../lib/networks.mjs';
import { Rpc } from '../lib/rpc.mjs';
import {
  activeSocketPath,
  DEFAULT_SOCK,
  legacySocketPath,
  loadLocalConfig,
  pingSession,
  runSessionDaemonFromStdin,
  saveLocalConfig,
  sessionCall
} from '../lib/session.mjs';
import { printUnlockPortal, promptPassword, startInlineSpinner, startInteractiveShell } from '../lib/tui.mjs';
import { printPrivacyBriefing, runSetupWizard, seedStarterContexts, verifyRpcNetwork } from '../lib/wizard.mjs';

const __file = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__file), '..');
const DEFAULT_WASM = path.join(ROOT, 'dist', 'agent-cloud.wasm');

const BOOL_FLAGS = new Set([
  'devnet', 'mainnet', 'json', 'raw', 'pin', 'all', 'archive', 'claim', 'print',
  'login', 'skip-login', 'unlock', 'no-password', 'watch-only', 'force', 'as-agent',
  'help', 'h', 'version', 'v', 'repl', 'no-tui', 'yes', 'propose'
]);

function parseArgs(argv) {
  const opts = {};
  const pos = [];
  let passthrough = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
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

function printOut(data, asJson = false) {
  if (asJson || typeof data !== 'string') {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(data);
  }
}

async function resolvePassword(opts, promptLabel = 'workspace password: ') {
  if (typeof opts.password === 'string' && opts.password) return opts.password;
  if (process.env.OCTRA_PASSWORD) return process.env.OCTRA_PASSWORD;
  if (process.env.OCTRA_CLOUD_PASSWORD) return process.env.OCTRA_CLOUD_PASSWORD;
  return promptPassword(promptLabel);
}

function loadWalletOpt(opts) {
  if (!opts.wallet) return null;
  let raw = JSON.parse(fs.readFileSync(opts.wallet, 'utf8'));
  if (opts.account && raw[opts.account]) raw = raw[opts.account];
  return raw;
}

function resolveTarget(opts) {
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
    netName = cfg.network || (rpcUrl.includes('octra.network') ? 'mainnet' : 'devnet');
  }
  const net = resolveNetwork({ network: netName, rpcUrl });
  const circleId = opts.circle || process.env.OCTRA_CIRCLE || process.env.OCTRA_CLOUD_CIRCLE || cfg.circle_id || '';
  const handle = opts.handle || cfg.handle || '';
  return { cfg, network: netName, rpcUrl, net, circleId, handle };
}

async function getUnlockedClient(opts) {
  const { rpcUrl, circleId, handle } = resolveTarget(opts);
  if (!CIRCLE_RE.test(circleId)) {
    throw new Error('no circle configured (run "octra init" or "octra join --circle <oct...>")');
  }
  const wallet = loadWalletOpt(opts);
  const password = wallet && opts['no-password'] ? '' : await resolvePassword(opts);
  return AgentCloudClient.unlock({ rpcUrl, circleId, password, wallet, handle });
}

async function spawnUnlockDaemon(client, ttlSec = 1800, sockPath = DEFAULT_SOCK) {
  const existing = await pingSession(sockPath);
  if (existing) {
    try { await sessionCall('lock', {}, sockPath, 3000); } catch {}
    await new Promise((r) => setTimeout(r, 150));
  }
  const child = spawn(process.execPath, [__file, '_daemon'], {
    detached: true,
    stdio: ['pipe', 'ignore', 'ignore']
  });
  const payload = JSON.stringify({
    sockPath,
    ttlSec: Number(ttlSec || 1800),
    session: client.exportSessionState()
  });
  child.stdin.end(payload);
  child.unref();

  for (let i = 0; i < 30; i++) {
    await new Promise((r) => setTimeout(r, 100));
    const p = await pingSession(sockPath);
    if (p) return p;
  }
  throw new Error('failed to start local unlock session daemon');
}

function showHelp() {
  console.log(`octra cli: zero-dependency octra cli, js sdk, wallet & intent engine, and encrypted onchain agent workspace

getting started:
  octra                                               run first-time setup wizard, or open prompt-first terminal tui
  octra init [--devnet | --mainnet]                   guided onboarding: wallet, funding, circle deploy, agent setup
  octra privacy                                       explain workflow, intents, and e2e3 encryption guarantees
  octra deploy --wallet <json> [--devnet|--mainnet] [--name "..."] [--handle owner]
  octra join --circle <oct...> [--devnet|--mainnet] [--handle owner]
  octra unlock [--ttl 1800]                           unlock into in-memory 0600 unix-socket daemon
  octra lock                                          immediately lock daemon and wipe ram keys
  octra status [--json]                               show circle state, key epoch, balance, and agents
  octra balance                                       check built-in octra wallet balance
  octra withdraw <oct...> --amount <oct>              withdraw oct back to a self-custody wallet

intents (natural language across octra, circles, handoffs & cross-chain):
  octra do "send 2 oct to <oct...|wallet|handle>" [--propose] [--yes]
  octra do "send 0.01 eth on base to 0x..." [--propose] [--yes]
  octra do "call circle <oct...> <method> [json_params]" [--propose] [--yes]
  octra do "handoff to codex: <task>" | "remember <slot>: <note>" | "check balances"

circles & cross-chain rpc:
  octra circle info <circle_id> [--devnet|--mainnet|--rpc <url>]
  octra circle view <circle_id> <method> [--params '[...]'] [--devnet|--mainnet|--rpc <url>]
  octra circle call <circle_id> <method> [--params '[...]']
  octra chain call --chain <id> --method <rpc> [--params '[...]'] [--wallet <name>]

subscriptions (claude code, codex, kimi, antigravity):
  octra subs [--json]                                 check auth & wiring for all 4 agent subscriptions
  octra connect [claude|codex|kimi|antigravity|all] [--login] [--skip-login]
  octra disconnect [claude|codex|kimi|antigravity|all]

shared contexts (e2e3 encrypted + cas revisioned):
  octra ctx ls [--all]
  octra ctx get <slot|cid> [--raw]
  octra ctx put <slot> (--body "..." | --file <path>) [--title "..."] [--tags "a,b"] [--agent <id>] [--rev N] [--pin]
  octra ctx rm <slot>

cross-agent handoffs (e2e3 encrypted + epoch leases):
  octra handoff ls [--status open|claimed|done|all] [--to <agent>]
  octra handoff show <hid>
  octra handoff new --title "..." [--from <agent>] [--to <agent|any>] [--summary "..."] [--body "..."] [--next "a|b"] [--refs "x,y"] [--ctx <slot>] [--priority normal]
  octra handoff claim <hid> [--lease 300] [--agent <id>] [--note "..."]
  octra handoff note <hid> --body "..." [--agent <id>]
  octra handoff done|release|cancel <hid> [--summary "..."] [--body "..."] [--agent <id>]

secrets & multi-chain wallets (hkdf subkey + policy-gated):
  octra secret ls [--kind all|secret|env|wallet|ssh_key]
  octra secret set <name> [--kind secret|env|ssh_key] [--policy owner-only|env-only|agent-readable] [--desc "..."] [--value "..." | --file <path>]
  octra secret get <name> [--raw]
  octra secret rm <name>
  octra exec --secret <name1,name2> -- <cmd...>       inject decrypted secret(s) into subprocess env in ram
  octra wallet ls                                     list built-in octra + stored external wallets
  octra wallet new <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet> [--desc "..."]
  octra wallet import <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet> [--key "..." | --file <path>]
  octra wallet add <name> --chain <evm|base|arbitrum|sepolia|solana|btc|octra> --address <addr> [--rpc <url>]
  octra wallet balance <octra|name>                   query live native balance on octra or external chain rpc
  octra wallet tokens <name> [--tokens 0x...,]        query spl (solana) or erc-20 (evm) token balances
  octra wallet send <octra|name> --to <addr|name> [--amount <amt>] [--method <m> --params '[...]'] [--data 0x...] [--yes]
  octra wallet sign <octra|name> --message "..."      sign octra ed25519, evm eip-191, or solana ed25519 message
  octra wallet proposals [--status pending|all]       list pending/executed tx & signature proposals from agents
  octra wallet approve|reject <id>                    approve (sign & broadcast) or reject a pending proposal

agent launcher (injects decrypted context + 21 live mcp tools):
  octra run <claude|codex|kimi|antigravity> [--handoff <hid>] [--ctx <slot1,slot2>] [--claim] [--print] [--prompt "..."]

security & admin:
  octra wallet-new [--out <path>]                     generate a new ed25519 octra wallet
  octra members | member add <oct...> [--role 0|1] [--pubkey <b64>] [--label "..."]
  octra passwd | rotate-key [--revoke <oct...>] | upgrade [--wasm <path>] | rollover [--wasm <path>] | set-read-only on|off
  octra mcp-server                                    run zero-dependency mcp stdio server (21 tools)

networks: --devnet (https://devnet.octrascan.io/rpc) | --mainnet (https://octra.network/rpc) | --rpc <url>`);
}

async function main() {
  const { opts, pos, passthrough } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];

  if (cmd === '_daemon') {
    await runSessionDaemonFromStdin();
    return;
  }
  if (cmd === 'mcp-server') {
    startMcpServer();
    return;
  }
  if (cmd === 'help' || opts.help || opts.h) {
    showHelp();
    return;
  }
  if (cmd === 'version' || opts.version || opts.v) {
    const v = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
    console.log(`octra ${v}`);
    return;
  }
  if (cmd === 'privacy') {
    const v = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
    printPrivacyBriefing({ version: v });
    return;
  }
  if (cmd === 'init' || cmd === 'setup') {
    const v = fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim();
    const presetNet = opts.mainnet ? 'mainnet' : (opts.devnet ? 'devnet' : (opts.network || ''));
    const client = await runSetupWizard({
      cloudCliPath: __file,
      wasmPath: opts.wasm || DEFAULT_WASM,
      presetNetwork: presetNet,
      presetRpc: opts.rpc || '',
      spawnDaemon: (c, ttl) => spawnUnlockDaemon(c, ttl),
      version: v
    });
    if (!opts['no-shell'] && process.stdin.isTTY) {
      await startInteractiveShell({ client, cloudCliPath: __file });
    }
    return;
  }
  if (cmd === 'wallet-new') {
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
    const subs = inspectAllAgents();
    if (opts.json) { printOut(subs, true); return; }
    for (const s of subs) {
      const tag = !s.installed ? 'missing' : (!s.authenticated ? 'not_logged_in' : (s.wired ? 'connected' : 'logged_in_unwired'));
      console.log(`${agentDisplayName(s.id).padEnd(13)} ${tag.padEnd(18)} [${s.wire_mode || '-'}] ${s.detail}`);
    }
    return;
  }
  if (cmd === 'connect') {
    const targets = (!pos[1] || pos[1] === 'all') ? AGENT_IDS : [resolveAgentId(pos[1])];
    const results = [];
    for (const id of targets) {
      results.push(await connectAgent(id, {
        forceLogin: Boolean(opts.login),
        skipLogin: Boolean(opts['skip-login']),
        cloudCliPath: __file
      }));
    }
    if (opts.json) { printOut(results, true); return; }
    for (const r of results) {
      if (r.ok) console.log(`ok   ${agentDisplayName(r.id).padEnd(13)} ${r.wired.detail} (${r.status.detail})`);
      else console.log(`fail ${agentDisplayName(r.id).padEnd(13)} ${r.error}`);
    }
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  if (cmd === 'disconnect') {
    const targets = (!pos[1] || pos[1] === 'all') ? AGENT_IDS : [resolveAgentId(pos[1])];
    const results = targets.map((id) => unwireAgentIntegration(id));
    printOut(results, true);
    return;
  }
  if (cmd === 'lock') {
    const sock = activeSocketPath();
    const legacy = legacySocketPath();
    if (legacy && legacy !== sock) {
      try { await sessionCall('lock', {}, legacy, 3000); } catch {}
    }
    const p = await pingSession(sock);
    if (!p) { printOut({ ok: true, locked: true, note: 'already locked' }, true); return; }
    const res = await sessionCall('lock', {}, sock, 5000);
    printOut(res, true);
    return;
  }

  if (cmd === 'deploy') {
    const wallet = loadWalletOpt(opts);
    if (!wallet) throw new Error('--wallet <file.json> required to deploy (or run "octra init" for guided setup)');
    const { network, rpcUrl, net } = resolveTarget(opts);
    await verifyRpcNetwork(new Rpc(rpcUrl), net);
    const wasmPath = opts.wasm || DEFAULT_WASM;
    const password = await resolvePassword(opts, 'Set new workspace password (12+ chars): ');
    if (!opts.password && !process.env.OCTRA_PASSWORD && !process.env.OCTRA_CLOUD_PASSWORD && process.stdin.isTTY) {
      const confirm = await promptPassword('Confirm workspace password: ');
      if (confirm !== password) throw new Error('passwords do not match');
    }
    const deployed = await AgentCloudClient.deployNew({
      rpcUrl,
      wallet,
      wasmPath,
      password,
      name: opts.name || 'Octra Workspace',
      description: opts.desc || 'Encrypted Octra Circle for intents, shared memory, handoffs, secrets, and multi-chain wallets',
      handle: opts.handle || 'owner',
      ownerLabel: opts.label || 'owner'
    });
    const cfg = loadLocalConfig();
    const nextCfg = {
      ...cfg,
      network,
      rpc_url: rpcUrl,
      circle_id: deployed.circle_id,
      handle: deployed.handle,
      owner: deployed.owner,
      deployed_at: new Date().toISOString(),
      setup_complete: true
    };
    delete nextCfg.pending_setup_circle;
    delete nextCfg.pending_setup_network;
    saveLocalConfig(nextCfg);
    if (opts.unlock) {
      await spawnUnlockDaemon(deployed.client, Number(opts.ttl || 1800));
    }
    printOut({
      ok: true,
      network,
      circle_id: deployed.circle_id,
      rpc_url: rpcUrl,
      owner: deployed.owner,
      handle: deployed.handle,
      txs: deployed.txs
    }, true);
    return;
  }

  if (cmd === 'join') {
    const circleId = opts.circle || pos[1];
    if (!CIRCLE_RE.test(circleId || '')) throw new Error('valid --circle <oct...> required');
    const { network, rpcUrl, net } = resolveTarget(opts);
    await verifyRpcNetwork(new Rpc(rpcUrl), net);
    const handle = opts.handle || '';
    const wallet = loadWalletOpt(opts);
    const password = wallet && opts['no-password'] ? '' : await resolvePassword(opts, 'Workspace password: ');
    const client = await AgentCloudClient.unlock({ rpcUrl, circleId, password, wallet, handle });
    const st = await client.getStatus();
    const cfg = loadLocalConfig();
    const nextCfg = {
      ...cfg,
      network,
      rpc_url: rpcUrl,
      circle_id: client.circleId,
      handle: client.handle || handle,
      owner: st.meta.owner,
      joined_at: new Date().toISOString(),
      setup_complete: true
    };
    delete nextCfg.pending_setup_circle;
    delete nextCfg.pending_setup_network;
    saveLocalConfig(nextCfg);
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

  if (cmd === 'unlock') {
    const client = await getUnlockedClient(opts);
    const info = await spawnUnlockDaemon(client, Number(opts.ttl || 1800), activeSocketPath());
    printOut(info, true);
    return;
  }

  if (!cmd || cmd === 'shell') {
    const { cfg, network, rpcUrl, net, circleId } = resolveTarget(opts);
    const cliVer = (() => {
      try { return fs.readFileSync(path.join(ROOT, 'VERSION'), 'utf8').trim(); } catch { return ''; }
    })();
    if (!CIRCLE_RE.test(circleId)) {
      const presetNet = opts.mainnet ? 'mainnet' : (opts.devnet ? 'devnet' : (opts.network || ''));
      const client = await runSetupWizard({
        cloudCliPath: __file,
        wasmPath: opts.wasm || DEFAULT_WASM,
        presetNetwork: presetNet,
        presetRpc: opts.rpc || '',
        spawnDaemon: (c, ttl) => spawnUnlockDaemon(c, ttl),
        version: cliVer
      });
      await startInteractiveShell({ client, cloudCliPath: __file });
      return;
    }
    const isInteractiveTty = Boolean(process.stdin.isTTY && process.stdout.isTTY);
    let client;
    if (isInteractiveTty && !opts.wallet) {
      printUnlockPortal({
        version: cliVer,
        workspace: cfg.cloud_name || cfg.handle || 'workspace',
        network,
        circleId
      });
      const password = (typeof opts.password === 'string' && opts.password)
        || process.env.OCTRA_PASSWORD
        || process.env.OCTRA_CLOUD_PASSWORD
        || await promptPassword('  workspace password ❯ ');
      console.log('');
      const spin = startInlineSpinner('unlocking encrypted vault & circle keys...');
      try {
        client = await AgentCloudClient.unlock({ rpcUrl, circleId, password, handle: cfg.handle || opts.handle || '' });
        spin.stop();
      } catch (err) {
        spin.stop();
        throw err;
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
      const rpcChanged = Boolean(opts.rpc || process.env.OCTRA_CLOUD_RPC) && rpcUrl !== (cfg.rpc_url || '');
      if (rpcChanged) {
        await verifyRpcNetwork(new Rpc(rpcUrl), net);
      }
      await seedStarterContexts(client, {
        cloudName: cfg.cloud_name || 'My Octra Workspace',
        handle: cfg.handle || client.handle || 'owner',
        networkId: network,
        circleId: client.circleId
      });
    }
    if (process.stdin.isTTY && process.stdout.isTTY && typeof client.exportSessionState === 'function') {
      const active = await pingSession();
      if (!active) {
        try { await spawnUnlockDaemon(client, Number(opts.ttl || 1800)); } catch {}
      }
    }
    await startInteractiveShell({
      client,
      cloudCliPath: __file,
      forceRepl: Boolean(opts.repl || opts['no-tui'])
    });
    return;
  }

  const useDirect = Boolean(opts.wallet || opts.password || process.env.OCTRA_PASSWORD || process.env.OCTRA_CLOUD_PASSWORD);
  const activeSock = !useDirect ? await pingSession() : null;

  const callOp = async (op, params, fallbackFn) => {
    if (activeSock) return sessionCall(op, params);
    const client = await getUnlockedClient(opts);
    return fallbackFn(client);
  };

  if (cmd === 'do' || cmd === 'intent') {
    const text = (typeof opts.intent === 'string' && opts.intent) ? opts.intent : pos.slice(1).join(' ').trim();
    if (!text) {
      throw new Error('usage: octra do "<intent>" (e.g. octra do "send 2 oct to oct...", octra do "check balances", octra do "handoff to codex: ...")');
    }
    const agent = opts.agent || process.env.OCTRA_CLOUD_AGENT || 'cli';
    if (opts.propose) {
      if (!activeSock) throw new Error('session daemon is locked (run "octra unlock" first to queue proposals)');
      const res = await sessionCall('intent_run', { intent: text, agent });
      printOut(res, true);
      return;
    }
    if (activeSock) {
      const res = await sessionCall('intent_run', { intent: text, agent });
      if (!res.requires_approval) {
        printOut(res, true);
        return;
      }
      const pid = res.result?.proposal_id;
      if (!opts.yes) {
        console.log(JSON.stringify(res.result, null, 2));
        const ans = await promptPassword('Type YES to approve, sign, and broadcast: ');
        if (ans.trim().toUpperCase() !== 'YES') {
          if (pid) {
            try { await sessionCall('wallet_reject', { id: pid, reason: 'cancelled in cli' }); } catch {}
          }
          throw new Error('aborted by owner');
        }
      }
      const approved = await sessionCall('wallet_approve', { id: pid });
      printOut({ ok: true, intent: res.intent, proposal: approved.proposal }, true);
      return;
    }
    const client = await getUnlockedClient(opts);
    const res = await executeIntent(client, text, { agent });
    if (!res.requires_approval) {
      printOut(res, true);
      return;
    }
    if (res.prepared) {
      if (!opts.yes) {
        console.log(JSON.stringify(res.prepared.prepared, null, 2));
        const ans = await promptPassword('Type YES to sign and broadcast: ');
        if (ans.trim().toUpperCase() !== 'YES') throw new Error('aborted by owner');
      }
      const sent = await client.executePreparedWalletTx(res.prepared.wallet, res.prepared.prepared);
      printOut({ ok: true, intent: res.intent, result: sent }, true);
      return;
    }
    if (res.prepared_sign) {
      if (!opts.yes) {
        console.log(JSON.stringify(res.prepared_sign, null, 2));
        const ans = await promptPassword('Type YES to sign message: ');
        if (ans.trim().toUpperCase() !== 'YES') throw new Error('aborted by owner');
      }
      const sig = await client.signWalletMessage(res.prepared_sign.name, res.prepared_sign.message);
      printOut({ ok: true, intent: res.intent, result: sig }, true);
      return;
    }
    printOut(res, true);
    return;
  }

  if (cmd === 'status') {
    const st = await callOp('status', {}, (c) => c.getStatus());
    const subs = inspectAllAgents();
    printOut({ ...st, session_daemon: Boolean(activeSock), subscriptions: subs }, true);
    return;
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
    const res = await callOp('withdraw', { to, amount: amt, isRaw }, (c) => c.withdrawOct(to, amt, isRaw));
    printOut(res, true);
    return;
  }

  if (cmd === 'ctx') {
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
      const res = await callOp('ctx_get', { slot }, (c) => c.getContext(slot));
      if (!res) { printOut(null, true); process.exitCode = 1; return; }
      if (opts.raw) { process.stdout.write(res.body + '\n'); return; }
      printOut(res, true);
      return;
    }
    if (sub === 'put') {
      const slot = pos[2];
      if (!slot) throw new Error('usage: octra ctx put <slot> (--body "..." | --file <path>)');
      const body = opts.file ? fs.readFileSync(opts.file, 'utf8') : (opts.body ?? '');
      if (!body) throw new Error('provide --body "..." or --file <path>');
      const params = {
        slot,
        title: opts.title || '',
        summary: opts.summary || '',
        body,
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [],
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
      const cur = await callOp('ctx_get', { slot }, (c) => c.getContext(slot));
      if (!cur) throw new Error(`context "${slot}" not found`);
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
        priority: opts.priority || 'normal'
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
        value = await promptPassword(`Secret value for "${name}": `);
      }
      if ((opts.kind || 'secret') === 'env') {
        envObj = {};
        for (const line of value.split('\n')) {
          const t = line.trim();
          if (!t || t.startsWith('#')) continue;
          const eq = t.indexOf('=');
          if (eq > 0) envObj[t.slice(0, eq).trim()] = t.slice(eq + 1).trim();
        }
      }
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
      const callerRole = opts['as-agent'] ? 'agent' : 'owner';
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
    const injected = { ...process.env };
    for (const name of names) {
      const sec = await callOp('secret_get', { name, callerRole: 'owner' }, (c) => c.getSecret(name, { callerRole: 'owner' }));
      if (!sec) throw new Error(`secret "${name}" not found`);
      if (sec.env && typeof sec.env === 'object') {
        Object.assign(injected, sec.env);
      } else {
        const envKey = sec.name.toUpperCase().replace(/[^A-Z0-9]+/g, '_').replace(/^_|_$/g, '');
        injected[envKey] = sec.value;
      }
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
    if (sub === 'ls' || sub === 'list') {
      const res = await callOp('wallet_list', {}, (c) => c.listWallets());
      printOut(res, true);
      return;
    }
    if (sub === 'new') {
      const name = pos[2];
      const chain = opts.chain || 'octra';
      if (!name) throw new Error('usage: octra wallet new <name> --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet> [--desc "..."] [--force]');
      const params = {
        name,
        chain,
        rpcUrl: opts.rpc || '',
        description: opts.desc || '',
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [chain],
        overwrite: Boolean(opts.force)
      };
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
      else secretInput = await promptPassword(`Private key / keypair for ${opts.chain} wallet "${name}": `);
      const params = {
        name,
        chain: opts.chain,
        secretInput,
        rpcUrl: opts.rpc || '',
        description: opts.desc || '',
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [opts.chain],
        overwrite: Boolean(opts.force)
      };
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
        const params = {
          name,
          chain: opts.chain,
          secretInput: String(opts.key),
          rpcUrl: opts.rpc || '',
          description: opts.desc || '',
          tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [opts.chain],
          overwrite: Boolean(opts.force)
        };
        const res = await callOp('wallet_import', params, (c) => c.importWallet(params));
        printOut(res, true);
        return;
      }
      const params = {
        name,
        chain: opts.chain,
        address: opts.address,
        rpcUrl: opts.rpc || '',
        description: opts.desc || '',
        tags: opts.tags ? String(opts.tags).split(',').map((s) => s.trim()).filter(Boolean) : [opts.chain],
        overwrite: Boolean(opts.force)
      };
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
    if (sub === 'proposals' || sub === 'approvals') {
      if (!activeSock) throw new Error('session daemon is locked (proposals live in the unlocked RAM daemon)');
      const res = await sessionCall('wallet_proposals', { status: opts.status || 'all' });
      printOut(res, true);
      return;
    }
    if (sub === 'approve') {
      const id = Number(pos[2]);
      if (!id) throw new Error('usage: octra wallet approve <proposal_id>');
      if (!activeSock) throw new Error('session daemon is locked (run "octra unlock" first)');
      const res = await sessionCall('wallet_approve', { id });
      printOut(res, true);
      return;
    }
    if (sub === 'reject') {
      const id = Number(pos[2]);
      if (!id) throw new Error('usage: octra wallet reject <proposal_id> [--reason "..."]');
      if (!activeSock) throw new Error('session daemon is locked (run "octra unlock" first)');
      const res = await sessionCall('wallet_reject', { id, reason: opts.reason || 'rejected by owner' });
      printOut(res, true);
      return;
    }
    if (sub === 'send') {
      const name = pos[2];
      if (!name || (!opts['tx-b64'] && !opts.method && (!opts.to || !opts.amount)) || (opts.method && !opts.to)) {
        throw new Error('usage: octra wallet send <name|octra> --to <addr|name> [--amount <amt>] [--method <m> --params \'[...]\'] [--data 0x...] [--yes]');
      }
      const client = await getUnlockedClient(opts);
      const callParams = opts.params ? JSON.parse(opts.params) : [];
      const prep = await client.prepareWalletTx({
        name,
        to: opts.to || '',
        amount: opts.amount || '',
        data: opts.data || '0x',
        txB64: opts['tx-b64'] || '',
        method: opts.method || '',
        params: Array.isArray(callParams) ? callParams : [callParams]
      });
      if (!opts.yes) {
        console.log(JSON.stringify(prep.prepared, null, 2));
        const ans = await promptPassword('Type YES to sign and broadcast: ');
        if (ans.trim().toUpperCase() !== 'YES') throw new Error('aborted by owner');
      }
      const res = await client.executePreparedWalletTx(prep.wallet, prep.prepared);
      printOut(res, true);
      return;
    }
    if (sub === 'sign') {
      const name = pos[2];
      const message = opts.message || pos.slice(3).join(' ');
      if (!name || !message) throw new Error('usage: octra wallet sign <octra|name> --message "..."');
      const client = await getUnlockedClient(opts);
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
    const { rpcUrl } = resolveTarget(opts);
    if (sub === 'info') {
      const rpc = new Rpc(rpcUrl);
      const res = await rpc.call('octra_circle_info', [targetCircle]);
      printOut(res?.result ?? res, true);
      return;
    }
    if (sub === 'view') {
      const method = pos[3] || opts.method;
      if (!method) throw new Error('usage: octra circle view <circle_id> <method> [--params \'[...]\']');
      const params = opts.params ? JSON.parse(opts.params) : [];
      const rpc = new Rpc(rpcUrl);
      const res = await rpc.viewJson(targetCircle, method, Array.isArray(params) ? params : [params]);
      printOut(res, true);
      return;
    }
    if (sub === 'call') {
      const method = pos[3] || opts.method;
      if (!method) throw new Error('usage: octra circle call <circle_id> <method> [--params \'[...]\']');
      const params = opts.params ? JSON.parse(opts.params) : [];
      const client = await getUnlockedClient(opts);
      const res = await client.signer.circleCall(targetCircle, method, Array.isArray(params) ? params : [params]);
      printOut(res, true);
      return;
    }
    throw new Error(`unknown circle subcommand: ${sub}`);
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
    const agentId = resolveAgentId(pos[1], false);
    if (!AGENT_IDS.includes(agentId)) throw new Error('usage: octra run <claude|codex|kimi|antigravity> [options]');
    const client = activeSock ? null : await getUnlockedClient(opts);
    const res = await launchAgent(agentId, {
      client,
      sessionSock: activeSock ? activeSocketPath() : null,
      handoffId: opts.handoff ? Number(opts.handoff) : null,
      ctxSlots: opts.ctx ? String(opts.ctx).split(',').map((s) => s.trim()).filter(Boolean) : [],
      prompt: opts.prompt || pos.slice(2).join(' '),
      printMode: Boolean(opts.print),
      claim: Boolean(opts.claim),
      cwd: opts.cwd || process.cwd(),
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
    const nextPw = opts['new-password'] || process.env.OCTRA_NEW_PASSWORD || process.env.OCTRA_CLOUD_NEW_PASSWORD || await promptPassword('New workspace password (12+ chars): ');
    const res = await client.changePassword(nextPw);
    printOut(res, true);
    return;
  }

  if (cmd === 'rotate-key') {
    const client = await getUnlockedClient(opts);
    const res = await client.rotateKeyEpoch({ revokeAddr: opts.revoke || pos[1] || '' });
    printOut(res, true);
    return;
  }

  if (cmd === 'upgrade') {
    const client = await getUnlockedClient(opts);
    const res = await client.upgradeProgram(opts.wasm || DEFAULT_WASM);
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
      saveLocalConfig({ ...cfg, circle_id: res.next_circle });
    }
    printOut(res, true);
    return;
  }

  throw new Error(`unknown command: ${cmd} (run "octra help")`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__file)) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
