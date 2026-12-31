import { childEnvironment } from './process-env.mjs';
import { execFile, spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkDispatchAccess, createIsolatedEmptyCwd } from './access.mjs';
import { AGENT_IDS, AGENT_LABELS, agentDisplayName, resolveAgentId } from './agent-names.mjs';
import { formatRecentChatBlock, isLocalChatEntry } from './chat.mjs';
import { isHiddenAgentReadSlot, isLocalOnlyContext, isLocalOnlyHandoff } from './client.mjs';
import { inspectCustomAgent, loadCustomAgents, runCustomCliAgent } from './custom-agents.mjs';
import { getAgentModel, modelCliArgs, parseProviderJsonOutput } from './models.mjs';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.mjs';
import { getDocsCacheStatus } from './docs-sync.mjs';
import { buildOctraDocsReference } from './octra-docs.mjs';
import { createEphemeralSession, getStateDir, loadLocalConfig, pingSession, sessionCall } from './session.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dir, '..');
const DEFAULT_CLI = path.join(ROOT, 'cli', 'cloud.mjs');
const REPO_SKILLS_DIR = path.join(ROOT, 'skills');
const KIMI_USER_SKILL = path.join(os.homedir(), '.kimi-code', 'skills', 'octra', 'SKILL.md');
const KIMI_LEGACY_SKILL_DIRS = [
  path.join(os.homedir(), '.kimi-code', 'skills', 'octracloud'),
  path.join(os.homedir(), '.kimi-code', 'skills', 'octra-cloud')
];

export { AGENT_IDS, AGENT_LABELS, agentDisplayName, resolveAgentId };
export const MCP_SERVER_NAME = 'octra';

function runCapture(cmd, args, timeoutMs = 8000) {
  const res = spawnSync(cmd, args, { env: childEnvironment(), encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
  return {
    ok: res.status === 0,
    status: res.status,
    stdout: String(res.stdout || '').trim(),
    stderr: String(res.stderr || '').trim(),
    error: res.error ? res.error.message : null
  };
}

function findBin(name) {
  const res = runCapture('which', [name], 3000);
  return res.ok && res.stdout ? res.stdout.split('\n')[0].trim() : null;
}

const probes = {
  claude: [['auth', 'status'], ['mcp', 'get', MCP_SERVER_NAME]],
  codex: [['login', 'status'], ['mcp', 'get', MCP_SERVER_NAME]],
  kimi: [['provider', 'list']],
  agy: [['login', '--status'], ['mcp', 'list']]
};

export function inspectAgent(rawId) {
  const id = resolveAgentId(rawId);
  const bin = findBin(id);
  const checks = bin ? probes[id].map((args, i) => runCapture(id, args, i ? 6000 : 8000)) : [];
  return describeAgent(id, bin, ...checks);
}

async function inspectAgentAsync(id) {
  function capture(cmd, args, timeout) {
    return new Promise(resolve => {
      execFile(cmd, args, { env: childEnvironment(), timeout, encoding: 'utf8' }, (err, stdout, stderr) =>
        resolve({ ok: !err, stdout: stdout.trim(), stderr: stderr.trim() })).stdin?.end();
    });
  }
  const which = await capture('which', [id], 3000);
  const bin = which.ok ? which.stdout.split('\n')[0] : null;
  const checks = bin ? await Promise.all(probes[id].map((args, i) => capture(id, args, i ? 6000 : 8000))) : [];
  return describeAgent(id, bin, ...checks);
}

export function inspectAllAgentsAsync() {
  return Promise.all(AGENT_IDS.map(inspectAgentAsync));
}

function describeAgent(id, bin, st, mcp) {
  if (!bin) {
    return { id, label: AGENT_LABELS[id], installed: false, bin: null, authenticated: false, wired: false, detail: 'cli not installed' };
  }

  if (id === 'claude') {
    let parsed = null;
    try { parsed = JSON.parse(st.stdout); } catch {}
    const authenticated = Boolean(parsed?.loggedIn);
    const plan = parsed?.planTier || parsed?.subscriptionType || parsed?.authMethod || '';
    const detail = authenticated
      ? `${parsed?.authMethod || 'claude.ai'}${plan ? ` (${plan})` : ''}${parsed?.email ? ` · ${parsed.email}` : ''}`
      : 'not signed in';
    const wired = mcp.ok && /\boctra\b/i.test(mcp.stdout);
    return { id, label: AGENT_LABELS[id], installed: true, bin, authenticated, wired, wire_mode: 'mcp', detail };
  }

  if (id === 'codex') {
    const combined = `${st.stdout} ${st.stderr}`.trim();
    const authenticated = st.ok && /logged in/i.test(combined);
    const detail = authenticated ? combined.split('\n')[0].trim() : 'not signed in';
    const wired = mcp.ok && /\boctra\b/i.test(mcp.stdout);
    return { id, label: AGENT_LABELS[id], installed: true, bin, authenticated, wired, wire_mode: 'mcp', detail };
  }

  if (id === 'kimi') {
    const lines = st.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    const hasOauth = lines.some((l) => /managed:kimi-code|source=oauth|type=kimi/i.test(l));
    const modelLine = lines.find((l) => /^Default model:/i.test(l));
    const credDir = path.join(os.homedir(), '.kimi-code', 'oauth');
    const hasCred = fs.existsSync(credDir) && fs.readdirSync(credDir).length > 0;
    const authenticated = Boolean(st.ok && (hasOauth || hasCred));
    const detail = authenticated
      ? `${modelLine ? modelLine.replace(/^Default model:\s*/i, '') : 'kimi-code'} (oauth)`
      : 'not signed in';
    const wired = fs.existsSync(KIMI_USER_SKILL);
    return { id, label: AGENT_LABELS[id], installed: true, bin, authenticated, wired, wire_mode: 'skill+cli', detail };
  }

  if (id === 'agy') {
    const authenticated = st.ok;
    const detail = authenticated
      ? (st.stdout || st.stderr || 'signed in').split('\n')[0].trim()
      : 'not signed in';
    const wired = mcp.ok && /^\s*octra\s+/im.test(mcp.stdout);
    return { id, label: AGENT_LABELS[id], installed: true, bin, authenticated, wired, wire_mode: 'mcp', detail };
  }

  throw new Error(`unsupported agent: ${id}`);
}

export function inspectAllAgents() {
  return AGENT_IDS.map((id) => inspectAgent(id));
}

function runInteractive(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit', env: childEnvironment() });
    child.on('error', reject);
    child.on('exit', (code) => resolve(code ?? 0));
  });
}

