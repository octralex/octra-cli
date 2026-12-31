import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { canonicalAgent } from './agent-names.mjs';
import { CHAT_SESSION_SLOT, CHAT_SYNC_PREFIX, isChatSyncSlot } from './client.mjs';
import { CIRCLE_RE, sha256Hex } from './crypto.mjs';

export const CHAT_SYNC_SCHEMA = 'octra-chat-sync-v1';
export const CHAT_SYNC_POLICY_SCHEMA = 'octra-chat-sync-policy-v1';
export const CHAT_SYNC_MODES = Object.freeze(['device', 'sync', 'memory-only']);
export const DEFAULT_CHAT_SYNC_CAP_OU = 50000;
export const DEFAULT_QUIET_MS = 2000;
export const DEFAULT_MAX_WAIT_MS = 5000;
export const DEFAULT_ACTIVE_POLL_MS = 5000;
export const DEFAULT_IDLE_POLL_MS = 20000;
export const DEFAULT_MAX_POLL_MS = 60000;
export const MAX_INLINE_BATCH_MESSAGES = 24;
export const MAX_HEAD_MESSAGES = 200;
export const MAX_DOC_BYTES = 256 * 1024;
export const MAX_PAGE_DEPTH = 32;
export const MAX_CONFLICT_RETRIES = 3;
export const MIN_WALLET_RESERVE_OU = 5000;

const SENSITIVE_PATTERNS = [
  /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/i,
  /\b(?:V[23]|PW1|E2E3):[A-Za-z0-9+/=:_-]{20,}/,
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
  /\boctra_circle_auth_v\d+\|/,
  /\bstaging_remove\|[0-9a-f]{64}/i,
  /(?:^|[\s"'`(])(?:\/Users\/|\/home\/|\/etc\/|\/var\/|\/private\/|~\/|[A-Za-z]:\\)[^\s"'`)]+/
];

function defaultStateDir() {
  return process.env.OCTRA_HOME || process.env.OCTRA_CLOUD_HOME || path.join(os.homedir(), '.octra');
}

function writeAtomic(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, data, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, filePath);
}

export function chatSyncScopeId({ network = '', circleId = '', owner = '' } = {}) {
  const net = String(network || 'devnet').trim().toLowerCase();
  const cid = String(circleId || '').trim();
  const own = String(owner || '').trim();
  if (!cid) throw new Error('circle ID required for chat sync scope');
  return sha256Hex(`${net}|${cid}|${own}`).slice(0, 32);
}

export function chatSyncPolicyPath(scope, stateDir = '') {
  const id = typeof scope === 'string' ? scope : chatSyncScopeId(scope);
  return path.join(stateDir || defaultStateDir(), `chat-sync-policy-${id}.json`);
}

export function chatSyncStorePath(scope, stateDir = '') {
  const id = typeof scope === 'string' ? scope : chatSyncScopeId(scope);
  return path.join(stateDir || defaultStateDir(), `chat-sync-${id}.enc`);
}

export function chatSyncLockPath(scope, stateDir = '') {
  const id = typeof scope === 'string' ? scope : chatSyncScopeId(scope);
  return path.join(stateDir || defaultStateDir(), `chat-sync-${id}.lock`);
}

function pidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  if (n === process.pid) return true;
  try {
    process.kill(n, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

export function chatHeadSlot(gen) {
  if (!gen || !/^(?:initial|[a-f0-9]{64})$/.test(String(gen))) {
    throw new Error(`invalid chat sync generation: ${gen}`);
  }
  return `${CHAT_SYNC_PREFIX}v1/${gen}/head`;
}

export function chatPageSlot(bodyText) {
  return `${CHAT_SYNC_PREFIX}v1/page/${sha256Hex(String(bodyText || ''))}`;
}

export function isValidChatPageSlot(slot) {
  return /^chat\/sync\/v1\/page\/[a-f0-9]{64}$/.test(String(slot || ''));
}

export function deriveChatGeneration(marker) {
  if (marker === null) return 'initial';
  if (marker && typeof marker.body === 'string' && marker.body.length > 0) {
    return sha256Hex(marker.body);
  }
  return null;
}

export function deriveLocalCacheKey(slotKey, { network = '', circleId = '', owner = '' } = {}) {
  if (!slotKey || !Buffer.isBuffer(slotKey) || slotKey.length !== 32) {
    throw new Error('unlocked circle slotKey required for encrypted chat sync cache');
  }
  const info = `octra:chat:local-cache:v1:${String(network || 'devnet').toLowerCase()}:${circleId}:${owner}`;
  return Buffer.from(crypto.hkdfSync('sha256', slotKey, Buffer.alloc(32), Buffer.from(info, 'utf8'), 32));
}

export function encryptLocalState(key, scopeId, obj) {
  const iv = crypto.randomBytes(12);
  const aad = Buffer.from(`octra:chat:local-cache:v1:${scopeId}`, 'utf8');
  const plain = Buffer.from(JSON.stringify(obj), 'utf8');
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  const ct = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
  return `OCS1:${Buffer.concat([iv, ct]).toString('base64')}\n`;
}

export function decryptLocalState(key, scopeId, rawText) {
  const s = String(rawText || '').trim();
  if (!s.startsWith('OCS1:')) throw new Error('corrupt encrypted chat sync cache');
  const raw = Buffer.from(s.slice(5), 'base64');
  if (raw.length < 12 + 16 + 2) throw new Error('truncated encrypted chat sync cache');
  const iv = raw.subarray(0, 12);
  const tag = raw.subarray(raw.length - 16);
  const ct = raw.subarray(12, raw.length - 16);
  const aad = Buffer.from(`octra:chat:local-cache:v1:${scopeId}`, 'utf8');
  const dec = crypto.createDecipheriv('aes-256-gcm', key, iv);
  dec.setAAD(aad);
  dec.setAuthTag(tag);
  const plain = Buffer.concat([dec.update(ct), dec.final()]);
  return JSON.parse(plain.toString('utf8'));
}

export function loadChatSyncPolicy(scope, stateDir = '') {
  const file = chatSyncPolicyPath(scope, stateDir);
  const net = typeof scope === 'object' ? String(scope?.network || '').trim().toLowerCase() : '';
  const cid = typeof scope === 'object' ? String(scope?.circleId || '').trim() : '';
  const fallback = {
    schema: CHAT_SYNC_POLICY_SCHEMA,
    network: net,
    circle_id: cid,
    mode: 'device',
    consented_at: null,
    max_budget_ou: DEFAULT_CHAT_SYNC_CAP_OU,
    spent_ou: 0,
    paused: false,
    pause_reason: '',
    cli_cleared_at: null,
    device_id: 'dev_' + crypto.randomBytes(6).toString('hex')
  };
  if (!fs.existsSync(file)) return fallback;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!parsed || typeof parsed !== 'object') return fallback;
    const mode = CHAT_SYNC_MODES.includes(parsed.mode) ? parsed.mode : 'device';
    return {
      schema: CHAT_SYNC_POLICY_SCHEMA,
      network: String(parsed.network || net),
      circle_id: String(parsed.circle_id || cid),
      mode,
      consented_at: parsed.consented_at || null,
      max_budget_ou: Math.max(0, Math.floor(Number(parsed.max_budget_ou ?? DEFAULT_CHAT_SYNC_CAP_OU) || 0)),
      spent_ou: Math.max(0, Math.floor(Number(parsed.spent_ou || 0) || 0)),
      paused: Boolean(parsed.paused),
      pause_reason: String(parsed.pause_reason || ''),
      cli_cleared_at: parsed.cli_cleared_at || null,
      device_id: typeof parsed.device_id === 'string' && parsed.device_id.startsWith('dev_')
        ? parsed.device_id
        : fallback.device_id
    };
  } catch {
    return fallback;
  }
}

export function saveChatSyncPolicy(scope, policy, stateDir = '') {
  const file = chatSyncPolicyPath(scope, stateDir);
  const net = typeof scope === 'object' ? String(scope?.network || '').trim().toLowerCase() : '';
  const cid = typeof scope === 'object' ? String(scope?.circleId || '').trim() : '';
  const clean = {
    schema: CHAT_SYNC_POLICY_SCHEMA,
    network: String(policy?.network || net),
    circle_id: String(policy?.circle_id || cid),
    mode: CHAT_SYNC_MODES.includes(policy?.mode) ? policy.mode : 'device',
    consented_at: policy?.consented_at || null,
    max_budget_ou: Math.max(0, Math.floor(Number(policy?.max_budget_ou ?? DEFAULT_CHAT_SYNC_CAP_OU) || 0)),
    spent_ou: Math.max(0, Math.floor(Number(policy?.spent_ou || 0) || 0)),
    paused: Boolean(policy?.paused),
    pause_reason: String(policy?.pause_reason || ''),
    cli_cleared_at: policy?.cli_cleared_at || null,
    device_id: String(policy?.device_id || ('dev_' + crypto.randomBytes(6).toString('hex')))
  };
  writeAtomic(file, JSON.stringify(clean, null, 2) + '\n');
  return clean;
}

export function markCliLocalClear(scope, stateDir = '') {
  const dir = stateDir || defaultStateDir();
  const now = new Date().toISOString();
  let matched = false;
  if (typeof scope === 'string' || (scope?.circleId && scope?.owner)) {
    const file = chatSyncPolicyPath(scope, dir);
    if (fs.existsSync(file)) {
      const pol = loadChatSyncPolicy(scope, dir);
      pol.cli_cleared_at = now;
      saveChatSyncPolicy(scope, pol, dir);
      matched = true;
    }
  }
  if (!matched && typeof scope === 'object' && scope?.circleId && fs.existsSync(dir)) {
    const net = String(scope.network || '').trim().toLowerCase();
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith('chat-sync-policy-') || !name.endsWith('.json')) continue;
      const full = path.join(dir, name);
      try {
        const parsed = JSON.parse(fs.readFileSync(full, 'utf8'));
        if (parsed?.circle_id === scope.circleId && (!net || !parsed.network || parsed.network === net)) {
          parsed.cli_cleared_at = now;
          writeAtomic(full, JSON.stringify(parsed, null, 2) + '\n');
          matched = true;
        }
      } catch {}
    }
  }
  return matched;
}

