import crypto from 'node:crypto';
import path from 'node:path';
import { AuthError, errorMessage, SessionError, ValidationError } from './errors.js';
import { agentEnvironment, runProcess } from './process-env.js';
import { checkDispatchAccess, createIsolatedEmptyCwd, validateExtraArgs } from './access.js';
import { AGENT_LABELS, resolveAgentId } from './agent-names.js';
import { inspectCustomAgent, loadCustomAgents, runCustomCliAgent } from './custom-agents.js';
import { getAgentModel, modelCliArgs, parseProviderJsonOutput } from './models.js';
import { activeSocketPath, createEphemeralSession, getStateDir, pingSession, sessionCall } from './session.js';
import { ensureDirSecure, killProcessGroup, removeIfExists, writeExclusive } from './fs-safe.js';
import {
  codexMcpOverrideArgs,
  DEFAULT_CLI,
  ensureCurrentAgentIntegration,
  inspectAgentAsync,
  MCP_SERVER_NAME,
  REPO_SKILLS_DIR
} from './agents-probe.js';
import { loadLocalConfig } from './session-state.js';
import { MCP_TOOLS } from './mcp.js';
import { formatRecentChatBlock } from './chat.js';
import { isHiddenAgentReadSlot, isLocalOnlyContext, isLocalOnlyHandoff } from './agent-names.js';
import { AGENTS_PLAYBOOK_SLOT, buildAgentsPlaybook } from './playbook.js';
import { getDocsCacheStatus } from './docs-sync.js';
import { resolveNetwork } from './networks.js';
import { buildOctraDocsReference } from './octra-docs.js';
import { matchesWorkspace } from './ui-helpers.js';
import { matchesSession } from './daemon-local.js';
import { isLocalWorkspaceId } from './local-store-format.js';
export function buildTurnPrompt(prompt, recentChat = [], fallbackTask = '', { includeLocal = false } = {}) {
  const userMsg = String(prompt || '').trim() || fallbackTask;
  const thread = formatRecentChatBlock(recentChat, { includeLocal });
  if (!thread) return userMsg;
  return `Recent conversation in this octra cli home chat (continue directly from this thread):\n${thread}\n\nLatest user message:\n${userMsg}`;
}
export async function briefingContext(api, agentId, handoff, ctxSlots, { local = false, cli = false, session } = {}) {
  const apiHasId = Boolean(api?.workspaceId || api?.circleId);
  const workspaceId = api?.workspaceId || api?.circleId || session?.workspace_id || session?.circle_id || '';
  const isLocalMode = apiHasId
    ? api?.workspaceMode === 'local' || isLocalWorkspaceId(workspaceId)
    : session?.workspace_mode === 'local' || isLocalWorkspaceId(workspaceId);
  const [circleId, config] = [isLocalMode ? '' : api?.circleId || '', loadLocalConfig()];
  const sameCfg = isLocalMode ? config.workspace_id === workspaceId : Boolean(circleId && config.circle_id === circleId);
  const cfg = sameCfg ? config : {};
  const [networkId, rpcUrl] = [api?.network || session?.network || cfg.network, api?.rpcUrl || session?.rpc_url || cfg.rpc_url];
  const handle = api?.handle || session?.handle || cfg.handle,
    owner = api?.signer?.address || session?.address || cfg.owner;
  const privacyClass = isLocalMode ? 'local' : api?.privacyError ? '' : api?.privacyClass || cfg.privacy_class;
  const workspaceName = cfg.workspace_name || cfg.cloud_name;
  const identity = {
    workspaceMode: isLocalMode ? 'local' : 'circle',
    workspaceId,
    circleId,
    agentId,
    networkId,
    rpcUrl,
    handle,
    owner,
    privacyClass,
    cloudName: workspaceName
  };
  const seen = new Map();
  function add(c) {
    if (c && !c.locked && !seen.has(c.slot) && !isHiddenAgentReadSlot(c.slot) && (local || !isLocalOnlyContext(c)))
      seen.set(c.slot, c);
  }
  const slots = new Set([...ctxSlots, ...(handoff?.ctx_slots || [])].filter(Boolean));
  if (cli)
    try {
      add(await api.getContext(AGENTS_PLAYBOOK_SLOT));
    } catch (err) {
      if (!(err instanceof AuthError)) throw err;
    }
  if (!cli || !slots.size) {
    const opts = cli ? { page: 1, limit: 10, includeArchived: false } : { limit: 30 };
    for (const c of (await api?.listContexts?.(opts))?.contexts || []) if (c.pinned || (cli && seen.size < 4)) add(c);
  }
  for (const slot of slots) if (!seen.has(slot) && !isHiddenAgentReadSlot(slot)) add(await api?.getContext?.(slot));
  const list = handoff ? null : await api?.listHandoffs?.({ status: 'open', toAgent: agentId, limit: 10 });
  const openHandoffs = (list?.handoffs || []).filter(h => local || !isLocalOnlyHandoff(h));
  return { ...identity, contexts: [...seen.values()], handoff, openHandoffs };
}
export function buildCloudBriefing(options) {
  const { workspaceMode = 'circle', workspaceId = '', circleId = '', agentId, networkId, rpcUrl = '' } = options;
  const { cloudName, handle, owner, privacyClass } = options;
  const { contexts = [], handoff, openHandoffs = [], toolsAvailable = true, recentChat = [] } = options;
  const { accessMode = 'circle-only', folderPath = '', cloudCliPath = DEFAULT_CLI } = options;
  const isLocalMode = workspaceMode === 'local' || isLocalWorkspaceId(workspaceId);
  const allowLocalOnly = agentId === 'local';
  const safeContexts = allowLocalOnly ? contexts : contexts.filter(c => !isLocalOnlyContext(c));
  const job = handoff && (allowLocalOnly || !isLocalOnlyHandoff(handoff)) ? handoff : null;
  const safeOpenHandoffs = allowLocalOnly ? openHandoffs : openHandoffs.filter(h => !isLocalOnlyHandoff(h));
  let scope = 'explicit local tools allowed by user.';
  if (accessMode === 'circle-only') scope = 'workspace-only (local filesystem and shell tools are disabled).';
  else if (accessMode === 'local-workspace') scope = 'local workspace tools on this device.';
  else if (accessMode === 'folder-read') scope = `read-only folder access in ${folderPath} (no edits or shell commands).`;
  else if (accessMode === 'folder-write') scope = `read/write folder access in ${folderPath} (no shell commands).`;
  else if (folderPath) scope = 'explicit folder/shell access in ' + folderPath;
  const wsDesc = isLocalMode
    ? `local encrypted Octra workspace ${workspaceId} (on this device)`
    : `encrypted Octra Circle ${circleId}`;
  const intro = `You are the ${agentId} agent in ${wsDesc}. Context was decrypted locally via OCTRA_SOCK.`;
  const rules = toolsAvailable
    ? 'Act on explicit instructions. Use tools for handoffs, notes and reads. Propose transfers, privacy ops, signatures and compute quotes for owner approval in the terminal.'
    : 'Answer using only supplied context and tool results. No tools are available. Never claim an action occurred without a receipt.';
  const lines = ['# Octra Agent Session', intro, 'Execution scope: Octra workspace tools + ' + scope, rules, ''];
  if (isLocalMode)
    lines.push(
      'Local-only backup guidance: this workspace is stored on this device only. Recommend `/backup` (CLI `octra backup`, alias `/upgrade-to-circle`) when the owner wants end-to-end encrypted onchain backup (AES-256-GCM + 128 MiB scrypt, same Octra wallet address, resumable graduation.json, recommended 10 OCT). Agents cannot deploy or spend OCT directly.',
      ''
    );
  let effectiveNetId = networkId || '';
  if (!effectiveNetId && rpcUrl) {
    try {
      effectiveNetId = resolveNetwork({ rpcUrl }).id;
    } catch (err) {
      if (!(err instanceof ValidationError)) throw err;
    }
  }
  if (!safeContexts.some(c => c?.slot === AGENTS_PLAYBOOK_SLOT)) {
    const team = { cloudName: cloudName || 'octra workspace', networkId: effectiveNetId, rpcUrl, circleId };
    lines.push(buildAgentsPlaybook({ ...team, handle: handle || 'owner', owner, privacyClass: privacyClass || '' }), '');
  }
  let cacheStatus = null;
  try {
    cacheStatus = getDocsCacheStatus();
  } catch (err) {
    cacheStatus = { synced: false, error: err?.message || String(err) };
  }
  lines.push(buildOctraDocsReference({ networkId: effectiveNetId || 'mainnet', rpcUrl, cacheStatus }), '');
  if (toolsAvailable && agentId === 'kimi')
    lines.push(`## Octra Commands Available
Use node ${cloudCliPath} (or octra) with inherited OCTRA_SOCK. Prefix each command with octra.
- docs search "<query>" / docs get <route> / docs ls
- do "<natural-language intent>" --propose
- ctx ls / ctx get <slot> / ctx put <slot> --agent kimi --body "..."
- handoff ls / handoff show <hid> / handoff claim <hid> --agent kimi
- handoff note <hid> --agent kimi --body "..." / handoff done <hid> --agent kimi --summary "..."
- handoff new --from kimi --to <claude|codex|agy|any> --title "..." --summary "..."
- secret ls / wallet ls / wallet balance octra|<name> / wallet tokens <name>
- chain call --chain <evm|base|arbitrum|sepolia|solana|solana-devnet|octra|octra-devnet> --method <rpc_method> --params '[...]'
`);
  else if (toolsAvailable) {
    const tools = MCP_TOOLS.map(t => t.name).join(', ');
    lines.push(`## Octra MCP Tools Available
You have ${MCP_TOOLS.length} native MCP tools from octra: ${tools}
Use cloud_intent for plain-English requests. The built-in Circle wallet is named "octra".
Distinguish balances from simulations. A queued request executes only after the owner confirms.
Set agent or from_agent to "${agentId}" for context and handoff updates.
`);
  }
  const threadBlock = formatRecentChatBlock(recentChat, { includeLocal: allowLocalOnly });
  if (threadBlock) lines.push('## Recent Workspace Chat', threadBlock, '');
  if (safeContexts.length > 0) {
    lines.push('## Shared Encrypted Contexts');
    for (const c of safeContexts) {
      lines.push(`### [${c.slot}] ${c.title} (cid=${c.cid}, rev=${c.rev}, by=${c.agent || c.last_editor})`);
      if (c.tags?.length) lines.push(`Tags: ${c.tags.join(', ')}`);
      lines.push('');
      if (c.tags?.includes('handoff-source') && Buffer.byteLength(c.body || '') > 8192) {
        lines.push('Excerpt of a longer Markdown handoff. Read the original with cloud_get_context before acting.');
        lines.push(Array.from(c.body).slice(0, 1800).join('') + '\n[excerpt ends]');
      } else lines.push(c.body || c.summary || '(empty)');
      lines.push('');
    }
  }
  if (job) {
    const pushIf = (v, line) => v && lines.push(line);
    const meta = `- Status: ${job.status} | Priority: ${job.priority} | From: ${job.from_agent || 'unknown'} -> To: ${job.to_agent}`;
    lines.push(`## Active Handoff #${job.hid}: ${job.title}`, meta);
    pushIf(job.summary, `- Summary: ${job.summary}`);
    pushIf(job.refs?.length, `- Refs: ${job.refs?.join(', ')}`);
    pushIf(job.ctx_slots?.length, `- Context slots: ${job.ctx_slots?.join(', ')}`);
    if (job.body) lines.push('', job.body);
    if (job.next_steps?.length) lines.push('', '### Next Steps', ...job.next_steps.map(s => `- ${s}`));
    const noteLine = n => `- [#${n.seq} by ${n.agent || n.author} @ ep ${n.created}]: ${n.body}`;
    if (job.timeline?.length) lines.push('', '### Progress Checkpoints', ...job.timeline.map(noteLine));
    if (job.result && !job.result.locked) {
      const r = job.result;
      lines.push('', '### Completion Result');
      pushIf(r.agent, `- By: ${r.agent}`);
      pushIf(r.summary, `- Summary: ${r.summary}`);
      pushIf(r.body, r.body);
      pushIf(r.refs?.length, `- Refs: ${r.refs?.join(', ')}`);
    }
    lines.push('');
  } else if (safeOpenHandoffs.length > 0) {
    lines.push(`## Open Handoffs Relevant to ${agentId}`);
    for (const h of safeOpenHandoffs.slice(0, 8))
      lines.push(
        `- #${h.hid} [${h.priority}/${h.status}] (${h.from_agent || '?'} -> ${h.to_agent}): ${h.title}${h.summary ? ': ' + h.summary : ''}`
      );
    lines.push('');
  }
  return lines.join('\n');
}
export { AGENT_IDS, agentDisplayName, resolveAgentId, inspectAllAgentsAsync, inspectAllAgents } from './agents-probe.js';
export { connectAgent, ensureCurrentAgentIntegration, unwireAgentIntegration, wireAgentIntegration } from './agents-probe.js';
export { codexMcpOverrideArgs, isStaleAgentCliPath, registeredAgentCliPath } from './agents-probe.js';
const AGENT_SIG_CLEANUP = Symbol.for('octra.agentSignalCleanup');
export async function launchAgent(rawAgentId, opts = {}) {
  const { client, sessionSock, handoffId, ctxSlots = [], prompt = '', printMode = false, claim, model, signal } = opts;
  const { cwd = process.cwd(), folderGrant, allowUnrestricted, cloudCliPath = DEFAULT_CLI } = opts;
  const { recentChat = [], extraArgs = [] } = opts;
  if ((process.env.OCTRA_AGENT || process.env.OCTRA_CLOUD_AGENT) && (allowUnrestricted || folderGrant))
    throw new AuthError('agents cannot grant local folder or shell access');
  const [customList, normalizedId] = [loadCustomAgents(), `${rawAgentId || ''}`.trim().toLowerCase()];
  const customManifest = customList.find(a => a.id === normalizedId);
  const agentId = customManifest ? customManifest.id : resolveAgentId(rawAgentId);
  if (agentId === 'local' || customManifest?.type === 'openai')
    throw new ValidationError(`${agentId} is an OpenAI/local endpoint agent, not a CLI subprocess`);
  const modeOf = s =>
    s?.workspaceMode === 'local' ||
    s?.workspace_mode === 'local' ||
    isLocalWorkspaceId(s?.workspaceId || s?.workspace_id || s?.circleId || s?.circle_id || '')
      ? 'local'
      : 'circle';
  const checkMode = s => {
    const res = checkDispatchAccess({
      agentId,
      customAgents: customList,
      folderGrant,
      allowUnrestricted,
      workspaceMode: modeOf(s)
    });
    if (!res.ok) throw Object.assign(new AuthError(res.reason), { code: res.code, policy: res.policy });
    return res;
  };
  const socketPath = sessionSock || activeSocketPath();
  let existingSock = client ? null : await pingSession(socketPath);
  let access = checkMode(client || existingSock);
  const status = customManifest ? inspectCustomAgent(customManifest) : await inspectAgentAsync(agentId);
  signal?.throwIfAborted();
  const label = customManifest?.name || AGENT_LABELS[agentId];
  if (!status.installed) throw new ValidationError(`${label} (${agentId}) cli is not installed`);
  if (!status.authenticated) throw new AuthError(`${label} subscription is not connected (run "octra connect ${agentId}")`);
  existingSock = await pingSession(socketPath);
  const exp = opts.expectedSession || null;
  if (exp && !matchesSession(existingSock, exp)) throw new SessionError('workspace session changed during agent launch. retry');
  const matches = !client || matchesWorkspace(existingSock, client);
  const useSock = existingSock && matches ? socketPath : null;
  if (!client && !useSock) throw new SessionError('workspace is locked (unlock first or provide client)');
  const call = (op, params) => sessionCall(op, { ...params, session_id: existingSock.session_id }, useSock);
  const api = client || {
    workspaceMode: existingSock.workspace_mode || (existingSock.circle_id ? 'circle' : 'local'),
    workspaceId: existingSock.workspace_id || existingSock.circle_id || '',
    circleId: existingSock.circle_id,
    network: existingSock.network || '',
    rpcUrl: existingSock.rpc_url || '',
    claimHandoff: (hid, p) => call('handoff_claim', { hid, ...p }),
    getHandoff: hid => call('handoff_get', { hid, includeNotes: true }),
    getContext: s => call('ctx_get', { slot: s }),
    listContexts: p => call('ctx_list', p),
    listHandoffs: p => call('handoff_list', p)
  };
  access = checkMode(api);
  let handoff = null;
  if (handoffId) {
    handoff = await api.getHandoff(handoffId, true);
    if (!handoff || handoff.locked) throw new ValidationError(`handoff #${handoffId} ${handoff ? 'is locked' : 'not found'}`);
    if (isLocalOnlyHandoff(handoff)) throw new AuthError(`handoff #${handoffId} is marked local-only`);
    if (claim) {
      await api.claimHandoff(handoffId, { agent: agentId, note: `claimed by ${agentId} terminal session` });
      handoff = (await api.getHandoff(handoffId, true)) || handoff;
    }
  }
  const shared = await briefingContext(api, agentId, handoff, ctxSlots, { cli: true, session: useSock ? existingSock : null });
  const effectiveRecentChat = handoffId ? [] : recentChat;
  const scope = { accessMode: access.mode, folderPath: access.cwd || '', cloudCliPath };
  const briefing = buildCloudBriefing({ ...shared, ...scope, recentChat: printMode ? [] : effectiveRecentChat });
  signal?.throwIfAborted();
  let ephemeral = null,
    isolated = null,
    activeChild = null;
  const sockPath = useSock || (ephemeral = await createEphemeralSession(client, 7200)).sockPath;
  const tmpFiles = [];
  const syncCleanup = () => {
    try {
      if (activeChild?.pid) killProcessGroup(activeChild.pid, 'SIGKILL');
    } finally {
      for (const file of tmpFiles) removeIfExists(file);
      isolated?.cleanup();
    }
  };
  const onSignal = sig => {
    syncCleanup();
    const list = process.listeners(sig);
    if (list.every(fn => fn[AGENT_SIG_CLEANUP]) && list.at(-1) === onSignal)
      process.exit(sig === 'SIGINT' ? 130 : sig === 'SIGHUP' ? 129 : 143);
  };
  onSignal[AGENT_SIG_CLEANUP] = true;
  const watched = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  process.once('exit', syncCleanup);
  for (const s of watched) process.prependListener(s, onSignal);
  try {
    validateExtraArgs(extraArgs, access.mode !== 'unrestricted');
    const makeTmp = (name, content) => {
      ensureDirSecure(getStateDir(), 0o700);
      const p = path.join(getStateDir(), `tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}-${name}`);
      writeExclusive(p, content, 0o600);
      tmpFiles.push(p);
      return p;
    };
    const wsId = api.workspaceId || api.circleId || '';
    const isLocalWs = api.workspaceMode === 'local' || isLocalWorkspaceId(wsId);
    const circlePin = isLocalWs ? '' : api.circleId || '';
    const childEnv = agentEnvironment(agentId, sockPath, wsId, circlePin);
    const chosenModel = model || getAgentModel(agentId, { customAgents: customList });
    const hasModelArg = extraArgs.some(a => a === '--model' || a === '-m' || a.startsWith('--model='));
    const hasFormatArg = extraArgs.some(a => a === '--output-format' || a.startsWith('--output-format='));
    const fallback = 'Summarize the decrypted shared context and active handoffs you received from octra.';
    const turnPrompt = buildTurnPrompt(prompt, effectiveRecentChat, fallback);
    let spawnCwd = access.cwd || cwd;
    if (access.mode === 'circle-only') {
      isolated = createIsolatedEmptyCwd();
      spawnCwd = isolated.dir;
    }
    const settings = { cwd: spawnCwd, printMode, signal, onChild: c => (activeChild = c) };
    const result = { model: chosenModel, accessMode: access.mode, cwd: spawnCwd };
    const task = printMode ? turnPrompt : prompt || 'Review shared context and open handoffs.';
    const argv = {
      ...settings,
      briefing,
      sockPath,
      model: hasModelArg ? '' : chosenModel,
      workspaceId: wsId,
      circleId: circlePin,
      prompt: task
    };
    if (customManifest) return { ...(await runCustomCliAgent(customManifest, argv)), ...result };
    const [cli, cmd] = [path.resolve(cloudCliPath), agentId];
    if (['codex', 'agy', 'kimi'].includes(agentId))
      ensureCurrentAgentIntegration(agentId, cli, { status, bestEffort: agentId === 'codex' });
    let args = [];
    const mArgs = hasModelArg ? [] : modelCliArgs(agentId, chosenModel);
    const mcpEnv = {
      ...(childEnv.OCTRA_HOME && { OCTRA_HOME: childEnv.OCTRA_HOME }),
      OCTRA_SOCK: sockPath,
      OCTRA_CLOUD_SOCK: sockPath,
      ...(wsId && { OCTRA_WORKSPACE: wsId }),
      ...(circlePin && { OCTRA_CIRCLE: circlePin, OCTRA_CLOUD_CIRCLE: circlePin })
    };
    if (agentId === 'claude') {
      const server = { command: process.execPath, args: [cli, 'mcp-server'], env: mcpEnv };
      const mcpCfg = makeTmp('claude-mcp.json', JSON.stringify({ mcpServers: { [MCP_SERVER_NAME]: server } }));
      const rights = { 'circle-only': '', 'folder-read': 'Read,Glob,Grep', 'folder-write': 'Read,Edit,Write,Glob,Grep' };
      const tools = rights[access.mode];
      const allowed = ['mcp__' + MCP_SERVER_NAME + '__*', tools].filter(Boolean).join(',');
      const toolFlags = ['--strict-mcp-config', '--mcp-config', mcpCfg, '--allowedTools', allowed];
      if (tools !== undefined) toolFlags.unshift('--tools', tools);
      if (tools) toolFlags.unshift('--restricted');
      args = [...mArgs, ...extraArgs, ...toolFlags, '--append-system-prompt', briefing];
      if (printMode) args.push('--disable-slash-commands');
      if (printMode) {
        if (!hasFormatArg) args.push('--output-format', 'json');
        args.push('-p', '--', turnPrompt);
      } else if (prompt) args.push('--', prompt);
    } else if (agentId === 'codex') {
      const fullPrompt = `${briefing}\n## Task\n${printMode ? turnPrompt : prompt || 'Review the shared context and open handoffs above, and ask how to proceed.'}`;
      if (printMode) args.push('exec', '--skip-git-repo-check');
      args.push(...mArgs, ...extraArgs, ...codexMcpOverrideArgs(cli, process.execPath, mcpEnv), fullPrompt);
    } else if (agentId === 'kimi') {
      const header = '---\nname: octra-kimi\ndescription: Kimi agent connected to encrypted Octra workspace\n---\n\n';
      const agentMd = makeTmp('kimi-agent.md', header + briefing + '\n');
      args = [...mArgs, ...extraArgs, '--agent-file', agentMd, '--skills-dir', REPO_SKILLS_DIR];
      if (printMode) args.push('--prompt=' + turnPrompt);
    } else if (agentId === 'agy') {
      const allow = [`mcp(${MCP_SERVER_NAME}/*)`, 'mcp(octracloud/*)', 'mcp(octra-cloud/*)'];
      const agySettings = JSON.stringify({ permissions: { allow } });
      const fullPrompt = `${briefing}\n## Task\n${printMode ? turnPrompt : prompt || 'Review the shared context and open handoffs above, and help me continue.'}`;
      args = [...mArgs, ...extraArgs, '--settings', agySettings];
      if (printMode && !hasFormatArg) args.push('--output-format', 'json');
      args.push(printMode ? '-p' : '-i', fullPrompt);
    }
    const { code, stdout, stderr } = await runProcess(cmd, args, { ...settings, env: childEnv });
    const parsed = printMode && ['claude', 'agy'].includes(agentId) ? parseProviderJsonOutput(agentId, stdout) : null;
    const output = { code: code || (parsed?.isError ? 1 : 0), stdout: parsed ? parsed.text : stdout, stderr };
    return {
      ...result,
      ...output,
      usage: parsed?.usage ?? null,
      isError: Boolean(parsed?.isError),
      model: parsed?.model || chosenModel
    };
  } finally {
    process.off('exit', syncCleanup);
    for (const s of watched) process.off(s, onSignal);
    const cleanup = [() => isolated?.cleanup(), ...tmpFiles.map(file => () => removeIfExists(file)), () => ephemeral?.close()];
    for (const item of await Promise.allSettled(cleanup.map(async fn => fn())))
      if (item.status === 'rejected') process.stderr.write(`warning: agent cleanup failed: ${errorMessage(item.reason)}\n`);
  }
}
