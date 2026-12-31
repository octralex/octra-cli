import fs from 'node:fs';
import { isLocalOnlyContext } from './agent-names.mjs';
import { chatExcerpt } from './chat.mjs';
import { getConfigPath, loadLocalConfig, saveLocalConfig } from './session.mjs';

export const PROVIDER_MODELS = {
  claude: {
    label: 'claude code',
    default_model: 'haiku',
    models: [
      { id: 'haiku', label: 'haiku (fast / lowest tier)', context_window: 200000, fast: true },
      { id: 'sonnet', label: 'sonnet (balanced)', context_window: 200000 },
      { id: 'opus', label: 'opus (deep reasoning)', context_window: 200000 }
    ]
  },
  codex: {
    label: 'codex',
    default_model: 'low',
    models: [
      { id: 'low', label: 'fast / low reasoning (default)', context_window: 272000, effort: 'low', fast: true },
      { id: 'medium', label: 'balanced / medium reasoning', context_window: 272000, effort: 'medium' },
      { id: 'high', label: 'deep / high reasoning', context_window: 272000, effort: 'high' },
      { id: 'gpt-5.4-mini', label: 'gpt-5.4-mini (fast)', context_window: 272000, effort: 'low', fast: true },
      { id: 'gpt-5.4', label: 'gpt-5.4', context_window: 272000, effort: 'medium' }
    ]
  },
  kimi: {
    label: 'kimi',
    default_model: 'kimi-code/k3.2-flash',
    models: [
      { id: 'kimi-code/k3.2-flash', label: 'k3.2 flash (fast / lowest tier)', context_window: 1048576, fast: true },
      { id: 'kimi-code/k3-256k', label: 'k3 256k', context_window: 262144 },
      { id: 'kimi-code/k3', label: 'k3 (1M context)', context_window: 1048576 },
      { id: 'kimi-code/k3.1-pro', label: 'k3.1 pro (deep)', context_window: 1048576 }
    ]
  },
  agy: {
    label: 'antigravity',
    default_model: 'gemini-4-carbon-low',
    models: [
      { id: 'gemini-4-carbon-low', label: 'gemini carbon low (fast)', context_window: 1000000, fast: true },
      { id: 'gemini-4-hydrogen-low', label: 'gemini hydrogen low (fast)', context_window: 1000000, fast: true },
      { id: 'gemini-4-neon-low', label: 'gemini neon low', context_window: 1000000 },
      { id: 'gemini-4-neon-medium', label: 'gemini neon medium', context_window: 1000000 },
      { id: 'gemini-4-neon-high', label: 'gemini neon high', context_window: 1000000 },
      { id: 'claude-sonnet-5-5-low', label: 'claude sonnet 5.5 low', context_window: 200000 }
    ]
  }
};

export function loadAgentModels() {
  const cfgPath = getConfigPath();
  if (!fs.existsSync(cfgPath)) return {};
  try {
    const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    const raw = cfg?.agent_models;
    return (raw && typeof raw === 'object' && !Array.isArray(raw)) ? { ...raw } : {};
  } catch {
    return {};
  }
}

export function getAgentModel(agentId, { localModel = null, customAgents = [], demo = false } = {}) {
  if (agentId === 'local') return localModel?.model || 'unconfigured';
  if (agentId === 'onchain') return 'coming soon';
  const saved = demo ? {} : loadAgentModels();
  if (saved[agentId]) return String(saved[agentId]);
  const custom = customAgents.find(a => a.id === agentId);
  if (custom?.default_model) return String(custom.default_model);
  return PROVIDER_MODELS[agentId]?.default_model || 'default';
}

export function saveAgentModel(agentId, modelId) {
  const cfg = loadLocalConfig();
  const map = (cfg.agent_models && typeof cfg.agent_models === 'object' && !Array.isArray(cfg.agent_models))
    ? { ...cfg.agent_models }
    : {};
  const clean = String(modelId || '').trim();
  if (clean) map[agentId] = clean;
  else delete map[agentId];
  const next = { ...cfg };
  if (Object.keys(map).length) next.agent_models = map;
  else delete next.agent_models;
  saveLocalConfig(next);
  return map;
}

