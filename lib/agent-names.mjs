export const AGENT_IDS = ['claude', 'codex', 'kimi', 'agy'];
export const AGENT_LABELS = {
  claude: 'claude code',
  codex: 'codex',
  kimi: 'kimi',
  agy: 'antigravity',
  local: 'local'
};

export function agentDisplayName(id) {
  const norm = resolveAgentId(id, false);
  return AGENT_LABELS[norm] || String(id || '');
}

export function resolveAgentId(raw, strict = true) {
  const k = String(raw || '').trim().toLowerCase();
  if (k === 'claude' || k === 'claude-code' || k === 'claude code') return 'claude';
  if (k === 'codex' || k === 'codex-cli') return 'codex';
  if (k === 'kimi' || k === 'kimi-cli' || k === 'kimi-code') return 'kimi';
  if (k === 'agy' || k === 'antigravity' || k === 'gemini') return 'agy';
  if (k === 'local' || k === 'private' || k === 'ollama') return 'local';
  if (strict) throw new Error(`unsupported agent: ${raw} (expected local, claude, codex, kimi, antigravity)`);
  return k;
}

export function canonicalAgent(raw) {
  const id = resolveAgentId(raw, false);
  return (AGENT_IDS.includes(id) || id === 'local') ? id : raw;
}

export const LOCAL_ONLY_TAG = 'local-only';

export function isLocalOnlyContext(c) {
  return Boolean(Array.isArray(c?.tags) && c.tags.some((t) => String(t || '').toLowerCase() === LOCAL_ONLY_TAG));
}
