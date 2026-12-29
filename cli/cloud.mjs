#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AGENT_IDS, connectAgent, inspectAllAgents, launchAgent, unwireAgentIntegration } from '../lib/agents.mjs';
import { AgentCloudClient } from '../lib/client.mjs';
import { CIRCLE_RE, generateWallet } from '../lib/crypto.mjs';
import { startMcpServer } from '../lib/mcp.mjs';
import {
  activeSocketPath,
  DEFAULT_SOCK,
  loadLocalConfig,
  pingSession,
  runSessionDaemonFromStdin,
  saveLocalConfig,
  sessionCall
} from '../lib/session.mjs';
import { promptPassword, startInteractiveShell } from '../lib/tui.mjs';

const __file = fileURLToPath(import.meta.url);
const ROOT = path.resolve(path.dirname(__file), '..');
const DEFAULT_RPC = 'https://devnet.octrascan.io/rpc';
const DEFAULT_WASM = path.join(ROOT, 'dist', 'agent-cloud.wasm');

function parseArgs(argv) {
  const opts = {};
  const pos = [];
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--') {
      pos.push(...argv.slice(i + 1));
      break;
    }
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) opts[k] = true;
      else { opts[k] = next; i++; }
    } else {
      pos.push(a);
    }
  }
  return { opts, pos };
}

function printOut(data, asJson = false) {
  if (asJson || typeof data !== 'string') {
    console.log(JSON.stringify(data, null, 2));
  } else {
    console.log(data);
  }
}

async function resolvePassword(opts, promptLabel = 'Cloud password: ') {
  if (typeof opts.password === 'string' && opts.password) return opts.password;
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
  const rpcUrl = opts.rpc || process.env.OCTRA_CLOUD_RPC || cfg.rpc_url || DEFAULT_RPC;
  const circleId = opts.circle || process.env.OCTRA_CLOUD_CIRCLE || cfg.circle_id || '';
  const handle = opts.handle || cfg.handle || '';
  return { cfg, rpcUrl, circleId, handle };
}