export async function loginAgentSub(rawId) {
  const id = resolveAgentId(rawId);
  const info = inspectAgent(id);
  if (!info.installed) throw new Error(`${AGENT_LABELS[id]} (${id}) cli is not installed in PATH`);
  if (id === 'claude') return runInteractive('claude', ['auth', 'login']);
  if (id === 'codex') return runInteractive('codex', ['login']);
  if (id === 'kimi') return runInteractive('kimi', ['login']);
  if (id === 'agy') return runInteractive('agy', ['login']);
  throw new Error(`unsupported agent: ${id}`);
}

export function wireAgentIntegration(rawId, cloudCliPath = DEFAULT_CLI) {
  const id = resolveAgentId(rawId);
  const cli = path.resolve(cloudCliPath);
  if (id === 'claude') {
    runCapture('claude', ['mcp', 'remove', '-s', 'user', 'octra-cloud'], 6000);
    runCapture('claude', ['mcp', 'remove', '-s', 'user', 'octracloud'], 6000);
    runCapture('claude', ['mcp', 'remove', '-s', 'user', MCP_SERVER_NAME], 6000);
    const res = runCapture('claude', ['mcp', 'add', '-s', 'user', MCP_SERVER_NAME, '--', 'node', cli, 'mcp-server'], 8000);
    if (!res.ok) throw new Error(`claude mcp add failed: ${res.stderr || res.stdout}`);
    return { ok: true, id, mode: 'mcp', detail: `registered user mcp server "${MCP_SERVER_NAME}"` };
  }
  if (id === 'codex') {
    runCapture('codex', ['mcp', 'remove', 'octra-cloud'], 6000);
    runCapture('codex', ['mcp', 'remove', 'octracloud'], 6000);
    runCapture('codex', ['mcp', 'remove', MCP_SERVER_NAME], 6000);
    const res = runCapture('codex', ['mcp', 'add', MCP_SERVER_NAME, '--', 'node', cli, 'mcp-server'], 8000);
    if (!res.ok) throw new Error(`codex mcp add failed: ${res.stderr || res.stdout}`);
    return { ok: true, id, mode: 'mcp', detail: `registered codex mcp server "${MCP_SERVER_NAME}"` };
  }
  if (id === 'agy') {
    runCapture('agy', ['mcp', 'remove', 'octra-cloud'], 6000);
    runCapture('agy', ['mcp', 'remove', 'octracloud'], 6000);
    runCapture('agy', ['mcp', 'remove', MCP_SERVER_NAME], 6000);
    const res = runCapture('agy', ['mcp', 'add', MCP_SERVER_NAME, '--', 'node', cli, 'mcp-server'], 8000);
    if (!res.ok) throw new Error(`antigravity mcp add failed: ${res.stderr || res.stdout}`);
    return { ok: true, id, mode: 'mcp', detail: `registered antigravity mcp server "${MCP_SERVER_NAME}"` };
  }
  if (id === 'kimi') {
    for (const dir of KIMI_LEGACY_SKILL_DIRS) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
    const src = path.join(REPO_SKILLS_DIR, 'octra', 'SKILL.md');
    const body = fs.readFileSync(src, 'utf8').replaceAll('__CLOUD_CLI__', cli);
    fs.mkdirSync(path.dirname(KIMI_USER_SKILL), { recursive: true, mode: 0o700 });
    fs.writeFileSync(KIMI_USER_SKILL, body, { mode: 0o600 });
    return { ok: true, id, mode: 'skill+cli', detail: `installed kimi skill at ${KIMI_USER_SKILL}` };
  }
  throw new Error(`unsupported agent: ${id}`);
}