export function clearChatSyncLocalFiles(scope, stateDir = '') {
  for (const p of [chatSyncStorePath(scope, stateDir)]) {
    try { fs.unlinkSync(p); } catch {}
  }
}

export function containsSensitiveMaterial(text) {
  const s = String(text || '');
  if (!s) return false;
  for (const rx of SENSITIVE_PATTERNS) {
    if (rx.test(s)) return true;
  }
  return false;
}

export function evaluateSyncEligibility(msg, { mode = 'device', excludedIds = null } = {}) {
  if (mode !== 'sync') return { eligible: false, reason: 'sync mode not enabled' };
  if (!msg || typeof msg !== 'object') return { eligible: false, reason: 'empty message' };
  if (msg.remote) return { eligible: false, reason: 'imported message' };
  if (!String(msg.text || '').trim()) return { eligible: false, reason: 'empty text' };
  if (!['user', 'agent'].includes(msg.role)) return { eligible: false, reason: 'non-turn entry' };
  if (['error', 'system', 'local', 'command', 'tool'].includes(msg.source)) {
    return { eligible: false, reason: 'excluded source: ' + msg.source };
  }
  if (msg.visibility === 'local-only') return { eligible: false, reason: 'local-only visibility' };
  const fromId = String(msg.from || '').toLowerCase();
  const toId = String(msg.to || '').toLowerCase();
  if (['local', 'onchain', 'error', 'system'].includes(fromId) || ['local', 'onchain'].includes(toId)) {
    return { eligible: false, reason: 'local or non-shared participant' };
  }
  if (msg.file_derived) return { eligible: false, reason: 'derived from local folder access' };
  if (msg.reply_to && excludedIds?.has(msg.reply_to)) {
    return { eligible: false, reason: 'reply to excluded local turn' };
  }
  if (containsSensitiveMaterial(msg.text)) {
    return { eligible: false, reason: 'contains local path, credential, or signing material' };
  }
  return { eligible: true, reason: '' };
}

export function makeSyncMessage({
  id = '',
  role = 'user',
  from = 'owner',
  to = '',
  replyTo = null,
  gen = null,
  source = 'chat',
  visibility = 'shared',
  fileDerived = false,
  text = '',
  ts = '',
  deviceId = ''
} = {}) {
  const normFrom = from === 'owner' ? 'owner' : (canonicalAgent(from) || String(from || '').toLowerCase());
  const normTo = to === 'owner' ? 'owner' : (canonicalAgent(to) || String(to || '').toLowerCase());
  return {
    id: id || ('msg_' + crypto.randomBytes(8).toString('hex')),
    role: role === 'agent' ? 'agent' : 'user',
    from: normFrom,
    to: normTo,
    ...(replyTo ? { reply_to: String(replyTo) } : {}),
    ...(gen ? { gen: String(gen) } : {}),
    source: String(source || 'chat'),
    visibility: visibility === 'local-only' ? 'local-only' : 'shared',
    ...(fileDerived ? { file_derived: true } : {}),
    text: String(text || ''),
    ts: ts || new Date().toISOString(),
    ...(deviceId ? { device_id: String(deviceId) } : {})
  };
}

export function wireMessage(msg) {
  return {
    id: String(msg.id),
    role: msg.role === 'agent' ? 'agent' : 'user',
    from: String(msg.from || 'owner'),
    to: String(msg.to || ''),
    ...(msg.reply_to ? { reply_to: String(msg.reply_to) } : {}),
    source: String(msg.source || 'chat'),
    visibility: 'shared',
    text: String(msg.text || ''),
    ts: String(msg.ts || '')
  };
}

export function feedEntryFromSyncMessage(msg, { labelFor = null, remote = false } = {}) {
  const fmt = id => {
    if (typeof labelFor === 'function') return labelFor(id);
    if (id === 'claude') return 'claude code';
    if (id === 'agy') return 'antigravity';
    return id;
  };
  const kind = msg.role === 'user'
    ? ('you / ' + fmt(msg.to || 'claude'))
    : fmt(msg.from || 'claude');
  return {
    id: msg.id,
    kind,
    text: msg.text,
    ts: msg.ts || new Date().toISOString(),
    ...(msg.gen ? { gen: msg.gen } : {}),
    ...(msg.reply_to ? { reply_to: msg.reply_to } : {}),
    ...(msg.file_derived ? { fileDerived: true } : {}),
    synced: true,
    ...(remote ? { remote: true } : {})
  };
}

export function validateChatDoc(rawBody, expectedGen = null) {
  const str = String(rawBody || '');
  const bytes = Buffer.byteLength(str, 'utf8');
  if (bytes === 0 || bytes > MAX_DOC_BYTES) {
    throw new Error(`chat sync document exceeds size bounds (${bytes} bytes)`);
  }
  let doc;
  try { doc = JSON.parse(str); } catch { throw new Error('invalid chat sync JSON document'); }
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    throw new Error('chat sync document must be a JSON object');
  }
  if (doc.v !== 1) throw new Error(`unsupported chat sync document version: ${doc.v}`);
  if (typeof doc.gen !== 'string' || !/^(?:initial|[a-f0-9]{64})$/.test(doc.gen)) {
    throw new Error('chat sync document missing valid generation');
  }
  if (expectedGen && doc.gen !== expectedGen) {
    throw new Error(`chat sync generation mismatch (${doc.gen} !== ${expectedGen})`);
  }
  if (doc.prev != null && !isValidChatPageSlot(doc.prev)) {
    throw new Error(`invalid previous chat page pointer: ${doc.prev}`);
  }
  if (doc.prev_circle != null && !CIRCLE_RE.test(String(doc.prev_circle))) {
    throw new Error(`invalid previous circle reference: ${doc.prev_circle}`);
  }
  if (!Array.isArray(doc.messages) || doc.messages.length > MAX_HEAD_MESSAGES) {
    throw new Error('chat sync document messages array invalid or exceeds limit');
  }
  const seen = new Set();
  const messages = [];
  for (const m of doc.messages) {
    if (!m || typeof m !== 'object') throw new Error('invalid message entry in chat sync document');
    const id = String(m.id || '').trim();
    if (!id || id.length > 64 || seen.has(id)) throw new Error(`invalid or duplicate message id: ${id}`);
    if (!['user', 'agent'].includes(m.role)) throw new Error(`invalid message role for ${id}`);
    if (typeof m.text !== 'string') throw new Error(`invalid message text for ${id}`);
    seen.add(id);
    messages.push({
      id,
      role: m.role,
      from: String(m.from || (m.role === 'user' ? 'owner' : 'agent')).slice(0, 48),
      to: String(m.to || (m.role === 'agent' ? 'owner' : '')).slice(0, 48),
      ...(m.reply_to ? { reply_to: String(m.reply_to).slice(0, 64) } : {}),
      gen: doc.gen,
      source: String(m.source || 'chat').slice(0, 24),
      visibility: 'shared',
      text: m.text,
      ts: String(m.ts || '')
    });
  }
  return {
    v: 1,
    gen: doc.gen,
    prev: doc.prev || null,
    prev_circle: doc.prev_circle || null,
    messages
  };
}

