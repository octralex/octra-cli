import { isHiddenAgentReadSlot, isLocalOnlyContext, isLocalOnlyHandoff } from './client.mjs';
import { buildCloudBriefing, buildTurnPrompt } from './agents.mjs';
import { executeTool, MCP_TOOLS } from './mcp.mjs';
import { loadLocalConfig } from './session.mjs';

const MAX_LOCAL_HTTP_BYTES = 4 * 1024 * 1024;
const LOCAL_ONLY_BLOCKED_TOOLS = new Set([
  'cloud_chain_call', 'cloud_wallet_balance', 'cloud_wallet_tokens', 'cloud_wallet_history',
  'cloud_put_context', 'cloud_create_handoff', 'cloud_claim_handoff', 'cloud_add_handoff_note',
  'cloud_complete_handoff', 'cloud_set_secret', 'cloud_intent',
  'cloud_wallet_propose_tx', 'cloud_wallet_propose_sign', 'cloud_circle_propose_compute'
]);

async function readBoundedText(res, maxBytes = MAX_LOCAL_HTTP_BYTES) {
  const cl = Number(res.headers?.get?.('content-length') || 0);
  if (Number.isFinite(cl) && cl > maxBytes) {
    throw new Error(`local model response exceeds ${maxBytes} byte cap`);
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.from(value);
        total += buf.length;
        if (total > maxBytes) {
          await reader.cancel().catch(() => {});
          throw new Error(`local model response exceeds ${maxBytes} byte cap`);
        }
        chunks.push(buf);
      }
    } finally {
      try { reader.releaseLock(); } catch {}
    }
    return Buffer.concat(chunks, total).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    throw new Error(`local model response exceeds ${maxBytes} byte cap`);
  }
  return text;
}

export const DEFAULT_LOCAL_PROBES = [
  { runtime: 'ollama', url: 'http://127.0.0.1:11434/v1', tagsUrl: 'http://127.0.0.1:11434/api/tags' },
  { runtime: 'lm-studio', url: 'http://127.0.0.1:1234/v1' },
  { runtime: 'llama.cpp / mlx', url: 'http://127.0.0.1:8080/v1' }
];

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