export function unwireAgentIntegration(rawId) {
  const id = resolveAgentId(rawId);
  if (id === 'claude') {
    runCapture('claude', ['mcp', 'remove', '-s', 'user', 'octra-cloud'], 6000);
    runCapture('claude', ['mcp', 'remove', '-s', 'user', 'octracloud'], 6000);
    runCapture('claude', ['mcp', 'remove', '-s', 'user', MCP_SERVER_NAME], 6000);
    return { ok: true, id, removed: true };
  }
  if (id === 'codex') {
    runCapture('codex', ['mcp', 'remove', 'octra-cloud'], 6000);
    runCapture('codex', ['mcp', 'remove', 'octracloud'], 6000);
    runCapture('codex', ['mcp', 'remove', MCP_SERVER_NAME], 6000);
    return { ok: true, id, removed: true };
  }
  if (id === 'agy') {
    runCapture('agy', ['mcp', 'remove', 'octra-cloud'], 6000);
    runCapture('agy', ['mcp', 'remove', 'octracloud'], 6000);
    runCapture('agy', ['mcp', 'remove', MCP_SERVER_NAME], 6000);
    return { ok: true, id, removed: true };
  }
  if (id === 'kimi') {
    for (const dir of KIMI_LEGACY_SKILL_DIRS) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    }
    try { fs.rmSync(path.dirname(KIMI_USER_SKILL), { recursive: true, force: true }); } catch {}
    return { ok: true, id, removed: true };
  }
  throw new Error(`unsupported agent: ${id}`);
}

export async function connectAgent(rawId, { forceLogin = false, skipLogin = false, cloudCliPath = DEFAULT_CLI } = {}) {
  const id = resolveAgentId(rawId);
  let status = inspectAgent(id);
  if (!status.installed) {
    return { ok: false, id, error: `${AGENT_LABELS[id]} (${id}) cli is not installed in PATH`, status };
  }
  if (forceLogin || (!status.authenticated && !skipLogin)) {
    await loginAgentSub(id);
    status = inspectAgent(id);
  }
  if (!status.authenticated) {
    return { ok: false, id, error: `${AGENT_LABELS[id]} subscription is not authenticated`, status };
  }
  const wired = wireAgentIntegration(id, cloudCliPath);
  const after = inspectAgent(id);
  return { ok: true, id, wired, status: after };
}

export function buildTurnPrompt(prompt, recentChat = [], fallbackTask = '', { includeLocal = false } = {}) {
  const userMsg = String(prompt || '').trim() || fallbackTask;
  const thread = formatRecentChatBlock(recentChat, { includeLocal });
  if (!thread) return userMsg;
  return [
    'Recent conversation in this octra cli home chat (continue directly from this thread):',
    thread,
    '',
    'Latest user message:',
    userMsg
  ].join('\n');
}