export function mergeMessageLists(committed, incoming) {
  const byId = new Map();
  const out = [];
  for (const m of committed) {
    byId.set(m.id, m);
    out.push(m);
  }
  for (const m of incoming) {
    const existing = byId.get(m.id);
    if (existing) {
      if (existing.text !== m.text || existing.role !== m.role || existing.from !== m.from) {
        throw new Error(`conflicting body for message id ${m.id}`);
      }
      continue;
    }
    byId.set(m.id, m);
    out.push(m);
  }
  return out;
}

function emptyStoreState() {
  return {
    schema: CHAT_SYNC_SCHEMA,
    gen: null,
    head_rev: 0,
    prev_page: null,
    prev_circle: null,
    loaded_pages: [],
    committed: [],
    queue: [],
    inflight: null,
    local_clear: null,
    pending_reset: false,
    excluded_ids: []
  };
}

export function createChatSyncEngine({
  client,
  network = '',
  stateDir = '',
  quietMs = DEFAULT_QUIET_MS,
  maxWaitMs = DEFAULT_MAX_WAIT_MS,
  activePollMs = DEFAULT_ACTIVE_POLL_MS,
  contextMessages = 0,
  idlePollMs = DEFAULT_IDLE_POLL_MS,
  maxPollMs = DEFAULT_MAX_POLL_MS,
  onUpdate = null,
  onNotify = null,
  labelFor = null
} = {}) {
  const net = network || client?.network || 'devnet';
  const circleId = client?.circleId || '';
  const owner = client?.signer?.address || '';
  const scope = { network: net, circleId, owner };
  const scopeId = chatSyncScopeId(scope);
  const storeFile = chatSyncStorePath(scopeId, stateDir);
  const lockFile = chatSyncLockPath(scopeId, stateDir);
  const instanceId = 'inst_' + crypto.randomBytes(6).toString('hex');

  let cacheKey = client?.slotKey ? deriveLocalCacheKey(client.slotKey, scope) : null;
  let policy = loadChatSyncPolicy(scope, stateDir);
  let store = emptyStoreState();
  let stopped = false;
  let ownsLock = false;
  let writerLockReason = '';
  let pullInFlight = null;
  let flushInFlight = null;
  let flushTimer = null;
  let maxWaitTimer = null;
  let pollTimer = null;
  let currentPollMs = activePollMs;
  let lastActivityAt = Date.now();
  let lastError = '';
  let persistenceError = '';
  let txCount = 0;
  let change = 0;
  const inactive = token => token !== change || stopped || policy.mode !== 'sync';
  const blocked = token => inactive(token) || policy.paused || store.pending_reset || Boolean(writerLockReason);

  function readLockInfo() {
    try {
      return JSON.parse(fs.readFileSync(lockFile, 'utf8'));
    } catch {
      return null;
    }
  }

  function releaseWriterLock() {
    if (!ownsLock) return;
    ownsLock = false;
    try {
      const info = readLockInfo();
      if (info?.instance_id === instanceId) fs.unlinkSync(lockFile);
    } catch {}
  }

  const onProcExit = () => releaseWriterLock();
  process.once('exit', onProcExit);

  function ensureWriterLock({ reloadIfAcquired = false } = {}) {
    if (stopped || policy.mode === 'memory-only') return true;
    if (ownsLock) {
      const cur = readLockInfo();
      if (cur?.instance_id === instanceId) return true;
      ownsLock = false;
    }
    const dir = path.dirname(lockFile);
    try { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); } catch {}
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(lockFile, 'wx', 0o600);
        try {
          fs.writeFileSync(fd, JSON.stringify({
            pid: process.pid,
            instance_id: instanceId,
            started_at: new Date().toISOString()
          }) + '\n');
        } finally {
          fs.closeSync(fd);
        }
        try { fs.chmodSync(lockFile, 0o600); } catch {}
        ownsLock = true;
        writerLockReason = '';
        if (reloadIfAcquired) loadStoreFromDisk();
        return true;
      } catch (err) {
        if (err?.code !== 'EEXIST') {
          writerLockReason = 'unable to open the local chat queue';
          return false;
        }
        const existing = readLockInfo();
        if (!existing) {
          try {
            if (Date.now() - fs.statSync(lockFile).mtimeMs < 30000) {
              writerLockReason = 'another terminal is opening chat sync';
              return false;
            }
          } catch { continue; }
        }
        if (existing?.instance_id === instanceId) {
          ownsLock = true;
          writerLockReason = '';
          return true;
        }
        if (existing && pidAlive(existing.pid)) {
          writerLockReason = `another octra process (pid ${existing.pid}) owns chat sync in this directory`;
          return false;
        }
        try { fs.unlinkSync(lockFile); } catch {}
      }
    }
    writerLockReason = 'another octra process owns chat sync in this directory';
    return false;
  }

  function loadStoreFromDisk() {
    if (!cacheKey || policy.mode === 'memory-only') return;
    if (!fs.existsSync(storeFile)) return;
    try {
      const raw = fs.readFileSync(storeFile, 'utf8');
      const parsed = decryptLocalState(cacheKey, scopeId, raw);
      if (parsed?.schema === CHAT_SYNC_SCHEMA) {
        store = {
          ...emptyStoreState(),
          ...parsed,
          committed: Array.isArray(parsed.committed) ? parsed.committed : [],
          queue: Array.isArray(parsed.queue) ? parsed.queue : [],
          loaded_pages: Array.isArray(parsed.loaded_pages) ? parsed.loaded_pages : [],
          excluded_ids: Array.isArray(parsed.excluded_ids) ? parsed.excluded_ids.slice(-200) : []
        };
      }
    } catch (err) {
      persistenceError = 'encrypted chat cache unreadable: ' + (err?.message || err);
    }
  }

  function persistStore() {
    if (policy.mode === 'memory-only') return true;
    if (!cacheKey) return false;
    if (writerLockReason || !ensureWriterLock()) return false;
    try {
      writeAtomic(storeFile, encryptLocalState(cacheKey, scopeId, store));
      persistenceError = '';
      return true;
    } catch (err) {
      persistenceError = 'failed to save encrypted chat queue: ' + (err?.message || err);
      policy.paused = true;
      policy.pause_reason = persistenceError;
      try { saveChatSyncPolicy(scope, policy, stateDir); } catch {}
      onNotify?.(persistenceError, true);
      emitUpdate();
      return false;
    }
  }

  function persistPolicy() {
    try {
      policy = saveChatSyncPolicy(scope, policy, stateDir);
      return true;
    } catch (err) {
      persistenceError = 'failed to save chat sync policy: ' + (err?.message || err);
      onNotify?.(persistenceError, true);
      return false;
    }
  }

  loadStoreFromDisk();
  if (policy.mode === 'sync') {
    if (ensureWriterLock()) applyStoredClear();
  } else {
    applyStoredClear();
  }

  function applyStoredClear() {
    if (!policy.cli_cleared_at) return false;
    const stamp = policy.cli_cleared_at;
    const newer = Date.parse(stamp) > (Date.parse(store.local_clear?.cleared_at || '') || 0);
    if (newer) clearLocal({ stamp, silent: true });
    policy.cli_cleared_at = null;
    persistPolicy();
    return newer;
  }

  function refreshControls() {
    if (stopped || policy.mode !== 'sync') return;
    const disk = loadChatSyncPolicy(scope, stateDir);
    if (disk.device_id !== policy.device_id) {
      change++;
      policy.paused = true;
      policy.pause_reason = 'chat settings changed or unavailable. reopen this workspace';
      clearFlushTimers();
      emitUpdate();
      return;
    }
    const modeChanged = disk.mode !== policy.mode;
    const updated = modeChanged || disk.paused !== policy.paused ||
      disk.max_budget_ou !== policy.max_budget_ou || disk.spent_ou > policy.spent_ou;
    if (!updated && !disk.cli_cleared_at) return;
    change++;
    disk.spent_ou = Math.max(policy.spent_ou, disk.spent_ou);
    policy = disk;
    clearFlushTimers();
    if (modeChanged) {
      stopPolling();
      releaseWriterLock();
      writerLockReason = '';
      if (policy.mode === 'memory-only') store = emptyStoreState();
    }
    const cleared = ownsLock ? applyStoredClear() : false;
    if (!modeChanged && !policy.paused && !writerLockReason) scheduleFlush();
    emitUpdate({ externalMode: modeChanged ? policy.mode : null, externalClear: cleared });
  }

  function emitUpdate(extra = null) {
    onUpdate?.({ status: getStatus(), ...extra });
  }

  function getHeaderBadge() {
    if (policy.mode !== 'sync') return 'this device';
    if (policy.paused || store.pending_reset || persistenceError || writerLockReason) return 'paused';
    if (flushInFlight || pullInFlight) return 'syncing';
    if (store.queue.length > 0) return `queued · ${store.queue.length}`;
    if (store.inflight) return 'syncing';
    if (!store.gen || lastError) return 'paused';
    return 'synced';
  }

  function getStatus() {
    return {
      mode: policy.mode,
      badge: getHeaderBadge(),
      paused: Boolean(policy.paused || writerLockReason),
      writer_locked: Boolean(writerLockReason),
      pause_reason: writerLockReason || policy.pause_reason || persistenceError || lastError || '',
      gen: store.gen,
      head_rev: store.head_rev,
      queued: store.queue.length,
      committed: store.committed.length,
      inflight: store.inflight ? { ...store.inflight } : null,
      has_older_pages: Boolean(oldestPrevPointer()),
      loaded_pages: store.loaded_pages.length,
      max_budget_ou: policy.max_budget_ou,
      spent_ou: policy.spent_ou,
      remaining_budget_ou: Math.max(0, policy.max_budget_ou - policy.spent_ou),
      consented_at: policy.consented_at,
      pending_reset: Boolean(store.pending_reset),
      device_id: policy.device_id,
      tx_count: txCount,
      syncing: Boolean(flushInFlight || pullInFlight),
      persistence_error: persistenceError
    };
  }

  function oldestPrevPointer() {
    const oldest = store.loaded_pages[0];
    const prev = oldest ? oldest.prev : store.prev_page;
    const lc = store.local_clear;
    if (!prev || (lc?.gen === store.gen && lc?.stop_page === prev)) return null;
    return { prev, prev_circle: oldest?.prev_circle || store.prev_circle };
  }

  function getVisibleCommittedMessages() {
    const lc = store.local_clear;
    const clearedSet = lc && lc.gen === store.gen ? new Set(lc.cleared_ids || []) : null;
    const all = [];
    for (const pg of store.loaded_pages) {
      for (const m of pg.messages) {
        if (!clearedSet?.has(m.id)) all.push(m);
      }
    }
    for (const m of store.committed) {
      if (!clearedSet?.has(m.id)) all.push(m);
    }
    return all;
  }

  function getVisibleFeedEntries() {
    const visible = getVisibleCommittedMessages();
    const seen = new Set(visible.map(m => m.id));
    const entries = visible.map(m => feedEntryFromSyncMessage(m, { labelFor, remote: true }));
    for (const q of store.queue) {
      if (seen.has(q.id)) continue;
      seen.add(q.id);
      entries.push(feedEntryFromSyncMessage(q, { labelFor, remote: false }));
    }
    return entries;
  }

  function pause(reason) {
    change++;
    policy.paused = true;
    policy.pause_reason = String(reason || 'paused');
    persistPolicy();
    clearFlushTimers();
    emitUpdate();
  }

  function clearFlushTimers() {
    if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
    if (maxWaitTimer) { clearTimeout(maxWaitTimer); maxWaitTimer = null; }
  }

  function scheduleFlush() {
    if (stopped || policy.mode !== 'sync' || policy.paused) return;
    if (store.pending_reset) return;
    if (!store.queue.length && !store.inflight) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
      if (maxWaitTimer) { clearTimeout(maxWaitTimer); maxWaitTimer = null; }
      flush().catch(() => {});
    }, Math.max(0, quietMs));
    if (flushTimer.unref) flushTimer.unref();
    if (!maxWaitTimer) {
      maxWaitTimer = setTimeout(() => {
        maxWaitTimer = null;
        if (flushTimer) { clearTimeout(flushTimer); flushTimer = null; }
        flush().catch(() => {});
      }, Math.max(quietMs, maxWaitMs));
      if (maxWaitTimer.unref) maxWaitTimer.unref();
    }
  }

  function noteActivity() {
    lastActivityAt = Date.now();
    currentPollMs = activePollMs;
  }

  function captureMessage(spec) {
    refreshControls();
    noteActivity();
    const msg = makeSyncMessage({
      ...spec,
      gen: store.pending_reset ? null : store.gen,
      deviceId: policy.device_id
    });
    const excludedSet = new Set(store.excluded_ids);
    const check = evaluateSyncEligibility(msg, { mode: policy.mode, excludedIds: excludedSet });
    if (!check.eligible) {
      if (msg.role === 'user' && (msg.file_derived || containsSensitiveMaterial(msg.text) || msg.visibility === 'local-only')) {
        store.excluded_ids.push(msg.id);
        if (store.excluded_ids.length > 200) store.excluded_ids.shift();
        if (policy.mode === 'sync') persistStore();
      }
      return { queued: false, id: msg.id, reason: check.reason, msg };
    }
    if (store.pending_reset) {
      return { queued: false, id: msg.id, reason: 'cross-device reset pending confirmation', msg };
    }
    if (!ensureWriterLock({ reloadIfAcquired: true })) {
      onNotify?.('this turn stays here · ' + writerLockReason, true);
      emitUpdate();
      return { queued: false, id: msg.id, reason: writerLockReason, msg };
    }
    store.queue.push(msg);
    const saved = persistStore();
    if (!saved) {
      return { queued: false, id: msg.id, reason: persistenceError || 'local persistence failed', msg };
    }
    emitUpdate();
    if (!policy.paused) scheduleFlush();
    return { queued: true, id: msg.id, reason: '', msg };
  }

  async function resolveVerifiedGeneration() {
    const marker = await client.getContext(CHAT_SESSION_SLOT);
    return deriveChatGeneration(marker);
  }

  function handleGenerationTransition(nextGen) {
    if (!nextGen) return false;
    if (!store.gen) {
      store.gen = nextGen;
      const unknown = nextGen === 'initial' ? [] : store.queue.filter(q => !q.gen);
      if (unknown.length) {
        store.excluded_ids.push(...unknown.map(q => q.id));
        store.excluded_ids = store.excluded_ids.slice(-200);
        store.queue = store.queue.filter(q => q.gen);
        onNotify?.('kept ' + unknown.length + ' turns on this device · no verified session when sent', true);
      }
      for (const q of store.queue) q.gen ||= nextGen;
      persistStore();
      return false;
    }
    if (store.gen === nextGen) return false;
    change++;
    const dropped = store.queue.length;
    store.gen = nextGen;
    store.head_rev = 0;
    store.prev_page = null;
    store.prev_circle = null;
    store.loaded_pages = [];
    store.committed = [];
    store.queue = [];
    store.inflight = null;
    store.local_clear = null;
    store.pending_reset = false;
    persistStore();
    emitUpdate({ resetApplied: true, droppedQueued: dropped, gen: nextGen });
    return true;
  }

  async function readRemoteHead(gen) {
    const slot = chatHeadSlot(gen);
    const record = await client.getContext(slot);
    if (!record) return { exists: false, rev: 0, doc: { v: 1, gen, prev: null, prev_circle: null, messages: [] } };
    if (record.locked) throw new Error('chat sync head is locked (missing key epoch)');
    const doc = validateChatDoc(record.body, gen);
    return { exists: true, rev: Number(record.rev || 0), doc, record };
  }

  async function reconcileInflight(gen) {
    const inf = store.inflight;
    if (!inf) return { settled: true, alreadyCommitted: false };
    if (inf.gen && inf.gen !== gen) {
      store.inflight = null;
      persistStore();
      return { settled: true, staleGen: true };
    }

    const remote = await readRemoteHead(gen);
    const committedIds = new Set(remote.doc.messages.map(m => m.id));
    if (inf.msg_ids.length > 0 && inf.msg_ids.every(id => committedIds.has(id))) {
      applyRemoteHead(remote);
      const idSet = new Set(inf.msg_ids);
      store.queue = store.queue.filter(q => !idSet.has(q.id));
      if (!inf.charged && inf.reserved_ou > 0) {
        policy.spent_ou += Number(inf.charged_ou || inf.reserved_ou || 0);
        persistPolicy();
      }
      store.inflight = null;
      persistStore();
      return { settled: true, alreadyCommitted: true, remote };
    }

    if (inf.tx_hash && typeof client?.rpc?.call === 'function') {
      const rcptResp = await client.rpc.call('contract_receipt', [inf.tx_hash], 2).catch(() => null);
      const rcpt = rcptResp?.result;
      if (rcpt && typeof rcpt.success === 'boolean') {
        if (rcpt.success) {
          const fresh = await readRemoteHead(gen);
          applyRemoteHead(fresh);
          const freshIds = new Set([...inf.msg_ids, ...fresh.doc.messages.map(m => m.id)]);
          store.queue = store.queue.filter(q => !freshIds.has(q.id));
          policy.spent_ou += Number(inf.charged_ou || inf.reserved_ou || 0);
          persistPolicy();
          store.inflight = null;
          persistStore();
          return { settled: true, alreadyCommitted: true, remote: fresh };
        }
        store.inflight = null;
        persistStore();
        return { settled: true, failed: true, remote };
      }
      const txResp = await client.rpc.call('octra_transaction', [inf.tx_hash], 2).catch(() => null);
      const st = txResp?.result?.status;
      if (st === 'pending') {
        return { settled: false, pending: true, tx_hash: inf.tx_hash, remote };
      }
      if (st === 'rejected' || st === 'failed' || st === 'dropped') {
        store.inflight = null;
        persistStore();
        return { settled: true, failed: true, remote };
      }
      return { settled: false, pending: true, tx_hash: inf.tx_hash, remote };
    }

    if (!inf.head_submitting && !inf.tx_hash) {
      if (inf.page_tx_hash && typeof client?.rpc?.call === 'function') {
        const pgRcpt = await client.rpc.call('contract_receipt', [inf.page_tx_hash], 2).catch(() => null);
        if (pgRcpt?.result && typeof pgRcpt.result.success === 'boolean') {
          if (pgRcpt.result.success && inf.charged_ou > 0) {
            policy.spent_ou += Number(inf.charged_ou || 0);
            persistPolicy();
          }
          store.inflight = null;
          persistStore();
          return { settled: true, pageOnly: true, remote };
        }
        const pgTx = await client.rpc.call('octra_transaction', [inf.page_tx_hash], 2).catch(() => null);
        if (pgTx?.result?.status === 'pending') {
          return { settled: false, pending: true, tx_hash: inf.page_tx_hash, remote };
        }
      }
      store.inflight = null;
      persistStore();
      return { settled: true, neverSubmitted: true, remote };
    }

    pause('previous sync submit outcome unknown; verify receipts before retrying');
    return { settled: false, unknown: true, remote };
  }

  function applyRemoteHead(remote) {
    if (stopped || policy.mode !== 'sync' || store.pending_reset || remote.doc.gen !== store.gen ||
      remote.rev < store.head_rev) return [];
    const knownById = new Map();
    for (const pg of store.loaded_pages) {
      for (const m of pg.messages) knownById.set(m.id, m);
    }
    for (const m of store.committed) knownById.set(m.id, m);
    for (const m of remote.doc.messages) {
      const prev = knownById.get(m.id);
      if (prev && (prev.text !== m.text || prev.role !== m.role || prev.from !== m.from)) {
        throw new Error(`conflicting body for message id ${m.id}`);
      }
    }
    const prevIds = new Set([...knownById.keys(), ...store.queue.map(m => m.id)]);
    const merged = mergeMessageLists(remote.doc.messages, []);
    const incomingNew = merged.filter(m => !prevIds.has(m.id));
    store.committed = merged;
    store.head_rev = remote.rev;
    const nextPage = remote.doc.prev || null;
    if (nextPage !== store.prev_page) {
      store.prev_page = nextPage;
      store.prev_circle = remote.doc.prev_circle || null;
      store.loaded_pages = [];
    }
    const committedSet = new Set(merged.map(m => m.id));
    store.queue = store.queue.filter(q => !committedSet.has(q.id));
    const lc = store.local_clear;
    const clearedSet = lc && lc.gen === store.gen ? new Set(lc.cleared_ids || []) : null;
    const newlyVisible = incomingNew.filter(m => !clearedSet?.has(m.id));
    persistStore();
    if (newlyVisible.length) {
      emitUpdate({ arrived: newlyVisible.map(m => feedEntryFromSyncMessage(m, { labelFor, remote: true })) });
    }
    return newlyVisible;
  }

  async function quoteBatchCostOu(writesCount, payloadBytes) {
    let unitFee = 10000;
    if (typeof client?.rpc?.resolveFee === 'function') {
      const quoted = await client.rpc.resolveFee('circle_call', 10000, {
        method: 'put_context',
        payloadBytes: Math.max(256, payloadBytes)
      });
      const n = Number(quoted);
      if (!Number.isFinite(n) || n <= 0) throw new Error('fee quote unavailable');
      unitFee = n;
    }
    return unitFee * Math.max(1, writesCount);
  }

  async function checkWritableAndBudget(estimatedOu) {
    if (policy.spent_ou + estimatedOu > policy.max_budget_ou) {
      return { ok: false, reason: `chat sync cap reached (${policy.spent_ou}/${policy.max_budget_ou} OU)` };
    }
    if (typeof client?.rpc?.viewJson === 'function') {
      const meta = await client.rpc.viewJson(circleId, 'get_meta', [], client.signer);
      if (meta?.archived || meta?.read_only) {
        return { ok: false, reason: 'circle is read-only or archived' };
      }
    }
    if (typeof client?.signer?.balance === 'function') {
      const bal = await client.signer.balance();
      const raw = Number(bal?.balance_raw ?? Math.round(Number(bal?.balance || 0) * 1000000));
      if (!Number.isFinite(raw) || raw < estimatedOu + MIN_WALLET_RESERVE_OU) {
        return { ok: false, reason: 'low OCT balance for chat sync' };
      }
    }
    return { ok: true };
  }

  function preflightBody(slot, body) {
    if (typeof client?.preflightContextWrite === 'function') {
      return client.preflightContextWrite({
        slot,
        title: 'encrypted chat sync',
        summary: 'chat',
        tags: ['local-only', 'chat-sync'],
        body
      });
    }
    const bytes = Buffer.byteLength(body, 'utf8');
    const inline = bytes <= 12000;
    const blobWrites = inline ? 0 : Math.ceil(bytes / 32768);
    return { inline, body_bytes: bytes, envelope_chars: bytes * 2, blob_writes: blobWrites, total_writes: blobWrites + 1 };
  }

  async function flushNow() {
    if (stopped || policy.mode !== 'sync' || policy.paused) return getStatus();
    if (store.pending_reset) return getStatus();
    if (!store.queue.length && !store.inflight) return getStatus();

    const token = change;
    const gen = await resolveVerifiedGeneration();
    if (blocked(token)) return getStatus();
    if (!gen) {
      lastError = 'chat session boundary unavailable';
      emitUpdate();
      return getStatus();
    }
    if (handleGenerationTransition(gen)) {
      return getStatus();
    }

    const rec = await reconcileInflight(gen);
    if (blocked(token)) return getStatus();
    if (!rec.settled) {
      emitUpdate();
      return getStatus();
    }

    const eligibleQueue = store.queue.filter(q => !q.gen || q.gen === gen);
    if (eligibleQueue.length !== store.queue.length) {
      store.queue = eligibleQueue;
      persistStore();
    }
    if (!store.queue.length) {
      emitUpdate();
      return getStatus();
    }

    let attempt = 0;
    while (attempt <= MAX_CONFLICT_RETRIES) {
      if (blocked(token)) return getStatus();
      const latestGen = await resolveVerifiedGeneration();
      if (latestGen !== gen) {
        handleGenerationTransition(latestGen);
        return getStatus();
      }
      const remote = await readRemoteHead(gen);
      if (blocked(token)) return getStatus();
      const batch = store.queue.slice(0, MAX_INLINE_BATCH_MESSAGES);
      while (batch.length && Buffer.byteLength(JSON.stringify(batch), 'utf8') > MAX_DOC_BYTES - 1024) {
        batch.pop();
      }
      if (!batch.length && store.queue.length) {
        pause('one chat turn exceeds the sync page size');
        return getStatus();
      }
      const wireBatch = batch.map(wireMessage);
      const combined = mergeMessageLists(remote.doc.messages, wireBatch);
      const newOnly = combined.slice(remote.doc.messages.length);
      if (!newOnly.length) {
        applyRemoteHead(remote);
        emitUpdate();
        return getStatus();
      }

      const headSlot = chatHeadSlot(gen);
      const candidateInlineDoc = {
        v: 1,
        gen,
        ...(remote.doc.prev ? { prev: remote.doc.prev } : {}),
        ...(remote.doc.prev_circle ? { prev_circle: remote.doc.prev_circle } : {}),
        messages: combined.map(wireMessage)
      };
      const candidateInlineBody = JSON.stringify(candidateInlineDoc);
      const inlineCheck = preflightBody(headSlot, candidateInlineBody);
      const shouldRotate = remote.doc.messages.length > 0 && (!inlineCheck.inline || combined.length > MAX_INLINE_BATCH_MESSAGES);

      let pageSlotToLink = remote.doc.prev || null;
      let pageCircleToLink = remote.doc.prev_circle || null;
      let pageBody = '';
      let needWritePage = false;
      let finalHeadDoc = candidateInlineDoc;

      if (shouldRotate) {
        const sealDoc = {
          v: 1,
          gen,
          ...(remote.doc.prev ? { prev: remote.doc.prev } : {}),
          ...(remote.doc.prev_circle ? { prev_circle: remote.doc.prev_circle } : {}),
          messages: remote.doc.messages.map(wireMessage)
        };
        pageBody = JSON.stringify(sealDoc);
        pageSlotToLink = chatPageSlot(pageBody);
        pageCircleToLink = null;
        const existingPage = await client.getContext(pageSlotToLink);
        if (!existingPage || sha256Hex(existingPage.body) !== sha256Hex(pageBody)) {
          needWritePage = true;
        }
        finalHeadDoc = {
          v: 1,
          gen,
          prev: pageSlotToLink,
          messages: newOnly.map(wireMessage)
        };
      }

      const finalHeadBody = JSON.stringify(finalHeadDoc);
      const headPre = preflightBody(headSlot, finalHeadBody);
      const pagePre = needWritePage ? preflightBody(pageSlotToLink, pageBody) : { total_writes: 0, body_bytes: 0 };
      const totalWrites = pagePre.total_writes + headPre.total_writes;
      const estimatedOu = await quoteBatchCostOu(totalWrites, Math.max(headPre.body_bytes, pagePre.body_bytes));

      const gate = await checkWritableAndBudget(estimatedOu);
      if (!gate.ok) {
        pause(gate.reason);
        return getStatus();
      }

      if (blocked(token)) return getStatus();
      const confirmedGen = await resolveVerifiedGeneration();
      refreshControls();
      if (blocked(token)) return getStatus();
      if (!confirmedGen) throw new Error('chat session boundary unavailable');
      if (confirmedGen !== gen) {
        handleGenerationTransition(confirmedGen);
        return getStatus();
      }
      const batchIds = newOnly.map(m => m.id);
      store.inflight = {
        batch_id: 'bat_' + crypto.randomBytes(6).toString('hex'),
        gen,
        expected_rev: remote.rev,
        msg_ids: batchIds,
        page_slot: needWritePage ? pageSlotToLink : null,
        reserved_ou: estimatedOu,
        charged_ou: 0,
        tx_hash: null,
        submitted_at: null
      };
      if (!persistStore()) return getStatus();
      emitUpdate();

      const pending = store.inflight;
      const beforeSubmit = ({ ou }) => {
        refreshControls();
        if (blocked(token) || store.inflight !== pending) throw new Error('sync cancelled before submit');
        const cost = Number(ou);
        if (!Number.isSafeInteger(cost) || cost <= 0 || policy.spent_ou + pending.charged_ou + cost > policy.max_budget_ou) {
          throw new Error('chat sync cap reached at submit');
        }
      };
      try {
        if (needWritePage) {
          const pageRes = await client.putContext({
            slot: pageSlotToLink,
            title: 'encrypted chat sync page',
            summary: 'sealed page',
            tags: ['local-only', 'chat-sync'],
            archive: true,
            expectedRev: 0,
            body: pageBody,
            returnPending: true,
            submitOpts: { priority: 'low', strictJournal: true, beforeSubmit },
            onBlobSubmitted: ({ tx_hash, ou }) => {
              txCount++;
              if (store.inflight) {
                store.inflight.blob_tx_hashes = [...(store.inflight.blob_tx_hashes || []), tx_hash];
                store.inflight.charged_ou = (store.inflight.charged_ou || 0) + Number(ou || 10000);
                if (!persistStore()) throw new Error(persistenceError || 'journal write failed');
              }
            },
            onSubmitted: ({ tx_hash, ou }) => {
              txCount++;
              if (store.inflight) {
                store.inflight.page_tx_hash = tx_hash;
                store.inflight.charged_ou = (store.inflight.charged_ou || 0) + Number(ou || 10000);
                if (!persistStore()) throw new Error(persistenceError || 'journal write failed');
              }
            }
          });
          if (!pageRes?.ok) {
            if (pageRes?.state === 'unknown') {
              emitUpdate();
              return getStatus();
            }
            throw new Error(pageRes?.error?.message || pageRes?.receipt_error || 'failed to write sealed page');
          }
          const verifyPage = await client.getContext(pageSlotToLink);
          if (!verifyPage || sha256Hex(verifyPage.body) !== sha256Hex(pageBody)) {
            throw new Error('sealed page verification failed after write');
          }
        }

        if (blocked(token)) {
          if (store.inflight === pending && !pending.page_tx_hash) store.inflight = null;
          persistStore();
          return getStatus();
        }
        const headSubmitting = true;
        if (store.inflight) {
          store.inflight.head_submitting = headSubmitting;
          if (!persistStore()) return getStatus();
        }
        const headRes = await client.putContext({
          slot: headSlot,
          title: 'encrypted chat sync head',
          summary: 'chat',
          tags: ['local-only', 'chat-sync'],
          archive: true,
          expectedRev: remote.rev,
          body: finalHeadBody,
          returnPending: true,
          submitOpts: { priority: 'low', strictJournal: true, beforeSubmit },
          onBlobSubmitted: ({ tx_hash, ou }) => {
            txCount++;
            if (store.inflight) {
              store.inflight.blob_tx_hashes = [...(store.inflight.blob_tx_hashes || []), tx_hash];
              store.inflight.charged_ou = (store.inflight.charged_ou || 0) + Number(ou || 10000);
              if (!persistStore()) throw new Error(persistenceError || 'journal write failed');
            }
          },
          onSubmitted: ({ tx_hash, ou }) => {
            txCount++;
            if (store.inflight) {
              store.inflight.tx_hash = tx_hash;
              store.inflight.submitted_at = new Date().toISOString();
              store.inflight.charged_ou = (store.inflight.charged_ou || 0) + Number(ou || 10000);
              if (!persistStore()) throw new Error(persistenceError || 'journal write failed');
            }
          }
        });

        if (headRes?.state === 'unknown' || headRes?.stage === 'journal') {
          if (headRes?.journal_error) pause('journal write failed after submit: ' + headRes.journal_error);
          emitUpdate();
          return getStatus();
        }
        if (!headRes?.ok) {
          throw new Error(headRes?.receipt_error || headRes?.error?.message || 'chat sync write failed');
        }

        const verified = await readRemoteHead(gen);
        const verifiedIds = new Set(verified.doc.messages.map(m => m.id));
        if (!batchIds.every(id => verifiedIds.has(id))) {
          throw new Error('chat sync readback missing committed message IDs');
        }
        refreshControls();
        const spent = Number(pending.charged_ou || headRes?.ou || estimatedOu);
        policy.spent_ou += spent;
        persistPolicy();
        store.inflight = null;
        if (!inactive(token)) {
          applyRemoteHead(verified);
          await fillRecent(token);
        }
        lastError = '';
        emitUpdate();
        return getStatus();
      } catch (err) {
        const msg = String(err?.message || err);
        if (msg === 'sync cancelled before submit') {
          if (store.inflight === pending && !pending.page_tx_hash) store.inflight = null;
          if (!stopped) persistStore();
          return getStatus();
        }
        if (msg === 'chat sync cap reached at submit') {
          pending.head_submitting = false;
          if (!pending.page_tx_hash) store.inflight = null;
          persistStore();
          pause(msg);
          return getStatus();
        }
        if (/WASM 145|conflict/i.test(msg) && attempt < MAX_CONFLICT_RETRIES) {
          policy.spent_ou += Number(store.inflight?.charged_ou || 0);
          persistPolicy();
          store.inflight = null;
          persistStore();
          attempt++;
          continue;
        }
        if (/conflicting body for message id/i.test(msg)) {
          store.inflight = null;
          persistStore();
          pause(msg);
          return getStatus();
        }
        if (/journal/i.test(msg)) {
          pause(msg);
          return getStatus();
        }
        lastError = msg;
        if (!store.inflight?.tx_hash) {
          store.inflight = null;
          persistStore();
        }
        pause('sync paused: ' + msg);
        return getStatus();
      }
    }

    pause('sync conflict retries exhausted; run /chat sync to retry');
    return getStatus();
  }

  function flush() {
    refreshControls();
    if (stopped || policy.mode !== 'sync' || policy.paused) return Promise.resolve(getStatus());
    if (!ensureWriterLock({ reloadIfAcquired: true })) {
      emitUpdate();
      return Promise.resolve(getStatus());
    }
    if (flushInFlight) return flushInFlight;
    const earlier = pullInFlight;
    flushInFlight = (earlier ? earlier.then(flushNow) : flushNow())
      .catch((err) => {
        lastError = String(err?.message || err);
        emitUpdate();
        return getStatus();
      })
      .finally(() => {
        flushInFlight = null;
        emitUpdate();
        if (!stopped && policy.mode === 'sync' && !policy.paused && store.queue.length > 0 && !store.inflight) {
          scheduleFlush();
        }
      });
    return flushInFlight;
  }

  async function fillRecent(token) {
    const target = Math.min(20, Math.max(0, Number(contextMessages) || 0));
    while (target && !inactive(token) && !store.pending_reset &&
      store.loaded_pages.length < MAX_PAGE_DEPTH && oldestPrevPointer() &&
      getVisibleCommittedMessages().length < target) {
      const result = await loadOlderPage();
      if (!result.ok) break;
    }
  }

  async function pullNow() {
    if (stopped || policy.mode !== 'sync') return { ok: false, skipped: true, arrived: [] };
    const token = change;
    try {
      const gen = await resolveVerifiedGeneration();
      if (inactive(token)) return { ok: false, skipped: true, arrived: [] };
      if (!gen) throw new Error('chat session boundary unavailable');
      if (store.pending_reset && (!store.gen || gen === store.gen)) return { ok: false, skipped: true, arrived: [] };
      const resetChanged = handleGenerationTransition(gen);
      const active = change;
      if (store.inflight && ownsLock) await reconcileInflight(gen);
      const remote = await readRemoteHead(gen);
      if (inactive(active) || store.pending_reset) return { ok: false, skipped: true, arrived: [] };
      if (remote.rev !== store.head_rev) {
        const latest = await resolveVerifiedGeneration();
        if (inactive(active) || store.pending_reset) return { ok: false, skipped: true, arrived: [] };
        if (!latest) throw new Error('chat session boundary unavailable');
        if (latest !== gen) {
          handleGenerationTransition(latest);
          return { ok: true, gen: latest, arrived: [], resetApplied: true };
        }
      }
      const newlyVisible = applyRemoteHead(remote);
      await fillRecent(active);
      lastError = '';
      emitUpdate();
      return { ok: true, gen, rev: remote.rev, arrived: newlyVisible, resetApplied: resetChanged };
    } catch (err) {
      lastError = String(err?.message || err);
      if (/conflicting body for message id/i.test(lastError)) {
        pause(lastError);
      } else {
        currentPollMs = Math.min(maxPollMs, Math.round(currentPollMs * 1.5));
        emitUpdate();
      }
      return { ok: false, error: lastError, arrived: [] };
    }
  }

  function pull() {
    refreshControls();
    if (stopped || policy.mode !== 'sync') return Promise.resolve({ ok: false, skipped: true, arrived: [] });
    if (pullInFlight) return pullInFlight;
    const earlier = flushInFlight;
    pullInFlight = (earlier ? earlier.then(pullNow) : pullNow()).finally(() => {
      pullInFlight = null;
      emitUpdate();
    });
    return pullInFlight;
  }

  async function fetchPageAcrossHistory(pageSlot, preferredCircle = null) {
    if (!isValidChatPageSlot(pageSlot)) throw new Error(`invalid page pointer: ${pageSlot}`);
    const direct = await client.getContext(pageSlot);
    if (direct && !direct.locked) return direct;
    if (typeof client?.workspaceHistory === 'function') {
      const checked = new Set([circleId]);
      const deferred = [];
      for await (const part of client.workspaceHistory()) {
        if (checked.has(part.circle)) continue;
        if (preferredCircle && part.circle !== preferredCircle) {
          deferred.push(part);
          continue;
        }
        checked.add(part.circle);
        const found = await part.getContext(pageSlot);
        if (found && !found.locked) return found;
      }
      for (const part of deferred) {
        if (checked.has(part.circle)) continue;
        checked.add(part.circle);
        const found = await part.getContext(pageSlot);
        if (found && !found.locked) return found;
      }
    }
    return null;
  }

  async function loadOlderPage() {
    const token = change;
    if (inactive(token) || store.pending_reset) return { ok: false, messages: [] };
    if (store.loaded_pages.length >= MAX_PAGE_DEPTH) {
      return { ok: false, reason: 'max page depth reached', messages: [] };
    }
    const ptr = oldestPrevPointer();
    if (!ptr?.prev) return { ok: false, reason: 'no older pages', messages: [] };
    const seen = new Set(store.loaded_pages.map(p => p.slot));
    if (seen.has(ptr.prev)) throw new Error(`chat page cycle detected at ${ptr.prev}`);
    const record = await fetchPageAcrossHistory(ptr.prev, ptr.prev_circle);
    if (inactive(token) || store.pending_reset || ptr.prev !== oldestPrevPointer()?.prev) {
      return { ok: false, reason: 'chat changed while paging', messages: [] };
    }
    if (!record) return { ok: false, reason: 'older page not found', messages: [] };
    if (chatPageSlot(record.body) !== ptr.prev) {
      throw new Error(`chat page digest mismatch for ${ptr.prev}`);
    }
    const doc = validateChatDoc(record.body, store.gen);
    const knownById = new Map();
    for (const pg of store.loaded_pages) for (const m of pg.messages) knownById.set(m.id, m);
    for (const m of store.committed) knownById.set(m.id, m);
    for (const m of doc.messages) {
      const prev = knownById.get(m.id);
      if (prev && (prev.text !== m.text || prev.role !== m.role || prev.from !== m.from)) {
        throw new Error(`conflicting body for message id ${m.id}`);
      }
    }
    const pageEntry = {
      slot: ptr.prev,
      prev: doc.prev || null,
      prev_circle: doc.prev_circle || ptr.prev_circle || null,
      messages: doc.messages
    };
    store.loaded_pages.unshift(pageEntry);
    persistStore();
    const lc = store.local_clear;
    const clearedSet = lc && lc.gen === store.gen ? new Set(lc.cleared_ids || []) : null;
    const visible = doc.messages.filter(m => !clearedSet?.has(m.id));
    emitUpdate({ prepended: visible.map(m => feedEntryFromSyncMessage(m, { labelFor, remote: true })) });
    return { ok: true, slot: ptr.prev, messages: visible, hasMore: Boolean(doc.prev) };
  }

  function clearLocal({ stamp = new Date().toISOString(), silent = false } = {}) {
    change++;
    const cancelledCount = store.queue.length;
    const inflightTx = store.inflight?.tx_hash || null;
    const clearedIds = new Set(store.local_clear?.gen === store.gen ? (store.local_clear.cleared_ids || []) : []);
    for (const pg of store.loaded_pages) {
      for (const m of pg.messages) clearedIds.add(m.id);
    }
    for (const m of store.committed) clearedIds.add(m.id);
    for (const q of store.queue) clearedIds.add(q.id);
    store.loaded_pages = [];
    store.queue = [];
    clearFlushTimers();
    if (store.gen) {
      store.local_clear = {
        gen: store.gen,
        cleared_rev: store.head_rev,
        stop_page: store.prev_page,
        cleared_ids: [...clearedIds].slice(-1000),
        cleared_at: stamp
      };
    }
    if (policy.mode === 'sync' || (policy.mode === 'device' && store.gen)) persistStore();
    if (!silent) emitUpdate();
    return { cancelled: cancelledCount, inflight_tx: inflightTx };
  }

  function beginSharedReset() {
    change++;
    const cancelledCount = store.queue.length;
    store.queue = [];
    store.committed = [];
    store.loaded_pages = [];
    store.prev_page = null;
    store.prev_circle = null;
    store.head_rev = 0;
    store.local_clear = null;
    store.inflight = null;
    store.pending_reset = true;
    clearFlushTimers();
    if (policy.mode === 'sync') persistStore();
    emitUpdate();
    return { cancelled: cancelledCount };
  }

  async function completeSharedReset(markerBody = null) {
    store.pending_reset = false;
    let nextGen = markerBody ? sha256Hex(markerBody) : null;
    if (!nextGen) {
      try { nextGen = await resolveVerifiedGeneration(); } catch {}
    }
    if (nextGen) {
      store.gen = nextGen;
      store.head_rev = 0;
      store.committed = [];
      store.loaded_pages = [];
      store.prev_page = null;
      store.prev_circle = null;
      store.local_clear = null;
    }
    if (policy.mode === 'sync') persistStore();
    emitUpdate();
    return { gen: store.gen };
  }

  function failSharedReset(reason = '') {
    store.pending_reset = false;
    if (reason) lastError = reason;
    if (policy.mode === 'sync') persistStore();
    emitUpdate();
  }

  function setMode(nextMode, { maxBudgetOu = null, resetSpent = false } = {}) {
    if (!CHAT_SYNC_MODES.includes(nextMode)) {
      throw new Error(`unsupported chat sync mode: ${nextMode}`);
    }
    change++;
    policy.mode = nextMode;
    if (nextMode === 'sync') {
      policy.consented_at = policy.consented_at || new Date().toISOString();
      policy.paused = false;
      policy.pause_reason = '';
      if (maxBudgetOu != null) policy.max_budget_ou = Math.max(1000, Math.floor(Number(maxBudgetOu)));
      if (resetSpent) policy.spent_ou = 0;
    } else if (nextMode === 'memory-only') {
      policy.paused = false;
      policy.pause_reason = '';
      store = emptyStoreState();
      clearFlushTimers();
      clearChatSyncLocalFiles(scopeId, stateDir);
    } else {
      policy.paused = false;
      policy.pause_reason = '';
      clearFlushTimers();
    }
    persistPolicy();
    if (nextMode === 'sync') {
      ensureWriterLock({ reloadIfAcquired: true });
      persistStore();
      startPolling();
      pull().catch(() => {});
    } else {
      stopPolling();
      releaseWriterLock();
      writerLockReason = '';
    }
    emitUpdate();
    return getStatus();
  }

  function setBudgetCap(maxBudgetOu, { resume = false } = {}) {
    const cap = Math.max(0, Math.floor(Number(maxBudgetOu)));
    if (!Number.isFinite(cap) || cap < 1000) throw new Error('enter a budget cap of at least 1000 OU (0.001 OCT)');
    change++;
    policy.max_budget_ou = cap;
    if (resume && policy.mode === 'sync') {
      policy.paused = false;
      policy.pause_reason = '';
    }
    persistPolicy();
    emitUpdate();
    if (resume && policy.mode === 'sync') scheduleFlush();
    return getStatus();
  }

  function resume({ retryUnknown = false } = {}) {
    if (policy.mode !== 'sync') return getStatus();
    if (!ensureWriterLock({ reloadIfAcquired: true })) {
      emitUpdate();
      return getStatus();
    }
    if (retryUnknown && store.inflight && !store.inflight.tx_hash) {
      store.inflight = null;
      persistStore();
    }
    policy.paused = false;
    policy.pause_reason = '';
    lastError = '';
    persistPolicy();
    emitUpdate();
    pull().then(() => scheduleFlush()).catch(() => {});
    return getStatus();
  }

  function scheduleNextPoll() {
    if (stopped || policy.mode !== 'sync') return;
    if (pollTimer) clearTimeout(pollTimer);
    const idleFor = Date.now() - lastActivityAt;
    const delayMs = idleFor > 60000 ? Math.max(currentPollMs, idlePollMs) : currentPollMs;
    pollTimer = setTimeout(async () => {
      pollTimer = null;
      if (stopped || policy.mode !== 'sync') return;
      await pull();
      scheduleNextPoll();
    }, delayMs);
    if (pollTimer.unref) pollTimer.unref();
  }

  function startPolling() {
    if (stopped || policy.mode !== 'sync') return;
    scheduleNextPoll();
  }

  function stopPolling() {
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null; }
  }

  function start() {
    stopped = false;
    if (policy.mode === 'sync') {
      ensureWriterLock({ reloadIfAcquired: true });
      pull().then(() => {
        if (!policy.paused && !writerLockReason && (store.queue.length > 0 || store.inflight)) scheduleFlush();
      }).catch(() => {});
      startPolling();
    }
  }

  function stop() {
    change++;
    stopped = true;
    clearFlushTimers();
    stopPolling();
    process.off('exit', onProcExit);
    releaseWriterLock();
    writerLockReason = '';
    if (cacheKey) {
      try { cacheKey.fill(0); } catch {}
      cacheKey = null;
    }
  }

  return {
    scopeId,
    start,
    stop,
    getStatus,
    getHeaderBadge,
    getVisibleFeedEntries,
    getVisibleCommittedMessages,
    captureMessage,
    flush,
    pull,
    loadOlderPage,
    clearLocal,
    beginSharedReset,
    completeSharedReset,
    failSharedReset,
    setMode,
    setBudgetCap,
    pause,
    resume,
    noteActivity
  };
}
