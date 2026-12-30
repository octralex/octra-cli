import { buildCloudBriefing, buildTurnPrompt } from './agents.mjs';
import { executeTool, MCP_TOOLS } from './mcp.mjs';
import { loadLocalConfig } from './session.mjs';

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
      const res = await fetch(`${p.url}/models`, { signal: AbortSignal.timeout(timeoutMs) });
      if (res.ok) {
        const json = await res.json();
        const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
        for (const item of list) {
          const id = String(item?.id || item?.name || item?.model || '').trim();
          if (id) models.add(id);
        }
      }
    } catch {}
    if (!models.size && p.tagsUrl) {
      try {
        const res = await fetch(p.tagsUrl, { signal: AbortSignal.timeout(timeoutMs) });
        if (res.ok) {
          const json = await res.json();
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
  if (!raw) return {};
  if (typeof raw === 'object') return raw;
  try { return JSON.parse(String(raw)); } catch { return {}; }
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
  const res = await fetch(`${url}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal: signal || AbortSignal.timeout(120000)
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch {}
  return { ok: res.ok, status: res.status, json, text };
}

export async function runLocalModelTurn({
  config,
  client,
  prompt = '',
  recentChat = [],
  handoff = null,
  ctxSlots = [],
  signal = null,
  sessionSock = null,
  executeToolFn = null
}) {
  const spec = validateLocalModelConfig(config);
  let token = '';
  if (spec.token_secret && client?.getSecret) {
    const sec = await client.getSecret(spec.token_secret, { callerRole: 'owner' });
    if (!sec || !sec.value) throw new Error(`local model token secret "${spec.token_secret}" not found in vault`);
    token = String(sec.value).trim();
  }

  const contexts = [];
  const seen = new Set();
  if (client?.listContexts) {
    const cl = await client.listContexts({ limit: 30 }).catch(() => ({ contexts: [] }));
    for (const c of (cl.contexts || [])) {
      if (c.pinned && !c.locked && !seen.has(c.slot)) {
        contexts.push(c);
        seen.add(c.slot);
      }
    }
  }
  const wantSlots = [...ctxSlots, ...(handoff?.ctx_slots || [])];
  for (const s of wantSlots) {
    if (!s || seen.has(s) || !client?.getContext) continue;
    const c = await client.getContext(s).catch(() => null);
    if (c && !c.locked) {
      contexts.push(c);
      seen.add(c.slot);
    }
  }
  const openHandoffs = (!handoff && client?.listHandoffs)
    ? ((await client.listHandoffs({ status: 'open', toAgent: 'local', limit: 10 }).catch(() => ({ handoffs: [] }))).handoffs || [])
    : [];

  const cfg = loadLocalConfig();
  const sameCfg = Boolean(client?.circleId && cfg.circle_id === client.circleId);
  const briefing = buildCloudBriefing({
    circleId: client?.circleId || '',
    agentId: 'local',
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

  const turnPrompt = buildTurnPrompt(prompt, recentChat, 'Review the workspace context and respond concisely.', { includeLocal: true });
  const messages = [
    { role: 'system', content: briefing },
    { role: 'user', content: turnPrompt }
  ];

  const tools = spec.max_tool_rounds > 0 ? openAiToolsFromMcp(MCP_TOOLS) : [];
  const runTool = executeToolFn || (async (name, args) => executeTool(name, args, {
    callerScope: 'local',
    defaultAgent: 'local',
    sockPath: sessionSock || undefined
  }));

  const executedCalls = [];
  let toolsEnabled = tools.length > 0;
  let toolsFallbackNote = '';

  for (let round = 0; round <= spec.max_tool_rounds; round++) {
    signal?.throwIfAborted();
    let resp = await callCompletions({
      url: spec.url,
      model: spec.model,
      messages,
      tools: toolsEnabled ? tools : null,
      token,
      signal
    });

    if (!resp.ok && toolsEnabled && (resp.status === 400 || resp.status === 404 || resp.status === 422) && /tool|function/i.test(resp.text)) {
      toolsEnabled = false;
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
    if (!calls.length || !toolsEnabled || round === spec.max_tool_rounds) {
      const text = extractMessageText(msg) || (executedCalls.length ? `completed ${executedCalls.length} tool call(s)` : 'no reply');
      return {
        code: 0,
        stdout: text + toolsFallbackNote,
        stderr: '',
        model: spec.model,
        tool_calls: executedCalls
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
      const fnArgs = parseToolArgs(tc?.function?.arguments);
      let result;
      try {
        result = await runTool(fnName, fnArgs);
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

  return { code: 0, stdout: 'no reply', stderr: '', model: spec.model, tool_calls: executedCalls };
}