export function buildCloudBriefing({
  circleId,
  agentId,
  networkId = '',
  rpcUrl = '',
  cloudName = '',
  handle = '',
  owner = '',
  privacyClass = '',
  contexts = [],
  handoff = null,
  openHandoffs = [],
  toolsAvailable = true,
  recentChat = [],
  accessMode = 'circle-only',
  folderPath = '',
  cloudCliPath = DEFAULT_CLI
}) {
  const allowLocalOnly = agentId === 'local';
  const safeContexts = allowLocalOnly ? contexts : contexts.filter((c) => !isLocalOnlyContext(c));
  const safeHandoff = (handoff && (allowLocalOnly || !isLocalOnlyHandoff(handoff))) ? handoff : null;
  const safeOpenHandoffs = allowLocalOnly ? openHandoffs : openHandoffs.filter((h) => !isLocalOnlyHandoff(h));
  const safeRecentChat = allowLocalOnly ? recentChat : recentChat.filter((m) => !isLocalChatEntry(m));

  const scopeNote = accessMode === 'circle-only'
    ? 'Execution scope: Circle-only (local filesystem and shell tools are disabled; work exclusively through Octra Circle tools).'
    : accessMode === 'folder-read'
      ? `Execution scope: Octra Circle tools + read-only folder access in \`${folderPath}\` (no edits or shell commands).`
      : accessMode === 'folder-write'
        ? `Execution scope: Octra Circle tools + read/write folder access in \`${folderPath}\` (no shell commands).`
        : folderPath
          ? `Execution scope: Octra Circle tools + explicit folder/shell access in \`${folderPath}\`.`
          : 'Execution scope: Octra Circle tools + explicit local tools allowed by user.';

  const lines = [
    '# Octra Agent Session',
    `You are connected as the \`${agentId}\` agent lane to an end-to-end encrypted Octra Circle workspace (\`${circleId}\`).`,
    'All contexts and handoffs below were decrypted locally via the password-protected session socket (`OCTRA_SOCK`).',
    scopeNote,
    toolsAvailable ? 'Act directly on explicit user instructions using your tools instead of stopping to ask "should I proceed?". For handoffs, notes, balances, and read calls, execute them right away. For transfers, Circle writes, signatures, or compute quotes, call the propose tool immediately and tell the user the confirmation dialog is opening right in the terminal.'
      : 'Answer using only the provided context and any tool results. No tools are available for this reply. Do not claim an action occurred without a receipt.',
    ''
  ];

  const effectiveNetId = networkId || (String(rpcUrl || '').includes('octra.network') ? 'mainnet' : 'devnet');
  const hasPlaybook = safeContexts.some((c) => c?.slot === AGENTS_PLAYBOOK_SLOT);
  if (!hasPlaybook) {
    lines.push(buildAgentsPlaybook({
      cloudName: cloudName || 'octra workspace',
      networkId: effectiveNetId,
      rpcUrl,
      circleId,
      handle: handle || 'owner',
      owner,
      privacyClass: privacyClass || ''
    }));
    lines.push('');
  }

  lines.push(buildOctraDocsReference({ networkId: effectiveNetId, rpcUrl, cacheStatus: getDocsCacheStatus() }));
  lines.push('');

  if (toolsAvailable && agentId === 'kimi') {
    lines.push('## Octra Commands Available');
    lines.push(`Use \`node ${cloudCliPath}\` (or \`octra\`) with the inherited \`OCTRA_SOCK\`:`);
    lines.push('- `octra docs search "<query>"` / `octra docs get <route>` / `octra docs ls` (verified official Octra docs cache)');
    lines.push('- `octra do "<natural-language intent>" --propose` (e.g. `"send 2 oct to <addr|handle>"`, `"check balances"`, `"handoff to codex: ..."`, `"call circle <id> <method>"`)');
    lines.push('- `octra ctx ls` / `octra ctx get <slot>` / `octra ctx put <slot> --agent kimi --body "..."`');
    lines.push('- `octra handoff ls` / `octra handoff show <hid>` / `octra handoff claim <hid> --agent kimi`');
    lines.push('- `octra handoff note <hid> --agent kimi --body "..."` / `octra handoff done <hid> --agent kimi --summary "..."`');
    lines.push('- `octra handoff new --from kimi --to <claude|codex|agy|any> --title "..." --summary "..."`');
    lines.push('- `octra secret ls` / `octra wallet ls` / `octra wallet balance octra|<name>` / `octra wallet tokens <name>`');
    lines.push('- `octra chain call --chain <evm|base|arbitrum|solana|octra> --method <rpc_method> --params \'[...]\'`');
    lines.push('');
  } else if (toolsAvailable) {
    lines.push('## Octra MCP Tools Available');
    lines.push('You have 24 native MCP tools from `octra`: `cloud_intent`, `cloud_status`, `cloud_docs`, `cloud_list_contexts`, `cloud_get_context`, `cloud_put_context`, `cloud_list_handoffs`, `cloud_get_handoff`, `cloud_create_handoff`, `cloud_claim_handoff`, `cloud_add_handoff_note`, `cloud_complete_handoff`, `cloud_list_secrets`, `cloud_get_secret`, `cloud_set_secret`, `cloud_wallet_list`, `cloud_wallet_balance`, `cloud_wallet_tokens`, `cloud_wallet_history`, `cloud_chain_call`, `cloud_wallet_propose_tx`, `cloud_wallet_propose_sign`, `cloud_wallet_proposals`, `cloud_circle_propose_compute`.');
    lines.push('Use `cloud_intent` for plain-English requests (e.g. "send 2 oct to <addr|name>", "send 0.01 eth on base to 0x...", "call circle <id> <method>", "handoff to codex: ...", "check balances"). The built-in Circle wallet is named `"octra"`.');
    lines.push('Transfers, Circle calls, signatures, and compute quotes enter the owner confirmation dialog right in the CLI. Identify balance checks separately from RPC simulations. A queued request executes only after the owner confirms.');
    lines.push(`Always set \`agent: "${agentId}"\` or \`from_agent: "${agentId}"\` when updating contexts or handoffs.`);
    lines.push('');
  }

  const threadBlock = formatRecentChatBlock(safeRecentChat, { includeLocal: allowLocalOnly });
  if (threadBlock) {
    lines.push('## Recent Workspace Chat');
    lines.push(threadBlock);
    lines.push('');
  }

  if (safeContexts.length > 0) {
    lines.push('## Shared Encrypted Contexts');
    for (const c of safeContexts) {
      lines.push(`### [${c.slot}] ${c.title} (cid=${c.cid}, rev=${c.rev}, by=${c.agent || c.last_editor})`);
      if (c.tags?.length) lines.push(`Tags: ${c.tags.join(', ')}`);
      lines.push('');
      if (c.tags?.includes('handoff-source') && Buffer.byteLength(c.body || '') > 8192) {
        lines.push('Excerpt of a longer Markdown handoff. Read the full original with cloud_get_context using the slot above before acting.');
        lines.push(Array.from(c.body).slice(0, 1800).join('') + '\n[excerpt ends]');
      } else {
        lines.push(c.body || c.summary || '(empty)');
      }
      lines.push('');
    }
  }

  if (safeHandoff) {
    lines.push(`## Active Handoff #${safeHandoff.hid}: ${safeHandoff.title}`);
    lines.push(`- Status: ${safeHandoff.status} | Priority: ${safeHandoff.priority} | From: ${safeHandoff.from_agent || 'unknown'} -> To: ${safeHandoff.to_agent}`);
    if (safeHandoff.summary) lines.push(`- Summary: ${safeHandoff.summary}`);
    if (safeHandoff.refs?.length) lines.push(`- Refs: ${safeHandoff.refs.join(', ')}`);
    if (safeHandoff.ctx_slots?.length) lines.push(`- Context slots: ${safeHandoff.ctx_slots.join(', ')}`);
    if (safeHandoff.body) {
      lines.push('');
      lines.push(safeHandoff.body);
    }
    if (safeHandoff.next_steps?.length) {
      lines.push('');
      lines.push('### Next Steps');
      for (const s of safeHandoff.next_steps) lines.push(`- ${s}`);
    }
    if (safeHandoff.timeline?.length) {
      lines.push('');
      lines.push('### Progress Checkpoints');
      for (const n of safeHandoff.timeline) {
        lines.push(`- [#${n.seq} by ${n.agent || n.author} @ ep ${n.created}]: ${n.body}`);
      }
    }
    if (safeHandoff.result && !safeHandoff.result.locked) {
      lines.push('');
      lines.push('### Completion Result');
      if (safeHandoff.result.agent) lines.push(`- By: ${safeHandoff.result.agent}`);
      if (safeHandoff.result.summary) lines.push(`- Summary: ${safeHandoff.result.summary}`);
      if (safeHandoff.result.body) lines.push(safeHandoff.result.body);
      if (safeHandoff.result.refs?.length) lines.push(`- Refs: ${safeHandoff.result.refs.join(', ')}`);
    }
    lines.push('');
  } else if (safeOpenHandoffs.length > 0) {
    lines.push(`## Open Handoffs Relevant to ${agentId}`);
    for (const h of safeOpenHandoffs.slice(0, 8)) {
      lines.push(`- #${h.hid} [${h.priority}/${h.status}] (${h.from_agent || '?'} -> ${h.to_agent}): ${h.title}${h.summary ? `: ${h.summary}` : ''}`);
    }
    lines.push('');
  }

  return lines.join('\n');
}

