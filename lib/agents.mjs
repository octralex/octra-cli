import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createEphemeralSession, pingSession, sessionCall, STATE_DIR } from './session.mjs';

const __dir = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dir, '..');
const DEFAULT_CLI = path.join(ROOT, 'cli', 'cloud.mjs');
const REPO_SKILLS_DIR = path.join(ROOT, 'skills');
const KIMI_USER_SKILL = path.join(os.homedir(), '.kimi-code', 'skills', 'octra', 'SKILL.md');
const KIMI_LEGACY_SKILL_DIRS = [
  path.join(os.homedir(), '.kimi-code', 'skills', 'octracloud'),
  path.join(os.homedir(), '.kimi-code', 'skills', 'octra-cloud')
];

export const AGENT_IDS = ['claude', 'codex', 'kimi', 'agy'];
export const AGENT_LABELS = {
  claude: 'claude code',
  codex: 'codex',
  kimi: 'kimi',
  agy: 'antigravity'
};
export const MCP_SERVER_NAME = 'octra';

export function agentDisplayName(id) {
  const norm = resolveAgentId(id, false);
  return AGENT_LABELS[norm] || String(id || '');
}

export function resolveAgentId(raw, strict = true) {
  const k = String(raw || '').trim().toLowerCase();
  if (k === 'claude' || k === 'claude-code' || k === 'claude code') return 'claude';
  if (k === 'codex' || k === 'codex-cli') return 'codex';
  if (k === 'kimi' || k === 'kimi-cli' || k === 'kimi-code') return 'kimi';
  if (k === 'agy' || k === 'antigravity') return 'agy';
  if (strict) throw new Error(`unsupported agent: ${raw} (expected claude, codex, kimi, antigravity)`);
  return k;
}

