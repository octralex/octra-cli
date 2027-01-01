import { ValidationError } from './errors.js';
export const AGENT_IDS = ['claude', 'codex', 'kimi', 'agy'];
export const AGENT_LABELS = { claude: 'claude code', codex: 'codex', kimi: 'kimi', agy: 'antigravity', local: 'local' };
export const [LOCAL_ONLY_TAG, CHAT_SESSION_SLOT, CHAT_SYNC_PREFIX] = ['local-only', 'chat/session', 'chat/sync/'];
export const [CONTEXT_BLOB_CHUNK_BYTES, EXPECTED_WASM_VERSION] = [32768, 'octracloud-wasm/1.3'];
const HIDDEN_TREES = ['chat/sync', 'records/git', 'records/history'];
const SYSTEM_SLOTS = ['agents.md', 'routines/schedule', 'memory/charter', 'docs/manifest'];
const ALIASES = {
  claude: ['claude-code', 'claude code'],
  codex: ['codex-cli'],
  kimi: ['kimi-cli', 'kimi-code'],
  agy: ['antigravity', 'gemini'],
  local: ['private', 'ollama']
};
const [isKnown, isBlank] = [id => Object.hasOwn(AGENT_LABELS, id), v => v === undefined || v === null || v === ''];
const [inTree, trimLow] = [(slot, root) => slot === root || slot.startsWith(root + '/'), v => `${v || ''}`.trim().toLowerCase()];
const cleanSlot = slot => {
  const s = trimLow(slot)
    .replace(/^\/+|\/+$/g, '')
    .replace(/\s+/g, '-');
  if (!s || s.length > 128) throw new ValidationError('context slot name must be 1..128 characters');
  return s;
};
export function resolveAgentId(raw, strict = true) {
  const key = trimLow(raw);
  const id = Object.keys(ALIASES).find(known => ALIASES[known].includes(key)) || key;
  if (!strict || isKnown(id)) return id;
  throw new ValidationError(`unsupported agent: ${raw} (expected local, claude, codex, kimi, antigravity)`);
}
export const agentDisplayName = id => (k => (isKnown(k) ? AGENT_LABELS[k] : String(id || '')))(resolveAgentId(id, false));
export const canonicalAgent = raw => (k => (isKnown(k) ? k : raw))(resolveAgentId(raw, false));
export const isLocalOnlyContext = c => Array.isArray(c?.tags) && c.tags.some(tag => trimLow(tag) === LOCAL_ONLY_TAG);
export const isChatSyncSlot = slot => inTree(trimLow(slot).replace(/^\/+|\/+$/g, ''), 'chat/sync');
export const isHiddenAgentReadSlot = slot =>
  !isBlank(slot) && (s => s === CHAT_SESSION_SLOT || HIDDEN_TREES.some(root => inTree(s, root)))(cleanSlot(slot));
export const isReservedSystemSlot = slot =>
  !isBlank(slot) &&
  (s => isHiddenAgentReadSlot(s) || SYSTEM_SLOTS.includes(s) || inTree(s, 'records/handoffs') || s.startsWith('docs/pages/'))(
    cleanSlot(slot)
  );
export const isLocalOnlyHandoff = h =>
  Boolean(h && !h.locked) && (h.private === true || String(h.to_agent || '').toLowerCase() === 'local' || isLocalOnlyContext(h));
const parseWasmVersion = v => /^octracloud-wasm\/(\d+)\.(\d+)(?:\.(\d+))?$/.exec(String(v || '').trim());
const isOutdatedCircleVersionParts = (h, w) =>
  (Number(h[1]) - Number(w[1]) || Number(h[2]) - Number(w[2]) || Number(h[3] || 0) - Number(w[3] || 0)) < 0;
export function isOutdatedCircleVersion(version) {
  const have = parseWasmVersion(version);
  return Boolean(have) && isOutdatedCircleVersionParts(have, parseWasmVersion(EXPECTED_WASM_VERSION));
}
export const isSupportedCircleVersion = version => Boolean(parseWasmVersion(version)) && !isOutdatedCircleVersion(version);
export function splitUtf8ByByteBudget(text, maxBytes = CONTEXT_BLOB_CHUNK_BYTES) {
  if (!(maxBytes >= 4)) throw new ValidationError('chunk size must be at least 4 bytes');
  const [bytes, chunks] = [Buffer.from(String(text ?? ''), 'utf8'), []];
  let start = 0;
  while (bytes.length - start > maxBytes) {
    let end = start + maxBytes;
    while ((bytes[end] & 0xc0) === 0x80) end -= 1;
    chunks.push(bytes.toString('utf8', start, end));
    start = end;
  }
  chunks.push(bytes.toString('utf8', start));
  if (chunks.length >= 2 && maxBytes >= 6) {
    const last = Buffer.from(chunks.at(-1), 'utf8');
    if (last.length < 3) {
      const prev = Buffer.from(chunks.at(-2), 'utf8');
      let split = prev.length - (3 - last.length);
      while (split > 0 && (prev[split] & 0xc0) === 0x80) split -= 1;
      if (split >= 3)
        chunks.splice(-2, 2, prev.toString('utf8', 0, split), Buffer.concat([prev.subarray(split), last]).toString('utf8'));
    }
  }
  return chunks;
}