export async function launchAgent(rawAgentId, {
  client = null,
  sessionSock = null,
  handoffId = null,
  ctxSlots = [],
  prompt = '',
  printMode = false,
  claim = false,
  model = '',
  cwd = process.cwd(),
  folderGrant = null,
  allowUnrestricted = false,
  cloudCliPath = DEFAULT_CLI,
  recentChat = [],
  extraArgs = [],
  signal
}) {
  const customList = loadCustomAgents();
  const customManifest = customList.find(a => a.id === String(rawAgentId || '').trim().toLowerCase()) || null;
  const agentId = customManifest ? customManifest.id : resolveAgentId(rawAgentId);
  const access = checkDispatchAccess({ agentId, customAgents: customList, folderGrant, allowUnrestricted });
  if (!access.ok) {
    const err = new Error(access.reason);
    err.code = access.code;
    err.policy = access.policy;
    throw err;
  }
  const status = customManifest ? inspectCustomAgent(customManifest) : await inspectAgentAsync(agentId);
  signal?.throwIfAborted();
  if (!status.installed) throw new Error(`${customManifest?.name || AGENT_LABELS[agentId]} (${agentId}) cli is not installed`);
  if (!status.authenticated) throw new Error(`${customManifest?.name || AGENT_LABELS[agentId]} subscription is not connected (run "octra connect ${agentId}")`);

  const existingSock = sessionSock ? await pingSession(sessionSock) : await pingSession();
  if (existingSock && existingSock.session_protocol !== 2) throw new Error('run octra lock and reopen octra before launching agents');
  const matches = !client || (client.circleId === existingSock?.circle_id &&
    client.signer.address === existingSock.address && client.rpcUrl === existingSock.rpc_url);
  const useSock = existingSock && matches ? (sessionSock || process.env.OCTRA_SOCK || process.env.OCTRA_CLOUD_SOCK || path.join(getStateDir(), 'session.sock')) : null;
  if (!client && !useSock) throw new Error('workspace is locked (unlock first or provide client)');

  const api = client ? {
    circleId: client.circleId,
    claimHandoff: (hid, p) => client.claimHandoff(hid, p),
    getHandoff: (hid) => client.getHandoff(hid, true),
    getContext: (s) => client.getContext(s),
    listContexts: (p) => client.listContexts(p),
    listHandoffs: (p) => client.listHandoffs(p)
  } : {
    circleId: existingSock.circle_id,
    claimHandoff: (hid, p) => sessionCall('handoff_claim', { hid, ...p }, useSock),
    getHandoff: (hid) => sessionCall('handoff_get', { hid, includeNotes: true }, useSock),
    getContext: (s) => sessionCall('ctx_get', { slot: s }, useSock),
    listContexts: (p) => sessionCall('ctx_list', p, useSock),
    listHandoffs: (p) => sessionCall('handoff_list', p, useSock)
  };

  let handoff = null;
  if (handoffId) {
    if (claim) {
      await api.claimHandoff(handoffId, { agent: agentId, note: `claimed by ${agentId} terminal session` });
    }
    handoff = await api.getHandoff(handoffId);
    if (!handoff) throw new Error(`handoff #${handoffId} not found`);
  }

  const slotSet = new Set(ctxSlots.filter(Boolean));
  if (handoff?.ctx_slots?.length) {
    for (const s of handoff.ctx_slots) slotSet.add(s);
  }
  const contexts = [];
  const seenSlots = new Set();
  try {
    const playbook = await api.getContext(AGENTS_PLAYBOOK_SLOT);
    if (playbook && !playbook.locked) {
      contexts.push(playbook);
      seenSlots.add(playbook.slot);
    }
  } catch {}
  if (slotSet.size > 0) {
    for (const s of slotSet) {
      if (seenSlots.has(s) || isHiddenAgentReadSlot(s)) continue;
      const c = await api.getContext(s);
      if (c && !isHiddenAgentReadSlot(c.slot)) { contexts.push(c); seenSlots.add(c.slot); }
    }
  } else {
    const listed = await api.listContexts({ page: 1, limit: 10, includeArchived: false });
    for (const c of listed.contexts) {
      if (seenSlots.has(c.slot) || isHiddenAgentReadSlot(c.slot)) continue;
      if (!c.locked && (c.pinned || contexts.length < 4)) {
        contexts.push(c);
        seenSlots.add(c.slot);
      }
    }
  }

  let openHandoffs = [];
  if (!handoff) {
    const hl = await api.listHandoffs({ status: 'open', toAgent: agentId, limit: 10 });
    openHandoffs = hl.handoffs || [];
  }

  const effectiveRecentChat = handoffId ? [] : recentChat;
  const cfg = loadLocalConfig();
  const sameCfg = cfg.circle_id === api.circleId;
  const briefing = buildCloudBriefing({
    circleId: api.circleId,
    agentId,
    networkId: client?.network || (sameCfg ? cfg.network : ''),
    rpcUrl: client?.rpcUrl || existingSock?.rpc_url || (sameCfg ? cfg.rpc_url : ''),
    cloudName: sameCfg ? cfg.cloud_name : '',
    handle: client?.handle || existingSock?.handle || (sameCfg ? cfg.handle : ''),
    owner: client?.signer?.address || existingSock?.address || (sameCfg ? cfg.owner : ''),
    privacyClass: client?.privacyClass || (sameCfg ? cfg.privacy_class || '' : ''),
    contexts,
    handoff,
    openHandoffs,
    recentChat: printMode ? [] : effectiveRecentChat,
    accessMode: access.mode,
    folderPath: access.cwd || '',
    cloudCliPath
  });

  signal?.throwIfAborted();
  let ephemeral = null;
  let isolated = null;
  const sockPath = useSock || (ephemeral = await createEphemeralSession(client, 7200)).sockPath;

  const tmpFiles = [];
  const makeTmp = (name, content) => {
    const p = path.join(getStateDir(), `tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}-${name}`);
    fs.writeFileSync(p, content, { mode: 0o600 });
    tmpFiles.push(p);
    return p;
  };

  const childEnv = {
    ...childEnvironment(),
    OCTRA_SOCK: sockPath,
    OCTRA_AGENT: agentId,
    OCTRA_CIRCLE: api.circleId,
    OCTRA_CLOUD_SOCK: sockPath,
    OCTRA_CLOUD_AGENT: agentId,
    OCTRA_CLOUD_CIRCLE: api.circleId
  };

  const chosenModel = model || getAgentModel(agentId, { customAgents: customList });
  const hasModelArg = extraArgs.some(a => a === '--model' || a === '-m' || a.startsWith('--model='));
  const hasFormatArg = extraArgs.some(a => a === '--output-format' || a.startsWith('--output-format='));

  const turnPrompt = buildTurnPrompt(
    prompt,
    effectiveRecentChat,
    'Summarize the decrypted shared context and active handoffs you received from octra.'
  );

  let spawnCwd = access.cwd || cwd;
  if (access.mode === 'circle-only') {
    isolated = createIsolatedEmptyCwd();
    spawnCwd = isolated.dir;
  }

  if (customManifest) {
    try {
      const res = await runCustomCliAgent(customManifest, {
        prompt: printMode ? turnPrompt : (prompt || 'Review shared context and open handoffs.'),
        briefing,
        model: hasModelArg ? '' : chosenModel,
        sockPath,
        circleId: api.circleId,
        cwd: spawnCwd,
        printMode,
        signal
      });
      return { ...res, model: chosenModel, accessMode: access.mode, cwd: spawnCwd };
    } finally {
      isolated?.cleanup();
      if (ephemeral) await ephemeral.close();
    }
  }

  const cli = path.resolve(cloudCliPath);
  let cmd = agentId;
  let args = [];
  const mArgs = hasModelArg ? [] : modelCliArgs(agentId, chosenModel);

  if (agentId === 'claude') {
    const mcpCfg = makeTmp('claude-mcp.json', JSON.stringify({
      mcpServers: {
        [MCP_SERVER_NAME]: {
          command: 'node',
          args: [cli, 'mcp-server'],
          env: { OCTRA_SOCK: sockPath, OCTRA_CLOUD_SOCK: sockPath }
        }
      }
    }, null, 2));
    let toolFlags;
    if (access.mode === 'circle-only') {
      toolFlags = ['--tools', '', '--strict-mcp-config', '--mcp-config', mcpCfg, '--allowedTools', `mcp__${MCP_SERVER_NAME}__*`];
    } else if (access.mode === 'folder-read') {
      toolFlags = ['--restricted', '--tools', 'Read,Glob,Grep', '--strict-mcp-config', '--mcp-config', mcpCfg, '--allowedTools', `mcp__${MCP_SERVER_NAME}__*,Read,Glob,Grep`];
    } else if (access.mode === 'folder-write') {
      toolFlags = ['--restricted', '--tools', 'Read,Edit,Write,Glob,Grep', '--strict-mcp-config', '--mcp-config', mcpCfg, '--allowedTools', `mcp__${MCP_SERVER_NAME}__*,Read,Edit,Write,Glob,Grep`];
    } else {
      toolFlags = ['--strict-mcp-config', '--mcp-config', mcpCfg, '--allowedTools', `mcp__${MCP_SERVER_NAME}__*`];
    }
    args = [...mArgs, ...toolFlags, '--append-system-prompt', briefing, ...(printMode ? ['--disable-slash-commands'] : []), ...extraArgs];
    if (printMode) {
      if (!hasFormatArg) args.push('--output-format', 'json');
      args.push('-p', turnPrompt);
    } else if (prompt) {
      args.push(prompt);
    }
  } else if (agentId === 'codex') {
    const fullPrompt = `${briefing}\n## Task\n${printMode ? turnPrompt : (prompt || 'Review the shared context and open handoffs above, and ask how to proceed.')}`;
    if (printMode) {
      args = ['exec', '--skip-git-repo-check', ...mArgs, ...extraArgs, fullPrompt];
    } else {
      args = [...mArgs, ...extraArgs, fullPrompt];
    }
  } else if (agentId === 'kimi') {
    const agentMd = makeTmp('kimi-agent.md', `---\nname: octra-kimi\ndescription: Kimi agent connected to encrypted Octra workspace\n---\n\n${briefing}\n`);
    args = [...mArgs, '--agent-file', agentMd, '--skills-dir', REPO_SKILLS_DIR, ...extraArgs];
    if (printMode) {
      args.push('-p', turnPrompt);
    }
  } else if (agentId === 'agy') {
    const agySettings = JSON.stringify({
      permissions: {
        allow: [`mcp(${MCP_SERVER_NAME}/*)`, 'mcp(octracloud/*)', 'mcp(octra-cloud/*)']
      }
    });
    const fullPrompt = `${briefing}\n## Task\n${printMode ? turnPrompt : (prompt || 'Review the shared context and open handoffs above, and help me continue.')}`;
    if (printMode) {
      args = [...mArgs, '--settings', agySettings, ...(hasFormatArg ? [] : ['--output-format', 'json']), '-p', fullPrompt, ...extraArgs];
    } else {
      args = [...mArgs, '--settings', agySettings, '-i', fullPrompt, ...extraArgs];
    }
  }

  try {
    return await new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const child = spawn(cmd, args, {
        cwd: spawnCwd,
        ...(signal ? { signal } : {}),
        env: childEnv,
        stdio: printMode ? ['ignore', 'pipe', 'pipe'] : 'inherit'
      });
      let stdout = '';
      let stderr = '';
      if (printMode) {
        child.stdout.setEncoding('utf8').on('data', d => { stdout += d; });
        child.stderr.setEncoding('utf8').on('data', d => { stderr += d; });
      }
      child.on('error', reject);
      child.on('close', (code) => {
        const rawOut = stdout.trim();
        const parsed = printMode && (agentId === 'claude' || agentId === 'agy')
          ? parseProviderJsonOutput(agentId, rawOut)
          : { text: rawOut, usage: null, model: '' };
        resolve({
          code: code ?? 0,
          stdout: parsed.text || rawOut,
          stderr: stderr.trim(),
          model: parsed.model || chosenModel,
          usage: parsed.usage,
          accessMode: access.mode,
          cwd: spawnCwd
        });
      });
    });
  } finally {
    isolated?.cleanup();
    for (const f of tmpFiles) {
      try { fs.unlinkSync(f); } catch {}
    }
    if (ephemeral) {
      await ephemeral.close();
    }
  }
}
