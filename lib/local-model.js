import { isLoopbackUrl, normalizeLocalBaseUrl, pinnedFetch, readBoundedText as readBoundedHttpText } from './ssrf.js';
import { AuthError, RpcError, ValidationError, ProtocolError, isTransientNetworkError } from './errors.js';
import { isLocalOnlyContext, isLocalOnlyHandoff } from './agent-names.js';
import { isLocalChatEntry } from './chat.js';
import { briefingContext, buildCloudBriefing, buildTurnPrompt } from './agents.js';
import { executeTool, MCP_TOOLS } from './mcp.js';
export { isLoopbackUrl, normalizeLocalBaseUrl };
const MAX_LOCAL_HTTP_BYTES = 4 * 1024 * 1024;
const readBoundedText = (res, maxBytes = MAX_LOCAL_HTTP_BYTES) => readBoundedHttpText(res, maxBytes, 'local model response');
export const DEFAULT_LOCAL_PROBES = [
  { runtime: 'ollama', url: 'http://127.0.0.1:11434/v1', tagsUrl: 'http://127.0.0.1:11434/api/tags' },
  { runtime: 'lm-studio', url: 'http://127.0.0.1:1234/v1' },
  { runtime: 'llama.cpp / mlx', url: 'http://127.0.0.1:8080/v1' }
];
export function validateLocalModelConfig(spec = {}) {
  const [url, allowInsecure] = [normalizeLocalBaseUrl(spec.url), Boolean(spec.allow_insecure)];
  if (url.startsWith('http://') && !isLoopbackUrl(url) && !allowInsecure)
    throw new ValidationError('non-loopback http:// endpoints require https:// or --allow-insecure');
  const model = String(spec.model || '').trim();
  if (!model || model.length > 160) throw new ValidationError('local model name required (e.g. qwen3:8b or gemma3:4b)');
  const [label, tokenSecret] = [`${spec.label || model}`.trim().slice(0, 48), String(spec.token_secret || '').trim()];
  const rounds = spec.max_tool_rounds ?? '';
  const maxToolRounds = rounds === '' ? 8 : Number(rounds);
  if (!Number.isInteger(maxToolRounds) || maxToolRounds < 0 || maxToolRounds > 16)
    throw new ValidationError('max_tool_rounds must be an integer between 0 and 16');
  const config = { url, model, label, max_tool_rounds: maxToolRounds };
  if (spec.context_window !== undefined && spec.context_window !== null && spec.context_window !== '') {
    const cw = Number(spec.context_window);
    if (!Number.isInteger(cw) || cw < 4096 || cw > 10000000)
      throw new ValidationError('context_window must be an integer between 4096 and 10000000');
    config.context_window = cw;
  }
  if (tokenSecret) config.token_secret = tokenSecret;
  if (allowInsecure) config.allow_insecure = true;
  return config;
}
export function parseLocalModelConfig(raw) {
  if (!raw || typeof raw !== 'object') return null;
  try {
    return validateLocalModelConfig(raw);
  } catch (err) {
    if (err instanceof ValidationError) return null;
    throw err;
  }
}
export async function probeLocalRuntimes({ timeoutMs = 800, probes = DEFAULT_LOCAL_PROBES, onError = null } = {}) {
  const results = await Promise.all(
    probes.map(async p => {
      const safeBase = normalizeLocalBaseUrl(p.url);
      const urls = [safeBase + '/models', p.tagsUrl && normalizeLocalBaseUrl(p.tagsUrl)].filter(Boolean);
      for (const url of urls) {
        try {
          const res = await requestModel(url, { redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
          if (!res.ok) throw new RpcError('HTTP ' + res.status);
          const json = JSON.parse(await readBoundedText(res, 1024 * 1024));
          const list = Array.isArray(json?.data) ? json.data : json?.models;
          if (!Array.isArray(list)) throw new ProtocolError('invalid model list');
          const models = [...new Set(list.map(x => String(x?.id || x?.name || x?.model || '').trim()).filter(Boolean))];
          if (models.length) return { runtime: p.runtime, url: safeBase, models };
        } catch (err) {
          if (onError) onError(p, err);
          else if (!isTransientNetworkError(err) && ![SyntaxError, ProtocolError, RpcError].some(T => err instanceof T))
            throw err;
        }
      }
    })
  );
  return results.filter(Boolean);
}
async function callCompletions({ url, model, messages, tools, token = '', signal = null }) {
  const headers = { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) };
  const body = { model, messages, ...(tools?.length && { tools, tool_choice: 'auto' }) };
  const request = new AbortController(),
    cancel = () => request.abort(signal.reason);
  signal?.throwIfAborted();
  signal?.addEventListener('abort', cancel, { once: true });
  const deadline = setTimeout(() => request.abort(new RpcError('model timed out after 120 seconds')), 120000);
  try {
    const init = { redirect: 'error', method: 'POST', headers, body: JSON.stringify(body), signal: request.signal };
    const res = await requestModel(url + '/chat/completions', init);
    const text = await readBoundedText(res);
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (err) {
      if (res.ok || !(err instanceof SyntaxError)) throw new ProtocolError('invalid local model JSON', { cause: err });
    }
    return { ok: res.ok, status: res.status, json, text };
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', cancel);
  }
}
async function requestModel(url, opts) {
  try {
    return await pinnedFetch(url, opts, { allowPrivate: true, maxBytes: MAX_LOCAL_HTTP_BYTES, label: 'local model response' });
  } catch (cause) {
    opts.signal?.throwIfAborted();
    if (cause instanceof ValidationError) throw cause;
    throw new RpcError('local model request failed: ' + cause.message, { cause });
  }
}
const LOCAL_ONLY_BLOCKED_TOOLS = new Set(
  MCP_TOOLS.filter(t => !t.annotations.readOnlyHint || /^cloud_(chain_call|wallet_(balance|tokens|history))$/.test(t.name)).map(
    t => t.name
  )
);
export const openAiToolsFromMcp = (tools = MCP_TOOLS) =>
  tools.map(t => ({
    type: 'function',
    function: { name: t.name, description: t.description, parameters: t.inputSchema || { type: 'object', properties: {} } }
  }));
function parseToolArgs(raw) {
  if (raw === undefined || raw === '') return {};
  const args = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (!args || typeof args !== 'object' || Array.isArray(args)) throw new ValidationError('tool arguments must be a JSON object');
  return args;
}
function extractMessageText(msg) {
  const parts = msg?.content;
  if (!Array.isArray(parts)) return typeof parts === 'string' ? parts.trim() : '';
  const text = part => (typeof part === 'string' ? part : part?.text || '');
  return parts.map(text).filter(Boolean).join('\n').trim();
}
export function localTaskOptions(opts = {}, words = []) {
  const prompt = String(opts.prompt ?? words.join(' ')).trim();
  if (opts.prompt === true) throw new ValidationError('enter text after --prompt');
  const handoffId = opts.handoff === null || opts.handoff === undefined ? null : Number(opts.handoff);
  if (handoffId !== null && (opts.handoff === true || !Number.isSafeInteger(handoffId) || handoffId < 1))
    throw new ValidationError('enter a positive handoff ID after --handoff');
  if (opts.claim && !handoffId) throw new ValidationError('choose a handoff with --handoff <id> before claiming it');
  if (!prompt && !handoffId) throw new ValidationError('usage: run local --prompt "<text>" or run local --handoff <id>');
  const slots = String(opts.ctx || '').split(',');
  return { prompt, handoffId, claim: opts.claim === true, ctxSlots: slots.map(s => s.trim()).filter(Boolean) };
}
export async function runLocalModelTurn(options) {
  let { prompt = '', handoff = null } = options;
  const { config, client, recentChat = [], handoffId = null, claim = false, ctxSlots = [], agentId = 'local' } = options;
  const { callerScope = 'local', promptLocalOnly, signal, sessionSock, executeToolFn } = options;
  const [isLocal, spec] = [callerScope === 'local', validateLocalModelConfig(config)];
  signal?.throwIfAborted();
  if (handoffId !== null) {
    handoff = await client.getHandoff(handoffId, true);
    if (!handoff || handoff.locked) throw new ValidationError(`handoff #${handoffId} ${handoff ? 'is locked' : 'not found'}`);
    if (!prompt) prompt = `Work on handoff #${handoffId}: ${handoff.title}`;
  }
  if (!isLocal && isLocalOnlyHandoff(handoff)) throw new ValidationError(`handoff #${handoff.hid} is marked local-only`);
  let token = '';
  if (spec.token_secret) {
    if (!client?.getSecret) throw new AuthError('vault client required to read local model token secret');
    const sec = await client.getSecret(spec.token_secret, { callerRole: 'agent' });
    if (sec && (sec.kind !== 'secret' || sec.policy !== 'agent-readable' || sec.archived))
      throw new ValidationError('model tokens require a dedicated agent-readable secret');
    if (!sec || !sec.value) throw new ValidationError(`local model token secret "${spec.token_secret}" not found in vault`);
    token = String(sec.value).trim();
  }
  const shared = await briefingContext(client, agentId, handoff, ctxSlots, { local: isLocal });
  const { contexts, openHandoffs } = shared;
  signal?.throwIfAborted();
  if (claim && handoffId) await client.claimHandoff(handoffId, { agent: agentId });
  const briefing = toolsAvailable => buildCloudBriefing({ ...shared, toolsAvailable });
  const isHandoffRun = handoffId !== null || handoff !== null;
  const [history, fallback] = [isHandoffRun ? [] : recentChat, 'Review the workspace context and respond concisely.'];
  const turnPrompt = buildTurnPrompt(prompt, history, fallback, { includeLocal: isLocal });
  const system = { role: 'system', content: briefing(spec.max_tool_rounds > 0) };
  const messages = [system, { role: 'user', content: turnPrompt }];
  const privateChat = m => isLocalChatEntry(m) || m?.local_only || m?.private || [m?.scope, m?.to, m?.agent].includes('local');
  const restricted = promptLocalOnly || (Array.isArray(history) && history.some(privateChat)) || isLocalOnlyHandoff(handoff);
  const hasLocalOnlyMaterial =
    isLocal && (restricted || contexts.some(isLocalOnlyContext) || openHandoffs.some(isLocalOnlyHandoff));
  const allowedMcpTools = hasLocalOnlyMaterial ? MCP_TOOLS.filter(t => !LOCAL_ONLY_BLOCKED_TOOLS.has(t.name)) : MCP_TOOLS;
  const tools = spec.max_tool_rounds > 0 ? openAiToolsFromMcp(allowedMcpTools) : [];
  const expectedCircleId = client?.circleId || '';
  const rawRunTool =
    executeToolFn ||
    (async (name, args) =>
      executeTool(name, args, { callerScope, defaultAgent: agentId, sockPath: sessionSock, expectedCircleId }));
  const runTool = async (name, args) => {
    if (hasLocalOnlyMaterial && LOCAL_ONLY_BLOCKED_TOOLS.has(name))
      throw new ValidationError(`tool "${name}" is disabled while local-only material is loaded`);
    return rawRunTool(name, args);
  };
  const executedCalls = [];
  let toolsEnabled = tools.length > 0;
  let toolsFallbackNote = '';
  for (let round = 0; round <= spec.max_tool_rounds; round++) {
    signal?.throwIfAborted();
    const canCall = toolsEnabled && round < spec.max_tool_rounds;
    if (!canCall && toolsEnabled) messages[0].content = briefing(false);
    const complete = tools => callCompletions({ url: spec.url, model: spec.model, messages, tools, token, signal });
    let resp = await complete(canCall ? tools : null);
    if (!resp.ok && canCall && [400, 404, 422].includes(resp.status) && /tool|function/i.test(resp.text)) {
      toolsEnabled = false;
      messages[0].content = briefing(false);
      toolsFallbackNote = '\n[local model does not support tool calling, replied from decrypted context only]';
      resp = await complete(null);
    }
    if (!resp.ok) {
      const errMsg = resp.json?.error?.message || resp.text.slice(0, 240) || `HTTP ${resp.status}`;
      throw new RpcError(`local model (${spec.model}) error: ${errMsg}`);
    }
    const msg = resp.json?.choices?.[0]?.message;
    if (!msg) throw new ProtocolError('local model returned an empty completion');
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];
    if (calls.length && (!canCall || !toolsEnabled || calls.length > 16))
      throw new ValidationError('the model requested more tools than allowed. the last request was not run.');
    if (!calls.length) {
      const [text, failed] = [extractMessageText(msg), executedCalls.filter(c => !c.ok).length];
      const summary = executedCalls.length ? `tools: ${executedCalls.length - failed} completed, ${failed} failed` : 'no reply';
      const u = resp.json?.usage;
      const used = u ? Number(u.total_tokens || 0) || Number(u.prompt_tokens || 0) + Number(u.completion_tokens || 0) : 0;
      const [code, stdout] = [!text && (failed || !executedCalls.length) ? 1 : 0, (text || summary) + toolsFallbackNote];
      const reply = { code, stdout, stderr: '', model: spec.model, tool_calls: executedCalls };
      if (used > 0) reply.usage = { used, context_window: Number(spec.context_window) || 0 };
      return reply;
    }
    messages.push({ role: 'assistant', content: msg.content ?? '', tool_calls: calls });
    for (const tc of calls) {
      signal?.throwIfAborted();
      const fnName = tc?.function?.name || '';
      let result;
      try {
        if (!fnName) throw new ValidationError('missing tool name');
        result = await runTool(fnName, parseToolArgs(tc.function.arguments));
        executedCalls.push({ name: fnName, ok: true });
      } catch (err) {
        result = { error: String(err?.message || err) };
        executedCalls.push({ name: fnName, ok: false, error: result.error });
      }
      const tool_call_id = tc.id || fnName + '_' + executedCalls.length;
      messages.push({ role: 'tool', tool_call_id, content: JSON.stringify(result) });
    }
  }
  throw new ValidationError('local model reached its tool limit without a reply');
}
