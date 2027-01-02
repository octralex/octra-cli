import crypto from 'node:crypto';
import { agentDisplayName, canonicalAgent } from './agent-names.js';
import { canonicalBase64, CIRCLE_RE, ensure, openGcm, parsePrivateJson, sealGcm, sha256Hex, useAndWipe } from './crypto-kdf.js';
import { CryptoError, ProtocolError } from './errors.js';
export const [CHAT_SYNC_SCHEMA, CHAT_SYNC_POLICY_SCHEMA] = ['octra-chat-sync-v1', 'octra-chat-sync-policy-v1'];
export const CHAT_SYNC_MODES = Object.freeze(['device', 'sync', 'memory-only']);
export const [DEFAULT_CHAT_SYNC_CAP_OU, DEFAULT_QUIET_MS, DEFAULT_MAX_WAIT_MS] = [50000, 2000, 5000];
export const [DEFAULT_ACTIVE_POLL_MS, DEFAULT_IDLE_POLL_MS, DEFAULT_MAX_POLL_MS] = [5000, 20000, 60000];
export const [MAX_INLINE_BATCH_MESSAGES, MAX_HEAD_MESSAGES, MAX_DOC_BYTES] = [24, 200, 256 * 1024];
export const [MAX_PAGE_DEPTH, MAX_CONFLICT_RETRIES, MIN_WALLET_RESERVE_OU] = [32, 3, 5000];
const [SLOT_ROOT, CACHE_DOMAIN] = ['chat/sync/v1/', 'octra:chat:local-cache:v1:'];
const [MIN_CACHE_BYTES, GENERATION_RE] = [12 + 16 + 2, /^(?:initial|[a-f0-9]{64})$/];
const PAGE_SLOT_RE = /^chat\/sync\/v1\/page\/[a-f0-9]{64}$/;
const EXCLUDED_SOURCES = ['error', 'system', 'local', 'command', 'tool'];
const [EXCLUDED_SENDERS, EXCLUDED_RECIPIENTS] = [
  ['local', 'onchain', 'error', 'system'],
  ['local', 'onchain']
];
const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:V[23]|PW1|E2E3|OCS1):[A-Za-z0-9+/=:_-]{20,}/,
  /\bW[12]:[A-Za-z0-9+/=]{20,}:[A-Za-z0-9+/=]{20,}/,
  /\bOCTRA_OWNER_TOKEN\b/,
  /\bsk-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{20,}/,
  /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{20,}/i,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/,
  /"(?:private_key|secret_key|seed_phrase|mnemonic|password|passphrase|api_key|token)"\s*:\s*"[^"]{6,}"/i,
  /\b(?:private[_ -]?key|secret[_ -]?key|seed[_ -]?phrase|mnemonic|password|passphrase|api[_ -]?key)\s*[:=]\s*\S+/i,
  /\b(?:octra_circle_auth_v\d+|octra_encryptedBalance)\|/,
  /\bstaging_remove\|[0-9a-f]{64}/i,
  /(?:^|[\s"'`(])(?:\/Users\/|\/home\/|\/etc\/|\/var\/|\/private\/|~\/|[A-Za-z]:\\)[^\s"'`)]+/
];
function scopeFields({ network = '', circleId = '', owner = '' } = {}) {
  const [net, circle, wallet] = [network || 'devnet', circleId, owner].map(value => String(value || '').trim());
  ensure(circle, 'circle ID required for chat sync scope');
  return [net.toLowerCase(), circle, wallet];
}
export const chatSyncScopeId = scope => sha256Hex(scopeFields(scope).join('|')).slice(0, 32);
export function chatHeadSlot(gen) {
  ensure(GENERATION_RE.test(String(gen || '')), `invalid chat sync generation: ${gen}`);
  return `${SLOT_ROOT}${gen}/head`;
}
export const chatPageSlot = bodyText => `${SLOT_ROOT}page/${sha256Hex(String(bodyText || ''))}`;
export const isValidChatPageSlot = slot => typeof slot === 'string' && PAGE_SLOT_RE.test(slot);
export function deriveChatGeneration(marker) {
  if (marker === null) return 'initial';
  return typeof marker?.body === 'string' && marker.body ? sha256Hex(marker.body) : null;
}
export function deriveLocalCacheKey(slotKey, scope) {
  const usable = Buffer.isBuffer(slotKey) && slotKey.length === 32;
  ensure(usable, 'unlocked circle slotKey required for encrypted chat sync cache');
  const info = Buffer.from(CACHE_DOMAIN + scopeFields(scope).join(':'), 'utf8');
  return Buffer.from(crypto.hkdfSync('sha256', slotKey, Buffer.alloc(32), info, 32));
}
function cacheAad(key, scopeId) {
  ensure(Buffer.isBuffer(key) && key.length === 32, 'chat sync cache key must be 32 bytes');
  ensure(typeof scopeId === 'string' && scopeId.trim(), 'chat sync cache scope ID required');
  return Buffer.from(CACHE_DOMAIN + scopeId, 'utf8');
}
export function encryptLocalState(key, scopeId, obj) {
  const aad = cacheAad(key, scopeId);
  const iv = crypto.randomBytes(12);
  const sealed = useAndWipe(Buffer.from(JSON.stringify(obj), 'utf8'), plain => sealGcm(key, iv, plain, aad));
  return `OCS1:${Buffer.concat([iv, sealed]).toString('base64')}\n`;
}
export function decryptLocalState(key, scopeId, rawText) {
  const [aad, text] = [cacheAad(key, scopeId), String(rawText || '').trim()];
  ensure(text.startsWith('OCS1:'), 'corrupt encrypted chat sync cache', CryptoError);
  const raw = canonicalBase64(text.slice(5));
  ensure(raw && raw.length >= MIN_CACHE_BYTES, 'truncated encrypted chat sync cache', CryptoError);
  const opened = openGcm(key, raw.subarray(0, 12), raw.subarray(12), aad);
  return useAndWipe(opened, plain => parsePrivateJson(plain.toString('utf8'), 'chat sync cache is not valid JSON'));
}
export function containsSensitiveMaterial(text) {
  const s = String(text || '');
  return Boolean(s) && SENSITIVE_PATTERNS.some(rx => rx.test(s));
}
function ineligibleReason(msg, mode, excludedIds) {
  if (mode !== 'sync') return 'sync mode not enabled';
  if (!msg || typeof msg !== 'object') return 'empty message';
  if (msg.remote) return 'imported message';
  if (!String(msg.text || '').trim()) return 'empty text';
  if (!['user', 'agent'].includes(msg.role)) return 'non-turn entry';
  if (EXCLUDED_SOURCES.includes(msg.source)) return 'excluded source: ' + msg.source;
  if (msg.visibility === 'local-only') return 'local-only visibility';
  const [from, to] = [msg.from, msg.to].map(who => String(who || '').toLowerCase());
  if (EXCLUDED_SENDERS.includes(from) || EXCLUDED_RECIPIENTS.includes(to)) return 'local or non-shared participant';
  if (msg.file_derived) return 'derived from local folder access';
  if (msg.reply_to && excludedIds?.has(msg.reply_to)) return 'reply to excluded local turn';
  if (containsSensitiveMaterial(msg.text)) return 'contains local path, credential, or signing material';
  return '';
}
export function evaluateSyncEligibility(msg, { mode = 'device', excludedIds = null } = {}) {
  const reason = ineligibleReason(msg, mode, excludedIds);
  return { eligible: !reason, reason };
}
export function makeSyncMessage(fields = {}) {
  const { id = '', role = 'user', from = 'owner', to = '', replyTo = null, gen = null, source = 'chat' } = fields;
  const { visibility = 'shared', fileDerived = false, text = '', ts = '', deviceId = '' } = fields;
  const isAgent = role === 'agent';
  const userHandle = v =>
    String(v || 'owner')
      .trim()
      .slice(0, 48) || 'owner';
  const who = v => (v === 'owner' ? 'owner' : canonicalAgent(v) || String(v || '').toLowerCase());
  const msgId = id || 'msg_' + crypto.randomBytes(8).toString('hex');
  const head = {
    id: msgId,
    role: isAgent ? 'agent' : 'user',
    from: isAgent ? who(from) : userHandle(from),
    to: isAgent ? userHandle(to || 'owner') : who(to)
  };
  const refs = { ...(replyTo && { reply_to: String(replyTo) }), ...(gen && { gen: String(gen) }) };
  const meta = { source: String(source || 'chat'), visibility: visibility === 'local-only' ? 'local-only' : 'shared' };
  const tail = { ...(fileDerived && { file_derived: true }), text: String(text || ''), ts: ts || new Date().toISOString() };
  return { ...head, ...refs, ...meta, ...tail, ...(deviceId && { device_id: String(deviceId) }) };
}
export function wireMessage(msg) {
  const [role, from, to] = [msg.role === 'agent' ? 'agent' : 'user', String(msg.from || 'owner'), String(msg.to || '')];
  const head = { id: String(msg.id), role, from, to, ...(msg.reply_to && { reply_to: String(msg.reply_to) }) };
  const [source, text, ts] = [String(msg.source || 'chat'), String(msg.text || ''), String(msg.ts || '')];
  return { ...head, source, visibility: 'shared', text, ts };
}
export function feedEntryFromSyncMessage(msg, { labelFor = null, remote = false, selfHandle = '' } = {}) {
  const label = typeof labelFor === 'function' ? labelFor : agentDisplayName;
  let kind;
  if (msg.role === 'user') {
    const [sender, self] = [String(msg.from || '').trim(), String(selfHandle || '').trim()];
    const isSelf = !sender || sender.toLowerCase() === 'owner' || (self && sender.toLowerCase() === self.toLowerCase());
    kind = (isSelf ? 'you' : 'peer:' + sender) + ' / ' + label(msg.to || 'claude');
  } else {
    kind = label(msg.from || 'claude');
  }
  const refs = { ...(msg.gen && { gen: msg.gen }), ...(msg.reply_to && { reply_to: msg.reply_to }) };
  const flags = { ...(msg.file_derived && { fileDerived: true }), synced: true, ...(remote && { remote: true }) };
  return { id: msg.id, kind, text: msg.text, ts: msg.ts || new Date().toISOString(), ...refs, ...flags };
}
const requireDoc = (ok, message) => ensure(ok, message, ProtocolError);
function parseDocMessage(m, gen, seen) {
  requireDoc(m && typeof m === 'object', 'invalid message entry in chat sync document');
  const id = String(m.id || '').trim();
  requireDoc(id && id.length <= 64 && !seen.has(id), `invalid or duplicate message id: ${id.slice(0, 64)}`);
  requireDoc(['user', 'agent'].includes(m.role), `invalid message role for ${id}`);
  requireDoc(typeof m.text === 'string', `invalid message text for ${id}`);
  seen.add(id);
  const from = String(m.from || (m.role === 'user' ? 'owner' : 'agent')).slice(0, 48);
  const to = String(m.to || (m.role === 'agent' ? 'owner' : '')).slice(0, 48);
  const reply = m.reply_to ? { reply_to: String(m.reply_to).slice(0, 64) } : {};
  const refs = { ...reply, gen, source: String(m.source || 'chat').slice(0, 24) };
  return { id, role: m.role, from, to, ...refs, visibility: 'shared', text: m.text, ts: String(m.ts || '') };
}
function parseDocBody(rawBody) {
  const body = String(rawBody || '');
  const bytes = Buffer.byteLength(body, 'utf8');
  requireDoc(bytes > 0 && bytes <= MAX_DOC_BYTES, `chat sync document exceeds size bounds (${bytes} bytes)`);
  try {
    return JSON.parse(body);
  } catch (err) {
    const safeCause = Object.assign(new Error(err?.name || 'SyntaxError'), { name: err?.name || 'SyntaxError' });
    throw new ProtocolError('invalid chat sync JSON document', { cause: safeCause, details: { reason: safeCause.name } });
  }
}
export function validateChatDoc(rawBody, expectedGen = null) {
  const doc = parseDocBody(rawBody);
  requireDoc(doc && typeof doc === 'object' && !Array.isArray(doc), 'chat sync document must be a JSON object');
  const { v, gen, prev = null, prev_circle = null, messages } = doc;
  requireDoc(v === 1, 'unsupported chat sync document version');
  requireDoc(typeof gen === 'string' && GENERATION_RE.test(gen), 'chat sync document missing valid generation');
  requireDoc(!expectedGen || gen === expectedGen, `chat sync generation mismatch (${gen} !== ${expectedGen})`);
  requireDoc(prev === null || isValidChatPageSlot(prev), 'invalid previous chat page pointer');
  const linked = prev_circle === null || (typeof prev_circle === 'string' && CIRCLE_RE.test(prev_circle));
  requireDoc(linked, 'invalid previous circle reference');
  const listed = Array.isArray(messages) && messages.length <= MAX_HEAD_MESSAGES;
  requireDoc(listed, 'chat sync document messages array invalid or exceeds limit');
  const seen = new Set();
  return { v: 1, gen, prev, prev_circle, messages: messages.map(m => parseDocMessage(m, gen, seen)) };
}
export function mergeMessageLists(committed, incoming) {
  const byId = new Map(committed.map(m => [m.id, m]));
  const merged = [...committed];
  for (const m of incoming) {
    const known = byId.get(m.id);
    if (!known) {
      byId.set(m.id, m);
      merged.push(m);
    } else if (known.text !== m.text || known.role !== m.role || known.from !== m.from)
      throw new ProtocolError(`conflicting body for message id ${m.id}`);
  }
  return merged;
}