async function getUnlockedClient(opts) {
  const { rpcUrl, circleId, handle } = resolveTarget(opts);
  if (!CIRCLE_RE.test(circleId)) {
    throw new Error('no circle configured (run "octra-cloud deploy ..." or "octra-cloud join --circle <oct...>")');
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
  console.log(`octra-cloud: private, password-protected onchain agent cloud (Octra devnet)

usage:
  octra-cloud                                         Open password-gated interactive terminal shell
  octra-cloud deploy --wallet <json> [--name "..."] [--handle owner] [--rpc <url>] [--wasm <path>]
  octra-cloud join --circle <oct...> [--handle owner] [--rpc <url>]
  octra-cloud unlock [--ttl 1800]                     Unlock cloud into in-memory 0600 session daemon
  octra-cloud lock                                    Immediately lock session daemon and wipe RAM keys
  octra-cloud status [--json]                         Show circle state, key epoch, and session info

subscriptions (claude, codex, kimi, agy):
  octra-cloud subs [--json]                           Check auth & wiring for all 4 agent subscriptions
  octra-cloud connect [claude|codex|kimi|agy|all] [--login] [--skip-login]
  octra-cloud disconnect [claude|codex|kimi|agy|all]

contexts (E2E3 encrypted + CAS revisioned):
  octra-cloud ctx ls [--all] [--json]
  octra-cloud ctx get <slot|cid> [--json]
  octra-cloud ctx put <slot> (--body "..." | --file <path>) [--title "..."] [--tags "a,b"] [--agent <id>] [--rev N] [--pin]
  octra-cloud ctx rm <slot>

handoffs (E2E3 encrypted + epoch leases + checkpoints):
  octra-cloud handoff ls [--status open|claimed|done|all] [--to <agent>] [--json]
  octra-cloud handoff show <hid> [--json]
  octra-cloud handoff new --title "..." [--from <agent>] [--to <agent|any>] [--summary "..."] [--body "..."] [--next "step1|step2"] [--refs "a,b"] [--ctx <slot>] [--priority normal]
  octra-cloud handoff claim <hid> [--lease 300] [--agent <id>] [--note "..."]
  octra-cloud handoff note <hid> --body "..." [--agent <id>]
  octra-cloud handoff done|release|cancel <hid> [--summary "..."] [--body "..."] [--agent <id>]

agent launcher (injects decrypted cloud context + live MCP/CLI access):
  octra-cloud run <claude|codex|kimi|agy> [--handoff <hid>] [--ctx <slot1,slot2>] [--claim] [--print] [--prompt "..."]

security & admin:
  octra-cloud wallet-new [--out <path>]               Generate a new Ed25519 Octra wallet
  octra-cloud members [--json]
  octra-cloud member add <oct...> [--role 0|1] [--pubkey <b64>] [--label "..."]
  octra-cloud passwd                                  Rotate cloud password (re-wraps all epochs + V2 vault)
  octra-cloud rotate-key [--revoke <oct...>]          Increment key_epoch & revoke member cryptographically
  octra-cloud rollover [--wasm <path>]                Linked-circle shard rollover
  octra-cloud mcp-server                              Run zero-dependency MCP stdio server for claude/codex/agy

password: prompted securely on TTY, or set OCTRA_CLOUD_PASSWORD env var for automation.`);
}

async function main() {
  const { opts, pos } = parseArgs(process.argv.slice(2));
  const cmd = pos[0];

  if (cmd === '_daemon') {
    await runSessionDaemonFromStdin();
    return;
  }
  if (cmd === 'mcp-server') {
    startMcpServer();
    return;
  }
  if (cmd === 'help' || opts.help) {
    showHelp();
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
      const tag = !s.installed ? 'MISSING' : (!s.authenticated ? 'NOT_LOGGED_IN' : (s.wired ? 'CONNECTED' : 'LOGGED_IN_UNWIRED'));
      console.log(`${s.id.padEnd(7)} ${tag.padEnd(18)} [${s.wire_mode || '-'}] ${s.detail}`);
    }
    return;
  }
  if (cmd === 'connect') {
    const targets = (!pos[1] || pos[1] === 'all') ? AGENT_IDS : [pos[1]];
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
      if (r.ok) console.log(`OK   ${r.id.padEnd(7)} ${r.wired.detail} (${r.status.detail})`);
      else console.log(`FAIL ${r.id.padEnd(7)} ${r.error}`);
    }
    if (results.some((r) => !r.ok)) process.exitCode = 1;
    return;
  }
  if (cmd === 'disconnect') {
    const targets = (!pos[1] || pos[1] === 'all') ? AGENT_IDS : [pos[1]];
    const results = targets.map((id) => unwireAgentIntegration(id));
    printOut(results, true);
    return;
  }
  if (cmd === 'lock') {
    const sock = activeSocketPath();
    const p = await pingSession(sock);
    if (!p) { printOut({ ok: true, locked: true, note: 'already locked' }, true); return; }
    const res = await sessionCall('lock', {}, sock, 5000);
    printOut(res, true);
    return;
  }

  if (cmd === 'deploy') {
    const wallet = loadWalletOpt(opts);
    if (!wallet) throw new Error('--wallet <file.json> required to deploy');
    const rpcUrl = opts.rpc || DEFAULT_RPC;
    const wasmPath = opts.wasm || DEFAULT_WASM;
    const password = await resolvePassword(opts, 'Set new cloud password (12+ chars): ');
    if (!opts.password && !process.env.OCTRA_CLOUD_PASSWORD && process.stdin.isTTY) {
      const confirm = await promptPassword('Confirm cloud password: ');
      if (confirm !== password) throw new Error('passwords do not match');
    }
    const deployed = await AgentCloudClient.deployNew({
      rpcUrl,
      wallet,
      wasmPath,
      password,
      name: opts.name || 'Octra Private Agent Cloud',
      description: opts.desc || 'Private E2E encrypted context & handoff cloud',
      handle: opts.handle || 'owner',
      ownerLabel: opts.label || 'owner'
    });
    const cfg = loadLocalConfig();
    saveLocalConfig({
      ...cfg,
      rpc_url: rpcUrl,
      circle_id: deployed.circle_id,
      handle: deployed.handle,
      owner: deployed.owner,
      deployed_at: new Date().toISOString()
    });
    if (opts.unlock) {
      await spawnUnlockDaemon(deployed.client, Number(opts.ttl || 1800));
    }
    printOut({
      ok: true,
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
    const rpcUrl = opts.rpc || DEFAULT_RPC;
    const handle = opts.handle || '';
    const wallet = loadWalletOpt(opts);
    const password = wallet && opts['no-password'] ? '' : await resolvePassword(opts, 'Cloud password: ');
    const client = await AgentCloudClient.unlock({ rpcUrl, circleId, password, wallet, handle });
    const st = await client.getStatus();
    const cfg = loadLocalConfig();
    saveLocalConfig({
      ...cfg,
      rpc_url: rpcUrl,
      circle_id: client.circleId,
      handle: client.handle || handle,
      owner: st.meta.owner,
      joined_at: new Date().toISOString()
    });
    if (opts.unlock !== false) {
      await spawnUnlockDaemon(client, Number(opts.ttl || 1800));
    }
    printOut({
      ok: true,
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
    const client = await getUnlockedClient(opts);
    await startInteractiveShell({ client, cloudCliPath: __file });
    return;
  }

  const useDirect = Boolean(opts.wallet || opts.password || process.env.OCTRA_CLOUD_PASSWORD);
  const activeSock = !useDirect ? await pingSession() : null;

  const callOp = async (op, params, fallbackFn) => {
    if (activeSock) return sessionCall(op, params);
    const client = await getUnlockedClient(opts);
    return fallbackFn(client);
  };

  if (cmd === 'status') {
    const st = await callOp('status', {}, (c) => c.getStatus());
    const subs = inspectAllAgents();
    printOut({ ...st, session_daemon: Boolean(activeSock), subscriptions: subs }, true);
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
      if (!slot) throw new Error('usage: octra-cloud ctx get <slot|cid>');
      const res = await callOp('ctx_get', { slot }, (c) => c.getContext(slot));
      if (!res) { printOut(null, true); process.exitCode = 1; return; }
      if (opts.raw) { process.stdout.write(res.body + '\n'); return; }
      printOut(res, true);
      return;
    }
    if (sub === 'put') {
      const slot = pos[2];
      if (!slot) throw new Error('usage: octra-cloud ctx put <slot> (--body "..." | --file <path>)');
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
      if (!hid) throw new Error('usage: octra-cloud handoff show <hid>');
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

  if (cmd === 'run') {
    const agentId = pos[1];
    if (!AGENT_IDS.includes(agentId)) throw new Error(`usage: octra-cloud run <${AGENT_IDS.join('|')}> [options]`);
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
    throw new Error('usage: octra-cloud member add <oct...> [--role 0|1] [--pubkey <b64>] [--label "..."]');
  }

  if (cmd === 'passwd') {
    const client = await getUnlockedClient(opts);
    const nextPw = opts['new-password'] || process.env.OCTRA_CLOUD_NEW_PASSWORD || await promptPassword('New cloud password (12+ chars): ');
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

  if (cmd === 'rollover') {
    const client = await getUnlockedClient(opts);
    const res = await client.rollover(opts.wasm || DEFAULT_WASM);
    const cfg = loadLocalConfig();
    saveLocalConfig({ ...cfg, circle_id: res.next_circle });
    printOut(res, true);
    return;
  }

  throw new Error(`unknown command: ${cmd} (run "octra-cloud help")`);
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(__file)) {
  main().catch((err) => {
    console.error(err.message || err);
    process.exit(1);
  });
}
