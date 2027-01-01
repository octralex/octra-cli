import { readJsonFileIfExists } from './fs-safe.js';
import { isLocalOnlyContext } from './agent-names.js';
import { chatExcerpt } from './chat.js';
import { ValidationError } from './errors.js';
import { getConfigPath, saveAgentPreference } from './session-state.js';
const provider = (label, rows) => {
  const models = rows.map(([id, name, context_window, extra]) => ({ id, label: name, context_window, ...extra }));
  return { label, default_model: models[0].id, models };
};
const [FAST, M1, C200, C272] = [{ fast: true }, 1048576, 200000, 272000];
export const PROVIDER_MODELS = {
  claude: provider('claude code', [
    ['haiku', 'haiku (fast / lowest tier)', C200, FAST],
    ['sonnet', 'sonnet (balanced)', C200],
    ['opus', 'opus (deep reasoning)', C200]
  ]),
  codex: provider('codex', [
    ['low', 'fast / low reasoning (default)', C272, { effort: 'low', fast: true }],
    ['medium', 'balanced / medium reasoning', C272, { effort: 'medium' }],
    ['high', 'deep / high reasoning', C272, { effort: 'high' }],
    ['gpt-5.4-mini', 'gpt-5.4-mini (fast)', C272, { effort: 'low', fast: true }],
    ['gpt-5.4', 'gpt-5.4', C272, { effort: 'medium' }]
  ]),
  kimi: provider('kimi', [
    ['kimi-code/k3.2-flash', 'k3.2 flash (fast / lowest tier)', M1, FAST],
    ['kimi-code/k3-256k', 'k3 256k', 262144],
    ['kimi-code/k3', 'k3 (1M context)', M1],
    ['kimi-code/k3.1-pro', 'k3.1 pro (deep)', M1]
  ]),
  agy: provider('antigravity', [
    ['gemini-4-carbon-low', 'gemini carbon low (fast)', 1000000, FAST],
    ['gemini-4-hydrogen-low', 'gemini hydrogen low (fast)', 1000000, FAST],
    ['gemini-4-neon-low', 'gemini neon low', 1000000],
    ['gemini-4-neon-medium', 'gemini neon medium', 1000000],
    ['gemini-4-neon-high', 'gemini neon high', 1000000],
    ['claude-sonnet-5-5-low', 'claude sonnet 5.5 low', C200]
  ])
};
export function loadAgentModels() {
  const config = readJsonFileIfExists(getConfigPath());
  if (!config.ok) throw config.error;
  const raw = config.data?.agent_models;
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? { ...raw } : {};
}
export function getAgentModel(agentId, { localModel = null, customAgents = [], demo = false, agentModels = null } = {}) {
  if (agentId === 'local') return localModel?.model || 'unconfigured';
  if (agentId === 'onchain') return 'coming soon';
  const saved = demo ? {} : agentModels && typeof agentModels === 'object' ? agentModels : loadAgentModels();
  if (saved[agentId]) return String(saved[agentId]);
  const custom = customAgents.find(a => a.id === agentId);
  if (custom?.default_model) return String(custom.default_model);
  return PROVIDER_MODELS[agentId]?.default_model || 'default';
}
export function cleanModelId(model) {
  const m = String(model || '').trim();
  if (m && (m.startsWith('-') || /[\s\x00-\x1f\x7f]/.test(m))) throw new ValidationError(`invalid model id: ${m}`);
  return m;
}
export const saveAgentModel = (id, model) => saveAgentPreference('agent_models', id, cleanModelId(model));
export function shortModelName(agentId, modelId) {
  const m = String(modelId || '').trim();
  if (!m || m === 'default') return '';
  if (agentId === 'onchain') return 'coming soon';
  if (agentId === 'codex' && Object.hasOwn({ low: 1, medium: 1, high: 1 }, m))
    return { low: 'fast-low', medium: 'med', high: 'high' }[m];
  return m.replace(/^(kimi-code\/|gemini-4-|claude-)/, '').slice(0, 22);
}
export function modelContextWindow(agentId, modelId, { localModel = null, customAgents = [] } = {}) {
  if (agentId === 'local') return Number(localModel?.context_window) || 32768;
  const custom = customAgents.find(a => a.id === agentId);
  if (custom?.context_window) return Number(custom.context_window) || 128000;
  const list = PROVIDER_MODELS[agentId]?.models || [];
  return list.find(m => m.id === modelId)?.context_window || list[0]?.context_window || 128000;
}
export function modelCliArgs(agentId, modelId) {
  const m = cleanModelId(modelId);
  if (!m || m === 'default') return [];
  if (agentId === 'claude' || agentId === 'agy') return ['--model', m];
  if (agentId === 'kimi') return ['-m', m];
  if (agentId !== 'codex') return [];
  if (['low', 'medium', 'high'].includes(m)) return ['-c', `model_reasoning_effort="${m}"`];
  const preset = PROVIDER_MODELS.codex.models.find(x => x.id === m);
  return preset?.effort ? ['-m', m, '-c', `model_reasoning_effort="${preset.effort}"`] : ['-m', m];
}
export function parseProviderJsonOutput(agentId, rawStdout, strict = false) {
  const text = String(rawStdout || '').trim();
  if (!text) return { text: '', usage: null, model: '' };
  if (!strict && !text.startsWith('{')) return { text, usage: null, model: '' };
  try {
    const obj = JSON.parse(text);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return { text: 'invalid agent JSON response', isError: true };
    const outText = [obj.result, obj.response, obj.text, obj.content].find(t => typeof t === 'string') ?? text;
    const u = obj.usage || {};
    const [input, output] = [u.input_tokens || u.prompt_tokens, u.output_tokens || u.completion_tokens];
    const counts = [input, u.cache_creation_input_tokens, u.cache_read_input_tokens, output];
    const used = counts.reduce((sum, n) => sum + Number(n || 0), 0) || Number(u.total_tokens || 0);
    const [key, info] = Object.entries(obj.modelUsage || {})[0] || [];
    const usage = used > 0 ? { used, context_window: Number(info?.contextWindow) || 0 } : null;
    return { text: outText.trim(), model: String(obj.model || key || ''), usage, ...(obj.is_error && { isError: true }) };
  } catch (err) {
    if (!(err instanceof SyntaxError)) throw err;
    if (strict) return { text: 'invalid agent JSON response', isError: true };
    return { text, usage: null, model: '' };
  }
}
export function estimateContextStatus(app, agentId) {
  const [model, tracked] = [getAgentModel(agentId, app), app.contextUsage?.get(agentId)];
  const windowSize = tracked?.context_window || modelContextWindow(agentId, model, app);
  let used = tracked?.used || 0;
  if (!used) {
    let chars = 3200;
    const includeLocal = agentId === 'local';
    for (const m of app.memory || [])
      if (m.pinned && !m.locked && (includeLocal || !isLocalOnlyContext(m))) chars += String(m.body || '').length;
    for (const item of chatExcerpt(app.feed, { includeLocal }).items) chars += item.text.length + 24;
    used = Math.ceil(chars / 4);
  }
  const pctLeft = Math.max(0, Math.min(100, Math.round(((windowSize - used) / Math.max(1, windowSize)) * 100)));
  return { model, shortModel: shortModelName(agentId, model), used, window: windowSize, pctLeft };
}