function runCapture(cmd, args, timeoutMs = 8000) {
  const res = spawnSync(cmd, args, { encoding: 'utf8', timeout: timeoutMs, stdio: ['ignore', 'pipe', 'pipe'] });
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

export function inspectAgent(rawId) {
  const id = resolveAgentId(rawId);
  const bin = findBin(id);
  if (!bin) {
    return { id, label: AGENT_LABELS[id], installed: false, bin: null, authenticated: false, wired: false, detail: 'cli not installed' };
  }

  if (id === 'claude') {
    const st = runCapture('claude', ['auth', 'status'], 8000);
    let parsed = null;
    try { parsed = JSON.parse(st.stdout); } catch {}
    const authenticated = Boolean(parsed?.loggedIn);
    const plan = parsed?.planTier || parsed?.subscriptionType || parsed?.authMethod || '';
    const detail = authenticated
      ? `${parsed?.authMethod || 'claude.ai'}${plan ? ` (${plan})` : ''}${parsed?.email ? ` · ${parsed.email}` : ''}`
      : 'not signed in';
    const mcp = runCapture('claude', ['mcp', 'get', MCP_SERVER_NAME], 6000);
    const wired = mcp.ok && /\boctra\b/i.test(mcp.stdout);
    return { id, label: AGENT_LABELS[id], installed: true, bin, authenticated, wired, wire_mode: 'mcp', detail };
  }

  if (id === 'codex') {
    const st = runCapture('codex', ['login', 'status'], 8000);
    const combined = `${st.stdout} ${st.stderr}`.trim();
    const authenticated = st.ok && /logged in/i.test(combined);
    const detail = authenticated ? combined.split('\n')[0].trim() : 'not signed in';
    const mcp = runCapture('codex', ['mcp', 'get', MCP_SERVER_NAME], 6000);
    const wired = mcp.ok && /\boctra\b/i.test(mcp.stdout);
    return { id, label: AGENT_LABELS[id], installed: true, bin, authenticated, wired, wire_mode: 'mcp', detail };
  }

  if (id === 'kimi') {
    const st = runCapture('kimi', ['provider', 'list'], 8000);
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
    const st = runCapture('agy', ['login', '--status'], 8000);
    const authenticated = st.ok;
    const detail = authenticated
      ? (st.stdout || st.stderr || 'signed in').split('\n')[0].trim()
      : 'not signed in';
    const mcp = runCapture('agy', ['mcp', 'list'], 6000);
    const wired = mcp.ok && /\boctra\b/i.test(mcp.stdout);
    return { id, label: AGENT_LABELS[id], installed: true, bin, authenticated, wired, wire_mode: 'mcp', detail };
  }

  throw new Error(`unsupported agent: ${id}`);
}

export function inspectAllAgents() {
  return AGENT_IDS.map((id) => inspectAgent(id));
}

function runInteractive(cmd, args) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit' });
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

export function buildCloudBriefing({ circleId, agentId, contexts = [], handoff = null, openHandoffs = [], cloudCliPath = DEFAULT_CLI }) {
  const lines = [
    '# Octra Agent Session',
    `You are connected as the \`${agentId}\` agent lane to an end-to-end encrypted Octra Circle workspace (\`${circleId}\`).`,
    'All contexts and handoffs below were decrypted locally via the password-protected session socket (`OCTRA_SOCK`).',
    ''
  ];

  if (agentId === 'kimi') {
    lines.push('## Octra Commands Available');
    lines.push(`Use \`node ${cloudCliPath}\` (or \`octra\`) with the inherited \`OCTRA_SOCK\`:`);
    lines.push('- `octra do "<natural-language intent>" --propose` (e.g. `"send 2 oct to <addr|handle>"`, `"check balances"`, `"handoff to codex: ..."`, `"call circle <id> <method>"`)');
    lines.push('- `octra ctx ls` / `octra ctx get <slot>` / `octra ctx put <slot> --agent kimi --body "..."`');
    lines.push('- `octra handoff ls` / `octra handoff show <hid>` / `octra handoff claim <hid> --agent kimi`');
    lines.push('- `octra handoff note <hid> --agent kimi --body "..."` / `octra handoff done <hid> --agent kimi --summary "..."`');
    lines.push('- `octra handoff new --from kimi --to <claude|codex|agy|any> --title "..." --summary "..."`');
    lines.push('- `octra secret ls` / `octra wallet ls` / `octra wallet balance octra|<name>` / `octra wallet tokens <name>`');
    lines.push('- `octra chain call --chain <evm|base|arbitrum|solana|octra> --method <rpc_method> --params \'[...]\'`');
    lines.push('');
  } else {
    lines.push('## Octra MCP Tools Available');
    lines.push('You have 21 native MCP tools from `octra`: `cloud_intent`, `cloud_status`, `cloud_list_contexts`, `cloud_get_context`, `cloud_put_context`, `cloud_list_handoffs`, `cloud_get_handoff`, `cloud_create_handoff`, `cloud_claim_handoff`, `cloud_add_handoff_note`, `cloud_complete_handoff`, `cloud_list_secrets`, `cloud_get_secret`, `cloud_set_secret`, `cloud_wallet_list`, `cloud_wallet_balance`, `cloud_wallet_tokens`, `cloud_chain_call`, `cloud_wallet_propose_tx`, `cloud_wallet_propose_sign`, `cloud_wallet_proposals`.');
    lines.push('Use `cloud_intent` for plain-English requests (e.g. "send 2 oct to <addr|name>", "send 0.01 eth on base to 0x...", "call circle <id> <method>", "handoff to codex: ...", "check balances"). The built-in Circle wallet is named `"octra"`.');
    lines.push('All OCT, Circle write, EVM, and Solana transfers or signatures are simulated first and queued for explicit owner approval in the TUI.');
    lines.push(`Always set \`agent: "${agentId}"\` or \`from_agent: "${agentId}"\` when updating contexts or handoffs.`);
    lines.push('');
  }

  if (contexts.length > 0) {
    lines.push('## Shared Encrypted Contexts');
    for (const c of contexts) {
      lines.push(`### [${c.slot}] ${c.title} (cid=${c.cid}, rev=${c.rev}, by=${c.agent || c.last_editor})`);
      if (c.tags?.length) lines.push(`Tags: ${c.tags.join(', ')}`);
      lines.push('');
      lines.push(c.body || c.summary || '(empty)');
      lines.push('');
    }
  }

  if (handoff) {
    lines.push(`## Active Handoff #${handoff.hid}: ${handoff.title}`);
    lines.push(`- Status: ${handoff.status} | Priority: ${handoff.priority} | From: ${handoff.from_agent || 'unknown'} -> To: ${handoff.to_agent}`);
    if (handoff.summary) lines.push(`- Summary: ${handoff.summary}`);
    if (handoff.refs?.length) lines.push(`- Refs: ${handoff.refs.join(', ')}`);
    if (handoff.ctx_slots?.length) lines.push(`- Context slots: ${handoff.ctx_slots.join(', ')}`);
    if (handoff.body) {
      lines.push('');
      lines.push(handoff.body);
    }
    if (handoff.next_steps?.length) {
      lines.push('');
      lines.push('### Next Steps');
      for (const s of handoff.next_steps) lines.push(`- ${s}`);
    }
    if (handoff.timeline?.length) {
      lines.push('');
      lines.push('### Progress Checkpoints');
      for (const n of handoff.timeline) {
        lines.push(`- [#${n.seq} by ${n.agent || n.author} @ ep ${n.created}]: ${n.body}`);
      }
    }
    if (handoff.result && !handoff.result.locked) {
      lines.push('');
      lines.push('### Completion Result');
      if (handoff.result.agent) lines.push(`- By: ${handoff.result.agent}`);
      if (handoff.result.summary) lines.push(`- Summary: ${handoff.result.summary}`);
      if (handoff.result.body) lines.push(handoff.result.body);
      if (handoff.result.refs?.length) lines.push(`- Refs: ${handoff.result.refs.join(', ')}`);
    }
    lines.push('');
  } else if (openHandoffs.length > 0) {
    lines.push(`## Open Handoffs Relevant to ${agentId}`);
    for (const h of openHandoffs.slice(0, 8)) {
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
  cwd = process.cwd(),
  cloudCliPath = DEFAULT_CLI,
  extraArgs = []
}) {
  const agentId = resolveAgentId(rawAgentId);
  const status = inspectAgent(agentId);
  if (!status.installed) throw new Error(`${AGENT_LABELS[agentId]} (${agentId}) cli is not installed`);
  if (!status.authenticated) throw new Error(`${AGENT_LABELS[agentId]} subscription is not connected (run "octra connect ${agentId}")`);

  const existingSock = sessionSock ? await pingSession(sessionSock) : await pingSession();
  const useSock = existingSock ? (sessionSock || process.env.OCTRA_SOCK || process.env.OCTRA_CLOUD_SOCK || path.join(STATE_DIR, 'session.sock')) : null;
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
  if (slotSet.size > 0) {
    for (const s of slotSet) {
      const c = await api.getContext(s);
      if (c) contexts.push(c);
    }
  } else {
    const listed = await api.listContexts({ page: 1, limit: 10, includeArchived: false });
    for (const c of listed.contexts) {
      if (!c.locked && (c.pinned || contexts.length < 3)) contexts.push(c);
    }
  }

  let openHandoffs = [];
  if (!handoff) {
    const hl = await api.listHandoffs({ status: 'open', toAgent: agentId, limit: 10 });
    openHandoffs = hl.handoffs || [];
  }

  const briefing = buildCloudBriefing({
    circleId: api.circleId,
    agentId,
    contexts,
    handoff,
    openHandoffs,
    cloudCliPath
  });

  let ephemeral = null;
  const sockPath = useSock || (ephemeral = await createEphemeralSession(client, 7200)).sockPath;

  const tmpFiles = [];
  const makeTmp = (name, content) => {
    const p = path.join(STATE_DIR, `tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}-${name}`);
    fs.writeFileSync(p, content, { mode: 0o600 });
    tmpFiles.push(p);
    return p;
  };

  const childEnv = {
    ...process.env,
    OCTRA_SOCK: sockPath,
    OCTRA_AGENT: agentId,
    OCTRA_CIRCLE: api.circleId,
    OCTRA_CLOUD_SOCK: sockPath,
    OCTRA_CLOUD_AGENT: agentId,
    OCTRA_CLOUD_CIRCLE: api.circleId
  };

  const cli = path.resolve(cloudCliPath);
  let cmd = agentId;
  let args = [];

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
    args = ['--append-system-prompt', briefing, '--mcp-config', mcpCfg, '--allowedTools', `mcp__${MCP_SERVER_NAME}__*`, ...extraArgs];
    if (printMode) {
      args.push('-p', prompt || 'Summarize the decrypted shared context and active handoffs you received from octra.');
    } else if (prompt) {
      args.push(prompt);
    }
  } else if (agentId === 'codex') {
    const fullPrompt = `${briefing}\n## Task\n${prompt || 'Review the shared context and open handoffs above, and ask how to proceed.'}`;
    if (printMode) {
      args = ['exec', '--skip-git-repo-check', ...extraArgs, fullPrompt];
    } else {
      args = [...extraArgs, fullPrompt];
    }
  } else if (agentId === 'kimi') {
    const agentMd = makeTmp('kimi-agent.md', `---\nname: octra-kimi\ndescription: Kimi agent connected to encrypted Octra workspace\n---\n\n${briefing}\n`);
    args = ['--agent-file', agentMd, '--skills-dir', REPO_SKILLS_DIR, ...extraArgs];
    if (printMode) {
      args.push('-p', prompt || 'Summarize the decrypted shared context and active handoffs you received from octra.');
    }
  } else if (agentId === 'agy') {
    const agySettings = JSON.stringify({
      permissions: {
        allow: [`mcp(${MCP_SERVER_NAME}/*)`]
      }
    });
    const fullPrompt = `${briefing}\n## Task\n${prompt || 'Review the shared context and open handoffs above, and help me continue.'}`;
    if (printMode) {
      args = ['--settings', agySettings, '-p', fullPrompt, ...extraArgs];
    } else {
      args = ['--settings', agySettings, '-i', fullPrompt, ...extraArgs];
    }
  }

  try {
    return await new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        cwd,
        env: childEnv,
        stdio: printMode ? ['ignore', 'pipe', 'pipe'] : 'inherit'
      });
      let stdout = '';
      let stderr = '';
      if (printMode) {
        child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
        child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
      }
      child.on('error', reject);
      child.on('exit', (code) => {
        resolve({ code: code ?? 0, stdout: stdout.trim(), stderr: stderr.trim() });
      });
    });
  } finally {
    for (const f of tmpFiles) {
      try { fs.unlinkSync(f); } catch {}
    }
    if (ephemeral) {
      await ephemeral.close();
    }
  }
}