export function isLoopbackUrl(rawUrl) {
  try {
    const u = new URL(String(rawUrl || '').trim());
    return LOOPBACK_HOSTS.has(u.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function normalizeLocalBaseUrl(rawUrl) {
  const s = String(rawUrl || '').trim().replace(/\/+$/, '');
  if (!s) throw new Error('local model endpoint URL required (e.g. http://127.0.0.1:11434/v1)');
  let u;
  try { u = new URL(s); } catch { throw new Error(`invalid local model URL: ${rawUrl}`); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') {
    throw new Error('local model URL must use http:// or https://');
  }
  const clean = u.toString().replace(/\/+$/, '');
  return clean.endsWith('/chat/completions') ? clean.slice(0, -'/chat/completions'.length) : clean;
}

export function validateLocalModelConfig(spec = {}) {
  const url = normalizeLocalBaseUrl(spec.url);
  const allowInsecure = Boolean(spec.allow_insecure);
  if (url.startsWith('http://') && !isLoopbackUrl(url) && !allowInsecure) {
    throw new Error('non-loopback http:// endpoints require https:// or --allow-insecure (use an SSH tunnel or 127.0.0.1 to keep prompts private)');
  }
  const model = String(spec.model || '').trim();
  if (!model || model.length > 160) {
    throw new Error('local model name required (e.g. qwen3:8b or gemma3:4b)');
  }
  const label = String(spec.label || model).trim().slice(0, 48);
  const tokenSecret = String(spec.token_secret || '').trim();
  const maxToolRounds = spec.max_tool_rounds == null || spec.max_tool_rounds === ''
    ? 8
    : Number(spec.max_tool_rounds);
  if (!Number.isInteger(maxToolRounds) || maxToolRounds < 0 || maxToolRounds > 16) {
    throw new Error('max_tool_rounds must be an integer between 0 and 16');
  }
  return {
    url,
    model,
    label,
    ...(tokenSecret ? { token_secret: tokenSecret } : {}),
    ...(allowInsecure ? { allow_insecure: true } : {}),
    max_tool_rounds: maxToolRounds
  };
}

export function parseLocalModelConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try { return validateLocalModelConfig(raw); } catch { return null; }
}

export async function probeLocalRuntimes({ timeoutMs = 800, probes = DEFAULT_LOCAL_PROBES } = {}) {
  const found = [];
  await Promise.all(probes.map(async (p) => {
    const models = new Set();
    try {
      const res = await fetch(`${p.url}/models`, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const json = JSON.parse(await readBoundedText(res, 1024 * 1024));
        const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
        for (const item of list) {
          const id = String(item?.id || item?.name || item?.model || '').trim();
          if (id) models.add(id);
        }
      }
    } catch {}
    if (!models.size && p.tagsUrl) {
      try {
        const res = await fetch(p.tagsUrl, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) {
          const json = JSON.parse(await readBoundedText(res, 1024 * 1024));
          for (const item of (json?.models || [])) {
            const id = String(item?.name || item?.model || '').trim();
            if (id) models.add(id);
          }
        }
      } catch {}
    }
    if (models.size) {
      found.push({ runtime: p.runtime, url: p.url, models: [...models] });
    }
  }));
  return found;
}

export function openAiToolsFromMcp(tools = MCP_TOOLS) {
  return tools.map((t) => ({
    type: 'function',
    function: {
      name: t.name,
      description: t.description,
      parameters: t.inputSchema || { type: 'object', properties: {} }
    }
  }));
}

function parseToolArgs(raw) {
  if (raw === undefined || raw === '') return {};
  const args = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new Error('tool arguments must be a JSON object');
  return args;
}

function extractMessageText(msg) {
  if (!msg) return '';
  if (typeof msg.content === 'string') return msg.content.trim();
  if (Array.isArray(msg.content)) {
    return msg.content
      .map((part) => (typeof part === 'string' ? part : part?.text || ''))
      .filter(Boolean)
      .join('\n')
      .trim();
  }
  return '';
}

async function callCompletions({ url, model, messages, tools, token = '', signal = null }) {
  const headers = { 'Content-Type': 'application/json' };
  if (token) headers.Authorization = `Bearer ${token}`;
  const body = { model, messages };
  if (tools && tools.length) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }
  const request = new AbortController();
  const cancel = () => request.abort(signal.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const deadline = setTimeout(() => request.abort(new Error('model timed out after 120 seconds')), 120000);
  deadline.unref();
  try {
    const res = await fetch(`${url}/chat/completions`, {
      redirect: 'error',
      method: 'POST', headers, body: JSON.stringify(body), signal: request.signal
    });
    const text = await readBoundedText(res);
    let json = null;
    try { json = JSON.parse(text); } catch {}
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', cancel);
  }
}

export function localTaskOptions(opts = {}, words = []) {
  const prompt = String(opts.prompt ?? words.join(' ')).trim();
  if (opts.prompt === true) throw new Error('enter text after --prompt');
  const handoffId = opts.handoff == null ? null : Number(opts.handoff);
  if (handoffId !== null && (opts.handoff === true || !Number.isSafeInteger(handoffId) || handoffId < 1)) {
    throw new Error('enter a positive handoff ID after --handoff');
  }
  if (opts.claim && !handoffId) throw new Error('choose a handoff with --handoff <id> before claiming it');
  if (!prompt && !handoffId) throw new Error('usage: run local --prompt "<text>" or run local --handoff <id>');
  const ctxSlots = opts.ctx ? String(opts.ctx).split(',').map(s => s.trim()).filter(Boolean) : [];
  return { prompt, handoffId, claim: opts.claim === true, ctxSlots };
}

export async function runLocalModelTurn({
  config,
  client,
  prompt = '',
  recentChat = [],
  handoff = null,
  handoffId = null,
  claim = false,
  ctxSlots = [],
  callerScope = 'local',
  agentId = 'local',
  signal = null,
  sessionSock = null,
  executeToolFn = null
}) {
  const isLocal = callerScope === 'local';
  const spec = validateLocalModelConfig(config);
  signal?.throwIfAborted();
  if (handoffId !== null) {
    handoff = await client.getHandoff(handoffId, true);
    if (!handoff || handoff.locked) throw new Error(`handoff #${handoffId} ${handoff ? 'is locked' : 'not found'}`);
    if (!isLocal && isLocalOnlyHandoff(handoff)) throw new Error(`handoff #${handoffId} is marked local-only`);
    if (!prompt) prompt = `Work on handoff #${handoffId}: ${handoff.title}`;
  }
  if (!isLocal && isLocalOnlyHandoff(handoff)) {
    throw new Error(`handoff #${handoff.hid} is marked local-only`);
  }
  let token = '';
  if (spec.token_secret && client?.getSecret) {
    const sec = await client.getSecret(spec.token_secret, { callerRole: 'agent' });
    if (sec && (sec.kind !== 'secret' || sec.policy !== 'agent-readable' || sec.archived)) {
      throw new Error('model tokens require a dedicated agent-readable secret');
    }
    if (!sec || !sec.value) throw new Error(`local model token secret "${spec.token_secret}" not found in vault`);
    token = String(sec.value).trim();
  }

  const contexts = [];
  const seen = new Set();
  if (client?.listContexts) {
    const cl = await client.listContexts({ limit: 30 }).catch(() => ({ contexts: [] }));
    for (const c of (cl.contexts || [])) {
      if (c.pinned && !c.locked && !isHiddenAgentReadSlot(c.slot) && !seen.has(c.slot) && (isLocal || !isLocalOnlyContext(c))) {
        contexts.push(c);
        seen.add(c.slot);
      }
    }
  }
  const wantSlots = [...ctxSlots, ...(handoff?.ctx_slots || [])];
  for (const s of wantSlots) {
    if (!s || seen.has(s) || isHiddenAgentReadSlot(s) || !client?.getContext) continue;
    const c = await client.getContext(s).catch(() => null);
    if (c && !c.locked && !isHiddenAgentReadSlot(c.slot) && (isLocal || !isLocalOnlyContext(c))) {
      contexts.push(c);
      seen.add(c.slot);
    }
  }
  const openHandoffs = (!handoff && client?.listHandoffs)
    ? ((await client.listHandoffs({ status: 'open', toAgent: agentId, limit: 10 }).catch(() => ({ handoffs: [] }))).handoffs || [])
        .filter(h => isLocal || !isLocalOnlyHandoff(h))
    : [];

  signal?.throwIfAborted();
  if (claim && handoffId) await client.claimHandoff(handoffId, { agent: agentId });
  const cfg = loadLocalConfig();
  const sameCfg = Boolean(client?.circleId && cfg.circle_id === client.circleId);
  const briefing = toolsAvailable => buildCloudBriefing({
    toolsAvailable,
    circleId: client?.circleId || '',
    agentId,
    networkId: client?.network || (sameCfg ? cfg.network : ''),
    rpcUrl: client?.rpcUrl || (sameCfg ? cfg.rpc_url : ''),
    cloudName: sameCfg ? cfg.cloud_name : '',
    handle: client?.handle || (sameCfg ? cfg.handle : ''),
    owner: client?.signer?.address || (sameCfg ? cfg.owner : ''),
    privacyClass: client?.privacyClass || (sameCfg ? cfg.privacy_class || '' : ''),
    contexts,
    handoff,
    openHandoffs,
    recentChat: []
  });

  const isHandoffRun = handoffId !== null || handoff !== null;
  const turnPrompt = buildTurnPrompt(
    prompt,
    isHandoffRun ? [] : recentChat,
    'Review the workspace context and respond concisely.',
    { includeLocal: isLocal }
  );
  const messages = [
    { role: 'system', content: briefing(spec.max_tool_rounds > 0) },
    { role: 'user', content: turnPrompt }
  ];

  const hasLocalOnlyChat = !isHandoffRun && Array.isArray(recentChat) && recentChat.some(m => m && (
    m.localOnly || m.local_only || m.private || m.scope === 'local' || m.to === 'local' || m.agent === 'local'
  ));
  const hasLocalOnlyMaterial = isLocal && (
    hasLocalOnlyChat ||
    isLocalOnlyHandoff(handoff) ||
    contexts.some(isLocalOnlyContext) ||
    openHandoffs.some(isLocalOnlyHandoff)
  );
  const allowedMcpTools = hasLocalOnlyMaterial
    ? MCP_TOOLS.filter(t => !LOCAL_ONLY_BLOCKED_TOOLS.has(t.name))
    : MCP_TOOLS;
  const tools = spec.max_tool_rounds > 0 ? openAiToolsFromMcp(allowedMcpTools) : [];
  const rawRunTool = executeToolFn || (async (name, args) => executeTool(name, args, {
    callerScope,
    defaultAgent: agentId,
    sockPath: sessionSock || undefined
  }));
  const runTool = async (name, args) => {
    if (hasLocalOnlyMaterial && LOCAL_ONLY_BLOCKED_TOOLS.has(name)) {
      throw new Error(`tool "${name}" is disabled while local-only material is loaded`);
    }
    return rawRunTool(name, args);
  };

  const executedCalls = [];
  let toolsEnabled = tools.length > 0;
  let toolsFallbackNote = '';

  for (let round = 0; round <= spec.max_tool_rounds; round++) {
    signal?.throwIfAborted();
    const canCall = toolsEnabled && round < spec.max_tool_rounds;
    if (!canCall && toolsEnabled) messages[0].content = briefing(false);
    let resp = await callCompletions({
      url: spec.url,
      model: spec.model,
      messages,
      tools: canCall ? tools : null,
      token,
      signal
    });

    if (!resp.ok && canCall && (resp.status === 400 || resp.status === 404 || resp.status === 422) && /tool|function/i.test(resp.text)) {
      toolsEnabled = false;
      messages[0].content = briefing(false);
      toolsFallbackNote = '\n[local model does not support tool calling; replied from decrypted context only]';
      resp = await callCompletions({
        url: spec.url,
        model: spec.model,
        messages,
        tools: null,
        token,
        signal
      });
    }

    if (!resp.ok) {
      const errMsg = resp.json?.error?.message || resp.text.slice(0, 240) || `HTTP ${resp.status}`;
      throw new Error(`local model (${spec.model}) error: ${errMsg}`);
    }

    const choice = resp.json?.choices?.[0];
    const msg = choice?.message;
    if (!msg) throw new Error('local model returned an empty completion');

    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (calls.length && (!canCall || !toolsEnabled)) {
      throw new Error('the model requested more tools than allowed. the last request was not run.');
    }
    if (!calls.length) {
      const text = extractMessageText(msg);
      const failed = executedCalls.filter(c => !c.ok).length;
      const summary = executedCalls.length ? `tools: ${executedCalls.length - failed} completed, ${failed} failed` : 'no reply';
      const u = resp.json?.usage;
      const usedTokens = u ? (Number(u.total_tokens || 0) || (Number(u.prompt_tokens || 0) + Number(u.completion_tokens || 0))) : 0;
      return {
        code: !text && (failed || !executedCalls.length) ? 1 : 0,
        stdout: (text || summary) + toolsFallbackNote,
        stderr: '',
        model: spec.model,
        tool_calls: executedCalls,
        ...(usedTokens > 0 ? { usage: { used: usedTokens, context_window: Number(spec.context_window) || 0 } } : {})
      };
    }

    messages.push({
      role: 'assistant',
      content: msg.content ?? '',
      tool_calls: calls
    });

    for (const tc of calls) {
      signal?.throwIfAborted();
      const fnName = tc?.function?.name || '';
      let result;
      try {
        if (!fnName) throw new Error('missing tool name');
        result = await runTool(fnName, parseToolArgs(tc.function.arguments));
        executedCalls.push({ name: fnName, ok: true });
      } catch (err) {
        result = { error: String(err?.message || err) };
        executedCalls.push({ name: fnName, ok: false, error: result.error });
      }
      messages.push({
        role: 'tool',
        tool_call_id: tc.id || `${fnName}_${executedCalls.length}`,
        content: JSON.stringify(result)
      });
    }
  }

  throw new Error('local model reached its tool limit without a reply');
}