export function shortModelName(agentId, modelId) {
  const m = String(modelId || '').trim();
  if (!m || m === 'default') return '';
  if (agentId === 'onchain') return 'coming soon';
  if (m === 'low' && agentId === 'codex') return 'fast-low';
  if (m === 'medium' && agentId === 'codex') return 'med';
  if (m === 'high' && agentId === 'codex') return 'high';
  return m
    .replace(/^kimi-code\//, '')
    .replace(/^gemini-4-/, '')
    .replace(/^claude-/, '')
    .slice(0, 22);
}

export function modelContextWindow(agentId, modelId, { localModel = null, customAgents = [] } = {}) {
  if (agentId === 'local') return Number(localModel?.context_window) || 32768;
  const custom = customAgents.find(a => a.id === agentId);
  if (custom?.context_window) return Number(custom.context_window) || 128000;
  const list = PROVIDER_MODELS[agentId]?.models || [];
  const hit = list.find(m => m.id === modelId);
  if (hit?.context_window) return hit.context_window;
  if (agentId === 'claude') return 200000;
  if (agentId === 'codex') return 272000;
  if (agentId === 'kimi') return 1048576;
  if (agentId === 'agy') return 1000000;
  return 128000;
}

export function modelCliArgs(agentId, modelId) {
  const m = String(modelId || '').trim();
  if (!m || m === 'default') return [];
  if (agentId === 'claude') return ['--model', m];
  if (agentId === 'codex') {
    if (['low', 'medium', 'high'].includes(m)) {
      return ['-c', `model_reasoning_effort="${m}"`];
    }
    const preset = PROVIDER_MODELS.codex.models.find(x => x.id === m);
    const args = ['-m', m];
    if (preset?.effort) args.push('-c', `model_reasoning_effort="${preset.effort}"`);
    return args;
  }
  if (agentId === 'kimi') return ['-m', m];
  if (agentId === 'agy') return ['--model', m];
  return [];
}

export function parseProviderJsonOutput(agentId, rawStdout) {
  const text = String(rawStdout || '').trim();
  if (!text) return { text: '', usage: null, model: '' };
  if (!text.startsWith('{')) return { text, usage: null, model: '' };
  try {
    const obj = JSON.parse(text);
    const outText = typeof obj.result === 'string' ? obj.result
      : typeof obj.response === 'string' ? obj.response
      : typeof obj.text === 'string' ? obj.text
      : typeof obj.content === 'string' ? obj.content
      : text;
    let used = 0;
    let contextWindow = 0;
    let model = String(obj.model || '');
    if (obj.usage && typeof obj.usage === 'object') {
      const u = obj.usage;
      used = Number(u.input_tokens || u.prompt_tokens || 0)
        + Number(u.cache_creation_input_tokens || 0)
        + Number(u.cache_read_input_tokens || 0)
        + Number(u.output_tokens || u.completion_tokens || 0);
      if (u.total_tokens && !used) used = Number(u.total_tokens);
    }
    if (obj.modelUsage && typeof obj.modelUsage === 'object') {
      const entries = Object.entries(obj.modelUsage);
      if (entries.length) {
        const [mName, info] = entries[0];
        if (!model) model = mName;
        if (info?.contextWindow) contextWindow = Number(info.contextWindow);
      }
    }
    return {
      text: outText.trim(),
      model,
      usage: used > 0 ? { used, context_window: contextWindow || 0 } : null
    };
  } catch {
    return { text, usage: null, model: '' };
  }
}

export function estimateContextStatus(app, agentId) {
  const model = getAgentModel(agentId, app);
  const tracked = app.contextUsage?.get(agentId);
  const windowSize = tracked?.context_window || modelContextWindow(agentId, model, { localModel: app.localModel, customAgents: app.customAgents || [] });
  let used = tracked?.used || 0;
  if (!used) {
    let chars = 3200;
    const includeLocal = agentId === 'local';
    for (const m of app.memory || []) {
      if (m.pinned && !m.locked && (includeLocal || !isLocalOnlyContext(m))) chars += String(m.body || '').length;
    }
    for (const item of chatExcerpt(app.feed, { includeLocal }).items) chars += item.text.length + 24;
    used = Math.ceil(chars / 4);
  }
  const pctLeft = Math.max(0, Math.min(100, Math.round(((windowSize - used) / Math.max(1, windowSize)) * 100)));
  return {
    model,
    shortModel: shortModelName(agentId, model),
    used,
    window: windowSize,
    pctLeft
  };
}
